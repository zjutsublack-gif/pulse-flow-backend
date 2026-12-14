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
import {
  deleteSessionAuth,
  hasSessionCreds,
  listPersistedSessions,
  recordSessionStatus,
  syncSessionToWorkspace,
  useDbAuthState,
  whatsappAuthEnabled,
} from './waAuthStore.ts';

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
const MAX_RECONNECT_DELAY_MS = 30_000;

class WhatsAppManager {
  private sockets = new Map<string, WASocket>();
  private snapshots = new Map<string, WhatsAppSessionSnapshot>();
  private listeners = new Set<SessionListener>();
  private reconnectAttempts = new Map<string, number>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private starting = new Map<string, Promise<WhatsAppSessionSnapshot>>();
  private closing = new Set<string>();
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
    void recordSessionStatus(
      snapshot.sessionId,
      snapshot.status,
      snapshot.phoneNumber,
      snapshot.pushName,
    ).catch(() => undefined);
    if (snapshot.status === 'CONNECTED') {
      void syncSessionToWorkspace(snapshot.sessionId, {
        status: 'CONNECTED',
        identifier: snapshot.phoneNumber || 'WhatsApp Device',
        displayName: snapshot.pushName || 'WhatsApp Device',
      }).catch(() => undefined);
    }
    if (snapshot.status === 'DISCONNECTED' || snapshot.status === 'ERROR') {
      void syncSessionToWorkspace(snapshot.sessionId, { status: 'DISCONNECTED' }).catch(() => undefined);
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

  public isConnected(sessionId: string): boolean {
    return this.snapshots.get(sessionId)?.status === 'CONNECTED';
  }

  public async restorePersistedSessions(): Promise<void> {
    const ids = new Set<string>(await listPersistedSessions().catch(() => []));
    if (this.ensureSessionsRoot()) {
      for (const dir of fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
        if (dir.isDirectory() && fs.existsSync(path.join(SESSIONS_ROOT, dir.name, 'creds.json'))) {
          ids.add(dir.name);
        }
      }
    }
    for (const id of ids) {
      await this.startSession(id).catch(() => undefined);
    }
  }

  private scheduleReconnect(sessionId: string) {
    if (this.closing.has(sessionId) || this.reconnectTimers.has(sessionId)) return;
    const attempt = (this.reconnectAttempts.get(sessionId) ?? 0) + 1;
    this.reconnectAttempts.set(sessionId, attempt);
    const delay = Math.min(MAX_RECONNECT_DELAY_MS, 2_000 * 2 ** Math.min(attempt - 1, 4));
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(sessionId);
      void this.startSession(sessionId).catch(() => this.scheduleReconnect(sessionId));
    }, delay);
    timer.unref();
    this.reconnectTimers.set(sessionId, timer);
  }

  public startSession(sessionId: string): Promise<WhatsAppSessionSnapshot> {
    const cleanId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanId) return Promise.reject(new Error('Invalid sessionId'));
    const running = this.starting.get(cleanId);
    if (running) return running;
    const task = this.openSession(cleanId).finally(() => this.starting.delete(cleanId));
    this.starting.set(cleanId, task);
    return task;
  }

  private async openSession(cleanId: string): Promise<WhatsAppSessionSnapshot> {
    const existingSocket = this.sockets.get(cleanId);
    const existingSnap = this.snapshots.get(cleanId);
    if (existingSocket && (existingSnap?.status === 'CONNECTED' || existingSnap?.status === 'QR_REQUIRED')) {
      return existingSnap;
    }

    this.closing.delete(cleanId);
    const authDir = path.join(SESSIONS_ROOT, cleanId);
    const usesDatabase = whatsappAuthEnabled();
    if (!usesDatabase) this.ensureSessionsRoot();

    const previous = this.snapshots.get(cleanId);
    const initialSnapshot: WhatsAppSessionSnapshot = {
      sessionId: cleanId,
      status: 'INITIALIZING',
      qrDataUrl: previous?.status === 'QR_REQUIRED' ? previous.qrDataUrl : null,
      phoneNumber: previous?.phoneNumber ?? null,
      pushName: previous?.pushName ?? null,
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    };
    this.emitSessionUpdate(initialSnapshot);

    try {
      const { state, saveCreds } = usesDatabase
        ? await useDbAuthState(cleanId)
        : await useMultiFileAuthState(authDir);
      const { version } = await fetchLatestBaileysVersion();

      const sock = makeWASocket({
        version,
        auth: state,
        logger: this.logger as never,
        printQRInTerminal: false,
        browser: ['PulseFlow AI', 'Chrome', '122.0.0'],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 30_000,
        keepAliveIntervalMs: 20_000,
      });

      this.sockets.set(cleanId, sock);

      sock.ev.on('creds.update', () => {
        void saveCreds().catch(() => undefined);
      });

      sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        const prev = this.snapshots.get(cleanId) ?? initialSnapshot;

        if (qr) {
          void QRCode.toDataURL(qr, {
            width: 280,
            margin: 2,
            color: { dark: '#18181B', light: '#FFFFFF' },
          })
            .then((qrDataUrl) => {
              this.emitSessionUpdate({
                ...prev,
                status: 'QR_REQUIRED',
                qrDataUrl,
                errorMessage: null,
                updatedAt: new Date().toISOString(),
              });
            })
            .catch((err: unknown) => {
              this.emitSessionUpdate({
                ...prev,
                status: 'ERROR',
                errorMessage: err instanceof Error ? err.message : 'Failed to render QR code',
                updatedAt: new Date().toISOString(),
              });
            });
        }

        if (connection === 'open') {
          this.reconnectAttempts.delete(cleanId);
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
          return;
        }

        if (connection !== 'close') return;

        const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output
          ?.statusCode;
        this.sockets.delete(cleanId);

        if (statusCode === DisconnectReason.loggedOut) {
          this.reconnectAttempts.delete(cleanId);
          void deleteSessionAuth(cleanId).catch(() => undefined);
          if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
          this.emitSessionUpdate({
            ...prev,
            status: 'DISCONNECTED',
            qrDataUrl: null,
            errorMessage: 'Session logged out from the phone. Reconnect from Accounts.',
            updatedAt: new Date().toISOString(),
          });
          return;
        }

        // Transient closes (network, restart required, server-side kick) are retried with backoff.
        const reason = lastDisconnect?.error instanceof Error
          ? lastDisconnect.error.message
          : 'Connection closed';
        this.emitSessionUpdate({
          ...prev,
          status: 'INITIALIZING',
          errorMessage: null,
          updatedAt: new Date().toISOString(),
        });
        void reason;
        this.scheduleReconnect(cleanId);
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

  /**
   * Campaign sends must not fail just because a socket was recycled. This waits for a
   * stored session to come back online before reporting a hard failure.
   */
  public async ensureConnected(sessionId: string, waitMs = 20_000): Promise<WhatsAppSessionSnapshot> {
    const cleanId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
    const current = this.snapshots.get(cleanId);
    if (current?.status === 'CONNECTED') return current;

    const usable = await hasSessionCreds(cleanId).catch(() => false);
    if (!usable && !this.snapshots.has(cleanId)) {
      throw new Error(`WhatsApp session "${cleanId}" is not connected. Please scan the QR code in Accounts.`);
    }

    const started = Date.now();
    let snapshot = await this.startSession(cleanId).catch(() => this.snapshots.get(cleanId) ?? null);
    while (Date.now() - started < waitMs) {
      if (snapshot?.status === 'CONNECTED') return snapshot;
      if (snapshot?.status === 'QR_REQUIRED' || snapshot?.status === 'ERROR') break;
      await new Promise((resolve) => setTimeout(resolve, 700));
      snapshot = this.snapshots.get(cleanId) ?? snapshot;
    }
    if (snapshot?.status === 'CONNECTED') return snapshot;

    const hint = snapshot?.status === 'QR_REQUIRED'
      ? 'Scan the QR code in Accounts to reconnect it.'
      : 'Open Accounts and re-link this number.';
    throw new Error(`WhatsApp session "${cleanId}" is not connected. ${hint}`);
  }

  public async sendMessage(params: {
    sessionId: string;
    toPhoneE164: string;
    text: string;
  }): Promise<{ messageId: string }> {
    const cleanId = params.sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
    const snapshot = await this.ensureConnected(cleanId);
    const sock = this.sockets.get(cleanId);
    if (!sock || snapshot.status !== 'CONNECTED') {
      throw new Error(`WhatsApp session "${cleanId}" is not connected. Scan the QR code in Accounts.`);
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
    this.closing.add(cleanId);
    const timer = this.reconnectTimers.get(cleanId);
    if (timer) clearTimeout(timer);
    this.reconnectTimers.delete(cleanId);
    this.reconnectAttempts.delete(cleanId);

    const sock = this.sockets.get(cleanId);
    if (sock) {
      try {
        await sock.logout();
      } catch {
        // Ignore if already closed
      }
      this.sockets.delete(cleanId);
    }
    await deleteSessionAuth(cleanId).catch(() => undefined);
    const authDir = path.join(SESSIONS_ROOT, cleanId);
    if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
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
