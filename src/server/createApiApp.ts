import compression from 'compression';
import { readWorkspace, writeWorkspace, workspacePool } from './workspaceStore.ts';
import express, { type Express, type Request, type Response } from 'express';
import {
  personalizeLeadOutreach,
  suggestInboxReplies,
  classifyInboundReply,
} from './aiService.ts';
import { getGmailProfile, sendGmailMessage, listGmailMessages } from './gmailService.ts';

import { allowsOrigin, verifyOwner } from './ownerAuth.ts';

async function getWhatsappManager() {
  const { whatsappManager } = await import('./whatsappService.ts');
  return whatsappManager;
}

export function createApiApp(): Express {
  const app = express();
  app.use(compression({ threshold: 1024 }));
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowsOrigin(origin)) {
      res.vary('Origin');
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Firebase-ID-Token');
      res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.sendStatus(204);
        return;
      }
    }
    next();
  });
  app.use(express.json({ limit: '10mb' }));

  // --- Health ---
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      runtime: 'node-server',
      whatsappSupported: true,
      timestamp: new Date().toISOString(),
    });
  });

  app.use('/api', (req, res, next) => {
    if (!allowsOrigin(req.headers.origin)) {
      res.status(403).json({ error: 'Origin is not authorized' });
      return;
    }
    void verifyOwner(req.get('X-Firebase-ID-Token')).then((allowed) => {
      if (allowed) next();
      else res.status(401).json({ error: 'Sign in as the workspace owner' });
    });
  });

  app.post('/api/workspace/:action', async (req, res) => {
    const uid = process.env.FIREBASE_OWNER_UID!;
    try {
      if (req.params.action === 'read') {
        res.json(await readWorkspace(uid, req.body ?? {}));
      } else if (req.params.action === 'counts') {
        const db = await workspacePool();
        const result = await db.query(
          'SELECT collection, count(*)::integer AS count FROM workspace_records WHERE uid=$1 GROUP BY collection', [uid],
        );
        res.json(Object.fromEntries(result.rows.map((row) => [row.collection, row.count])));
      } else if (req.params.action === 'import') {
        if (!Array.isArray(req.body) || req.body.some((item) => item?.kind !== 'set' || item.merge)) {
          throw new TypeError('Migration accepts full records only');
        }
        await writeWorkspace(uid, req.body, true);
        res.json({ ok: true });
      } else if (req.params.action === 'write') {
        await writeWorkspace(uid, req.body);
        res.json({ ok: true });
      } else {
        res.sendStatus(404);
      }
    } catch (error) {
      if (!(error instanceof TypeError)) console.error('Workspace storage operation failed');
      res.status(error instanceof TypeError ? 400 : 503).json({
        error: error instanceof TypeError ? error.message : 'Workspace storage is unavailable',
      });
    }
  });

  app.get('/api/whatsapp/sessions', async (req, res) => {
    const mgr = await getWhatsappManager();
    res.json({ sessions: mgr.listSessions() });
  });

  app.post('/api/whatsapp/sessions/start', async (req, res) => {
    try {
      const { sessionId } = req.body as { sessionId?: string };
      const id = sessionId || `wa_${Date.now()}`;
      const mgr = await getWhatsappManager();
      const snapshot = await mgr.startSession(id);
      res.json({ session: snapshot });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to start WhatsApp session' });
    }
  });

  app.get('/api/whatsapp/sessions/:sessionId', async (req, res) => {
    const mgr = await getWhatsappManager();
    const snap = mgr.getSessionSnapshot(req.params.sessionId);
    if (!snap) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json({ session: snap });
  });

  app.post('/api/whatsapp/send', async (req, res) => {
    try {
      const { sessionId, toPhoneE164, text } = req.body as {
        sessionId: string;
        toPhoneE164: string;
        text: string;
      };
      if (!sessionId || !toPhoneE164 || !text) {
        res.status(400).json({ error: 'sessionId, toPhoneE164, and text are required.' });
        return;
      }
      const mgr = await getWhatsappManager();
      const result = await mgr.sendMessage({ sessionId, toPhoneE164, text });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'WhatsApp send failed' });
    }
  });

  app.post('/api/whatsapp/sessions/:sessionId/logout', async (req, res) => {
    try {
      const mgr = await getWhatsappManager();
      await mgr.logoutSession(req.params.sessionId);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Logout failed' });
    }
  });

  // --- Gmail API Routes (Bearer Access Token from Client OAuth) ---
  app.get('/api/gmail/profile', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing Bearer OAuth token' });
      return;
    }
    try {
      const profile = await getGmailProfile(authHeader.slice(7));
      res.json(profile);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Gmail profile error' });
    }
  });

  app.get('/api/gmail/inbox', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing Bearer OAuth token' });
      return;
    }
    try {
      const maxResults = Number(req.query.maxResults || 20);
      const messages = await listGmailMessages(authHeader.slice(7), maxResults);
      res.json({ messages });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Gmail inbox sync error' });
    }
  });

  app.post('/api/gmail/send', async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Missing Bearer OAuth token' });
      return;
    }
    try {
      const { fromEmail, toEmail, subject, body, threadId, inReplyTo } = req.body as {
        fromEmail: string;
        toEmail: string;
        subject: string;
        body: string;
        threadId?: string;
        inReplyTo?: string;
      };
      if (!fromEmail || !toEmail || !body) {
        res.status(400).json({ error: 'fromEmail, toEmail, and body are required.' });
        return;
      }
      const result = await sendGmailMessage({
        accessToken: authHeader.slice(7),
        fromEmail,
        toEmail,
        subject: subject || 'Following up',
        body,
        threadId,
        inReplyTo,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Gmail send error' });
    }
  });

  // --- Server-Side Gemini AI Routes ---
  app.post('/api/ai/personalize', async (req, res) => {
    try {
      const { lead, missionPrompt, preferredChannel } = req.body;
      if (!lead?.businessName || !missionPrompt) {
        res.status(400).json({ error: 'lead.businessName and missionPrompt are required.' });
        return;
      }
      const result = await personalizeLeadOutreach({ lead, missionPrompt, preferredChannel });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'AI personalization error' });
    }
  });

  app.post('/api/ai/suggest-replies', async (req, res) => {
    try {
      const { leadName, leadCategory, leadCity, channel, messages } = req.body;
      if (!leadName || !Array.isArray(messages)) {
        res.status(400).json({ error: 'leadName and messages array are required.' });
        return;
      }
      const replies = await suggestInboxReplies({ leadName, leadCategory, leadCity, channel, messages });
      res.json({ replies });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'AI reply suggestion error' });
    }
  });

  app.post('/api/ai/classify-reply', async (req, res) => {
    try {
      const { messageBody, businessName } = req.body;
      if (!messageBody || !businessName) {
        res.status(400).json({ error: 'messageBody and businessName are required.' });
        return;
      }
      const classification = await classifyInboundReply({ messageBody, businessName });
      res.json(classification);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'AI classification error' });
    }
  });

  return app;
}
