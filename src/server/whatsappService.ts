import fs from 'fs';
import path from 'path';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  type WASocket,
} from '@whiskeysockets/baileys';

export interface WhatsAppSessionSnapshot {
  sessionId: string;
  status: 'INITIALIZING' | 'QR_REQUIRED' | 'CONNECTED' | 'DISCONNECTED' | 'ERROR';
  qrDataUrl: string | null;
  phoneNumber: string | null;
  pushName: string | null;
  errorMessage: string | null;
  updatedAt: string;
}

export interface InboundWhatsAppEvent {
  sessionId: string;
  fromPhoneE164: string;
  pushName: string;
  body: string;
  externalMessageId: string;
  timestamp: string;
}

type SessionListener = (event: {
  type: 'session_update' | 'inbound_message';
  session?: WhatsAppSessionSnapshot;
  inbound?: InboundWhatsAppEvent;
}) => void;

const SESSIONS_ROOT = path.resolve(process.env.WHATSAPP_SESSIONS_DIR || '.wa-sessions');

class WhatsAppManager {
  private sockets = new Map<string, WASocket>();
  private snapshots = new Map<string, WhatsAppSessionSnapshot>();
  private listeners = new Set<SessionListener>();
  private logger = pino({ level: 'silent' });

  private ensureSessionsRoot(): boolean {
    try {
      if (!fs.existsSync(SESSIONS_ROOT)) {
        fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
      }
      return true;
    } catch {
      return false;
    }
  }

  public subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitSessionUpdate(snapshot: WhatsAppSessionSnapshot) {
    this.snapshots.set(snapshot.sessionId, snapshot);
    for (const listener of this.listeners) {
      listener({ type: 'session_update', session: snapshot });
    }
  }

  private emitInboundMessage(inbound: InboundWhatsAppEvent) {
    for (const listener of this.listeners) {
      listener({ type: 'inbound_message', inbound });
    }
  }

  public getSessionSnapshot(sessionId: string): WhatsAppSessionSnapshot | null {
    return this.snapshots.get(sessionId) ?? null;
  }

  public listSessions(): WhatsAppSessionSnapshot[] {
    return Array.from(this.snapshots.values());
  }

  public async restorePersistedSessions(): Promise<void> {
    if (!this.ensureSessionsRoot()) return;
    const dirs = fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const dir of dirs) {
      const credsPath = path.join(SESSIONS_ROOT, dir.name, 'creds.json');
      if (fs.existsSync(credsPath)) {
        await this.startSession(dir.name).catch(() => undefined);
      }
    }
  }

  public async startSession(sessionId: string): Promise<WhatsAppSessionSnapshot> {
    const cleanId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanId) {
      throw new Error('Invalid sessionId');
    }

    const existingSocket = this.sockets.get(cleanId);
    if (existingSocket) {
      const snap = this.snapshots.get(cleanId);
      if (snap && (snap.status === 'CONNECTED' || snap.status === 'QR_REQUIRED')) {
        return snap;
      }
    }

    this.ensureSessionsRoot();
    const authDir = path.join(SESSIONS_ROOT, cleanId);
    if (!fs.existsSync(authDir)) {
      fs.mkdirSync(authDir, { recursive: true });
    }

    const initialSnapshot: WhatsAppSessionSnapshot = {
      sessionId: cleanId,
      status: 'INITIALIZING',
      qrDataUrl: null,
      phoneNumber: null,
      pushName: null,
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    };
    this.emitSessionUpdate(initialSnapshot);

    try {
      const { state, saveCreds } = await useMultiFileAuthState(authDir);
      const { version } = await fetchLatestBaileysVersion();

      const sock = makeWASocket({
        version,
        auth: state,
        logger: this.logger as any,
        printQRInTerminal: false,
        browser: ['PulseFlow AI', 'Chrome', '122.0.0'],
        syncFullHistory: false,
      });

      this.sockets.set(cleanId, sock);

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        const prev = this.snapshots.get(cleanId) ?? initialSnapshot;

        if (qr) {
          try {
            const qrDataUrl = await QRCode.toDataURL(qr, {
              width: 280,
              margin: 2,
              color: { dark: '#18181B', light: '#FFFFFF' },
            });
            this.emitSessionUpdate({
              ...prev,
              status: 'QR_REQUIRED',
              qrDataUrl,
              errorMessage: null,
              updatedAt: new Date().toISOString(),
            });
          } catch (err) {
            this.emitSessionUpdate({
              ...prev,
              status: 'ERROR',
              errorMessage: err instanceof Error ? err.message : 'Failed to render QR code',
              updatedAt: new Date().toISOString(),
            });
          }
        }

        if (connection === 'open') {
          const rawJid = sock.user?.id || '';
          const digits = rawJid.split(':')[0]?.split('@')[0]?.replace(/\D/g, '') || '';
          const phoneNumber = digits ? `+${digits}` : null;
          this.emitSessionUpdate({
            sessionId: cleanId,
            status: 'CONNECTED',
            qrDataUrl: null,
            phoneNumber,
            pushName: sock.user?.name || phoneNumber || 'WhatsApp Device',
            errorMessage: null,
            updatedAt: new Date().toISOString(),
          });
        } else if (connection === 'close') {
          const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output
            ?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut;

          if (loggedOut) {
            this.sockets.delete(cleanId);
            if (fs.existsSync(authDir)) {
              fs.rmSync(authDir, { recursive: true, force: true });
            }
            this.emitSessionUpdate({
              ...prev,
              status: 'DISCONNECTED',
              qrDataUrl: null,
              errorMessage: 'Session logged out from device.',
              updatedAt: new Date().toISOString(),
            });
          } else {
            const reasonMsg =
              lastDisconnect?.error instanceof Error
                ? lastDisconnect.error.message
                : 'Connection closed';
            // Retry automatically on transient disconnects
            if (statusCode === DisconnectReason.restartRequired) {
              this.sockets.delete(cleanId);
              void this.startSession(cleanId);
            } else {
              this.sockets.delete(cleanId);
              this.emitSessionUpdate({
                ...prev,
                status: 'DISCONNECTED',
                errorMessage: reasonMsg,
                updatedAt: new Date().toISOString(),
              });
            }
          }
        }
      });

      sock.ev.on('messages.upsert', (m) => {
        if (m.type !== 'notify') return;
        for (const msg of m.messages) {
          if (!msg.message || msg.key.fromMe) continue;
          const jid = msg.key.remoteJid || '';
          if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') continue;

          const body =
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            '';
          if (!body.trim()) continue;

          const digits = jid.split('@')[0]?.replace(/\D/g, '') || '';
          if (!digits) continue;

          this.emitInboundMessage({
            sessionId: cleanId,
            fromPhoneE164: `+${digits}`,
            pushName: msg.pushName || `+${digits}`,
            body: body.trim(),
            externalMessageId: msg.key.id || `wa_${Date.now()}`,
            timestamp: new Date().toISOString(),
          });
        }
      });

      return this.snapshots.get(cleanId) ?? initialSnapshot;
    } catch (err) {
      const errorSnap: WhatsAppSessionSnapshot = {
        ...initialSnapshot,
        status: 'ERROR',
        errorMessage: err instanceof Error ? err.message : 'Unable to start WhatsApp Web socket',
        updatedAt: new Date().toISOString(),
      };
      this.emitSessionUpdate(errorSnap);
      return errorSnap;
    }
  }

  public async sendMessage(params: {
    sessionId: string;
    toPhoneE164: string;
    text: string;
  }): Promise<{ messageId: string }> {
    const cleanId = params.sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
    const sock = this.sockets.get(cleanId);
    const snap = this.snapshots.get(cleanId);
    if (!sock || snap?.status !== 'CONNECTED') {
      throw new Error(`WhatsApp session "${cleanId}" is not connected. Please scan the QR code in Accounts.`);
    }

    const digits = params.toPhoneE164.replace(/\D/g, '');
    if (digits.length < 7) {
      throw new Error(`Invalid recipient phone number: ${params.toPhoneE164}`);
    }

    const jid = `${digits}@s.whatsapp.net`;
    try {
      await sock.sendPresenceUpdate('composing', jid);
      await new Promise((r) => setTimeout(r, 450));
      await sock.sendPresenceUpdate('paused', jid);
    } catch {
      // Presence errors should not block delivery
    }

    const sent = await sock.sendMessage(jid, { text: params.text });
    return {
      messageId: sent?.key?.id || `wa_msg_${Date.now()}`,
    };
  }

  public async logoutSession(sessionId: string): Promise<void> {
    const cleanId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
    const sock = this.sockets.get(cleanId);
    if (sock) {
      try {
        await sock.logout();
      } catch {
        // Ignore if already closed
      }
      this.sockets.delete(cleanId);
    }
    const authDir = path.join(SESSIONS_ROOT, cleanId);
    if (fs.existsSync(authDir)) {
      fs.rmSync(authDir, { recursive: true, force: true });
    }
    this.emitSessionUpdate({
      sessionId: cleanId,
      status: 'DISCONNECTED',
      qrDataUrl: null,
      phoneNumber: null,
      pushName: null,
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    });
  }
}

export const whatsappManager = new WhatsAppManager();
