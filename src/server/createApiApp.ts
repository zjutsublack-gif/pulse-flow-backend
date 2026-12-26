import { campaignPool, completeGmailAuthorization, gmailAuthorizationUrl, gmailSenderAccess } from './campaignOAuth.ts';
import { setGmailCampaignStatus, startGmailCampaign, deleteScheduledCampaign } from './gmailCampaigns.ts';
import {
  deleteWhatsAppCampaign,
  listBackendCampaigns,
  setWhatsAppCampaignStatus,
  startWhatsAppCampaign,
} from './whatsappCampaigns.ts';
import compression from 'compression';
import { readWorkspace, writeWorkspace, workspacePool } from './workspaceStore.ts';
import express, { type Express, type Request, type Response } from 'express';
import {
  personalizeLeadOutreach,
  suggestInboxReplies,
  classifyInboundReply,
  buildWorkflowDraftFromPrompt,
} from './aiService.ts';
import { listWorkflowRuns, setWorkflowRunStatus, startWorkflowRun, validateWorkflowGraph } from './workflowRuns.ts';
import { sendGmailMessage, listGmailMessages } from './gmailService.ts';
import {
  createAdminUser,
  deleteAdminUser,
  isAdminEmail,
  listAdminUsers,
  NotAdminError,
  setAdminUserDisabled,
} from './adminService.ts';

import { verifyUser } from './ownerAuth.ts';
import { allowedOrigin, allowsOrigin } from './origin.ts';
import { AdminCredentialsError, hasAdminCredentials } from './firebaseAdmin.ts';
import { resolveInboundWhatsApp } from './inboxResolve.ts';
import { importScrapedLeads } from './leadImport.ts';
import { timingSafeEqual } from 'node:crypto';

/**
 * Server-to-server bridge for the ZeusScrape lead import.
 *
 * ZeusScrape (gm-repo-backend) runs on a DIFFERENT Firebase project
 * (`gen-lang-client-0358480881`) than Pulse Flow (`pulseflow-firebase`), so
 * a ZeusScrape ID token can never verify here. Instead, the ZeusScrape
 * backend — which has already verified the user's token and confirmed the
 * email — calls this endpoint with a shared secret
 * (`ZEUSSCRAPE_IMPORT_SECRET`, same value on both Railway services) plus the
 * user's verified email. We resolve that email to the Pulse Flow Firebase
 * uid and import into that workspace. The secret is timing-safe compared,
 * is required (no secret configured = bridge disabled), and the endpoint
 * still only ever writes leads — no other workspace data.
 */
function bridgeSecretMatches(provided: string | undefined): boolean {
  const expected = (process.env.ZEUSSCRAPE_IMPORT_SECRET || '').trim();
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function pulseUidForEmail(email: string): Promise<string | null> {
  try {
    const { adminAuth } = await import('./firebaseAdmin.ts');
    const user = await adminAuth().getUserByEmail(email);
    return user.uid;
  } catch {
    return null;
  }
}

async function getWhatsappManager() {
  const { whatsappManager } = await import('./whatsappService.ts');
  return whatsappManager;
}

export function createApiApp(): Express {
  const app = express();
  app.use(compression({ threshold: 1024 }));

  /**
   * CORS runs before anything that can fail. A preflight must never reach the auth
   * middleware: a 401 without CORS headers surfaces in the browser as a preflight
   * error even though the real request was fine. `Access-Control-Max-Age` also lets
   * the browser reuse one preflight instead of paying a round trip per API call.
   */
  app.use((req, res, next) => {
    const origin = allowedOrigin(req.headers.origin);
    res.vary('Origin');
    if (origin) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Firebase-ID-Token');
      res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.set('Access-Control-Max-Age', '7200');
    }
    if (req.method === 'OPTIONS') {
      // Answer every preflight, allowed or not; the browser blocks on missing headers.
      res.status(204).end();
      return;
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

  app.get('/api/gmail/background/callback', async (req, res) => {
    const origin = (process.env.FRONTEND_ORIGINS || '').split(',')[0]?.trim();
    if (!origin) return res.sendStatus(503);
    const destination = new URL('/gmail-connect-result', origin);
    try {
      if (typeof req.query.state !== 'string' || typeof req.query.code !== 'string') {
        throw new Error('Google authorization was not completed');
      }
      await completeGmailAuthorization(req.query.state, req.query.code);
      destination.searchParams.set('gmailBackground', 'connected');
    } catch {
      destination.searchParams.set('gmailBackground', 'failed');
    }
    res.set('Cache-Control', 'no-store').redirect(303, destination.toString());
  });

  // Every authenticated Firebase user gets their own workspace scope.
  app.use('/api', (req, res, next) => {
    if (!allowsOrigin(req.headers.origin)) {
      res.status(403).json({ error: 'Origin is not authorized' });
      return;
    }
    // ZeusScrape bridge: server-to-server calls to the lead-import endpoint
    // carry X-Zeusscrape-Secret instead of a Pulse Flow ID token (different
    // Firebase project). Let ONLY that one route through; the route handler
    // itself timing-safe-checks the secret and resolves targetEmail to a uid.
    // Every other /api route still requires a valid Pulse Flow token.
    const isBridgeImport =
      req.method === 'POST' &&
      req.path === '/leads/import-scraped' &&
      Boolean(req.get('X-Zeusscrape-Secret'));
    if (isBridgeImport) {
      res.locals.uid = '';
      next();
      return;
    }
    void verifyUser(req.get('X-Firebase-ID-Token')).then((identity) => {
      if (!identity) {
        res.status(401).json({ error: 'Sign in to continue' });
        return;
      }
      res.locals.uid = identity.uid;
      res.locals.email = identity.email;
      next();
    });
  });

  // --- Admin: user management (allowlist via ADMIN_EMAILS) ---
  app.get('/api/admin/me', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({
      isAdmin: isAdminEmail(res.locals.email as string),
      credentialsReady: hasAdminCredentials(),
    });
  });

  app.get('/api/admin/users', async (req, res) => {
    try {
      const pageToken = typeof req.query.pageToken === 'string' ? req.query.pageToken : undefined;
      res.set('Cache-Control', 'no-store').json(
        await listAdminUsers(res.locals.email as string, pageToken),
      );
    } catch (error) {
      if (error instanceof NotAdminError) {
        res.status(403).json({ error: error.message });
        return;
      }
      if (error instanceof AdminCredentialsError) {
        res.status(503).json({ error: error.message });
        return;
      }
      res.status(503).json({ error: 'User accounts could not load' });
    }
  });

  app.post('/api/admin/users', async (req, res) => {
    try {
      res.status(201).json(await createAdminUser(res.locals.email as string, req.body ?? {}));
    } catch (error) {
      if (error instanceof NotAdminError) {
        res.status(403).json({ error: error.message });
        return;
      }
      if (error instanceof AdminCredentialsError) {
        res.status(503).json({ error: error.message });
        return;
      }
      res.status(400).json({ error: error instanceof Error ? error.message : 'Account could not be created' });
    }
  });

  app.post('/api/admin/users/:uid/status', async (req, res) => {
    try {
      const disabled = req.body?.disabled;
      if (typeof disabled !== 'boolean') throw new Error('Choose whether to block or enable the account');
      res.json(await setAdminUserDisabled(res.locals.email as string, req.params.uid, disabled));
    } catch (error) {
      if (error instanceof NotAdminError) {
        res.status(403).json({ error: error.message });
        return;
      }
      if (error instanceof AdminCredentialsError) {
        res.status(503).json({ error: error.message });
        return;
      }
      res.status(400).json({ error: error instanceof Error ? error.message : 'Account could not be updated' });
    }
  });

  app.post('/api/admin/users/:uid/delete', async (req, res) => {
    try {
      res.json(await deleteAdminUser(res.locals.email as string, req.params.uid));
    } catch (error) {
      if (error instanceof NotAdminError) {
        res.status(403).json({ error: error.message });
        return;
      }
      if (error instanceof AdminCredentialsError) {
        res.status(503).json({ error: error.message });
        return;
      }
      res.status(400).json({ error: error instanceof Error ? error.message : 'Account could not be removed' });
    }
  });

  app.post('/api/workspace/:action', async (req, res) => {
    const uid = (res.locals.uid as string);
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

  /**
   * Import leads from the ZeusScrape platform into a Pulse Flow workspace.
   * Two auth modes:
   *  1. Bridge (server-to-server): `X-Zeusscrape-Secret` header matching
   *     ZEUSSCRAPE_IMPORT_SECRET + `targetEmail` in the body (the email the
   *     ZeusScrape backend verified). Resolved to the Pulse Flow uid here.
   *  2. Direct: the caller's own Pulse Flow Firebase ID token (the `/api`
   *     middleware has already set res.locals.uid).
   * Body: { leads: ScrapedLead[], listName?, fileName?, excludeClosed?,
   * deduplicate?, excludePreviouslyContacted?, targetEmail? }
   */
  app.post('/api/leads/import-scraped', async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      let uid = (res.locals.uid as string) || '';
      const secret = req.get('X-Zeusscrape-Secret');
      if (secret || body.targetEmail) {
        if (!bridgeSecretMatches(secret)) {
          res.status(401).json({ error: 'Invalid import bridge secret.' });
          return;
        }
        const targetEmail = typeof body.targetEmail === 'string' ? body.targetEmail.trim().toLowerCase() : '';
        if (!targetEmail) {
          res.status(400).json({ error: 'targetEmail is required for bridge imports.' });
          return;
        }
        uid = (await pulseUidForEmail(targetEmail)) || '';
        if (!uid) {
          res.status(404).json({
            error: `No Pulse Flow account exists for ${targetEmail}. Sign up in Pulse Flow with the same email first.`,
          });
          return;
        }
      }
      if (!uid) {
        res.status(401).json({ error: 'Sign in to continue' });
        return;
      }
      const leads = Array.isArray(body.leads) ? body.leads : [];
      const result = await importScrapedLeads(uid, leads as Array<Record<string, unknown>>, {
        listName: typeof body.listName === 'string' ? body.listName : undefined,
        fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
        excludeClosed: typeof body.excludeClosed === 'boolean' ? body.excludeClosed : undefined,
        deduplicate: typeof body.deduplicate === 'boolean' ? body.deduplicate : undefined,
        excludePreviouslyContacted: typeof body.excludePreviouslyContacted === 'boolean' ? body.excludePreviouslyContacted : undefined,
      });
      res.status(201).json({ ok: true, ...result });
    } catch (error) {
      if (!(error instanceof TypeError)) console.error('Lead import failed');
      res.status(error instanceof TypeError ? 400 : 503).json({
        error: error instanceof TypeError ? error.message : 'Lead import is unavailable',
      });
    }
  });

  app.get('/api/gmail/background/accounts', async (_req, res) => {
    try {
      const db = await campaignPool();
      const result = await db.query(`
        SELECT g.account_id,g.can_read FROM gmail_campaign_credentials g JOIN workspace_records a
        ON a.uid=g.uid AND a.collection='senderAccounts' AND a.id=g.account_id
          AND lower(a.data->>'identifier')=g.email WHERE g.uid=$1
      `, [(res.locals.uid as string)]);
      res.set('Cache-Control', 'no-store').json({ accountIds: result.rows.map((row) => row.account_id), inboxAccountIds: result.rows.filter((row) => row.can_read).map((row) => row.account_id) });
    } catch {
      res.status(503).json({ error: 'Background Gmail accounts could not load' });
    }
  });

  app.post('/api/gmail/background/authorize', async (req, res) => {
    try {
      const accountId = req.body?.accountId ?? '';
      if (typeof accountId !== 'string') throw new Error('Choose a Gmail sender');
      const url = await gmailAuthorizationUrl((res.locals.uid as string), accountId);
      res.set('Cache-Control', 'no-store').json({ url });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Could not authorize Gmail' });
    }
  });

  app.post('/api/gmail/background/disconnect', async (req, res) => {
    try {
      const db = await campaignPool();
      await db.query('DELETE FROM gmail_campaign_credentials WHERE uid=$1 AND account_id=$2',
        [(res.locals.uid as string), req.body?.accountId]);
      res.json({ ok: true });
    } catch {
      res.status(503).json({ error: 'Background Gmail authorization could not be removed' });
    }
  });

  app.post('/api/gmail/campaigns', async (req, res) => {
    try {
      res.status(201).json(await startGmailCampaign((res.locals.uid as string), req.body));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Could not queue Gmail campaign' });
    }
  });

  app.post('/api/gmail/campaigns/:id/status', async (req, res) => {
    try {
      res.json(await setGmailCampaignStatus((res.locals.uid as string), req.params.id, req.body?.status));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Could not update Gmail campaign' });
    }
  });

  app.post('/api/campaigns/:id/delete', async (req, res) => {
    const uid = (res.locals.uid as string);
    try {
      await deleteScheduledCampaign(uid, req.params.id).catch(async (gmailError) => {
        // WhatsApp queues live in their own tables; try them before surfacing the error.
        await deleteWhatsAppCampaign(uid, req.params.id);
        void gmailError;
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Campaign deletion failed' });
    }
  });

  // Campaigns the server owns (Gmail and WhatsApp) so the browser can mirror their progress.
  app.get('/api/campaigns', async (_req, res) => {
    try {
      res.set('Cache-Control', 'no-store').json({
        campaigns: await listBackendCampaigns((res.locals.uid as string)),
      });
    } catch {
      res.status(503).json({ error: 'Campaigns could not load' });
    }
  });

  app.post('/api/whatsapp/campaigns', async (req, res) => {
    try {
      res.status(201).json(await startWhatsAppCampaign((res.locals.uid as string), req.body));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Could not queue WhatsApp campaign' });
    }
  });

  app.post('/api/whatsapp/campaigns/:id/status', async (req, res) => {
    try {
      res.json(await setWhatsAppCampaignStatus(
        (res.locals.uid as string), req.params.id, req.body?.status,
      ));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : 'Could not update WhatsApp campaign' });
    }
  });

  app.get('/api/whatsapp/sessions', async (_req, res) => {
    const mgr = await getWhatsappManager();
    res.json({ sessions: mgr.listSessions(res.locals.uid as string) });
  });

  app.post('/api/whatsapp/sessions/start', async (req, res) => {
    try {
      const { sessionId } = req.body as { sessionId?: string };
      const uid = res.locals.uid as string;
      const id = sessionId || `wa_${uid.slice(0, 6)}_${Date.now()}`;
      const mgr = await getWhatsappManager();
      if (!mgr.ownedBy(id, uid)) {
        res.status(403).json({ error: 'That WhatsApp session belongs to another account' });
        return;
      }
      mgr.setOwner(id, uid);
      const snapshot = await mgr.startSession(id);
      res.json({ session: snapshot });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to start WhatsApp session' });
    }
  });

  app.get('/api/whatsapp/sessions/:sessionId', async (req, res) => {
    const mgr = await getWhatsappManager();
    if (!mgr.ownedBy(req.params.sessionId, res.locals.uid as string)) {
      res.status(403).json({ error: 'That WhatsApp session belongs to another account' });
      return;
    }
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
      // Manual one-off sends only. Campaign delivery is queued server-side.
      const mgr = await getWhatsappManager();
      if (!mgr.ownedBy(sessionId, res.locals.uid as string)) {
        res.status(403).json({ error: 'That WhatsApp session belongs to another account' });
        return;
      }
      res.json(await mgr.sendMessage({ sessionId, toPhoneE164, text }));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'WhatsApp send failed' });
    }
  });

  // Fast server-side inbox resolution: match an inbound reply to its lead/thread
  // with indexed Postgres queries instead of scanning every lead in the browser.
  // Falls back to 503 (not 400) when Postgres is unavailable so the frontend can
  // use its local matcher without losing the message.
  app.post('/api/inbox/resolve', async (req, res) => {
    try {
      const body = req.body as {
        fromPhoneE164?: string; unresolvedLid?: boolean; pushName?: string;
        body?: string; externalMessageId?: string; sessionId?: string;
        senderAccountId?: string; senderIdentifier?: string;
      };
      if (!body?.fromPhoneE164 || !body?.body) {
        res.status(400).json({ error: 'fromPhoneE164 and body are required.' });
        return;
      }
      const result = await resolveInboundWhatsApp((res.locals.uid as string), {
        fromPhoneE164: body.fromPhoneE164,
        unresolvedLid: body.unresolvedLid,
        pushName: body.pushName || body.fromPhoneE164,
        body: body.body,
        externalMessageId: body.externalMessageId || '',
        sessionId: body.sessionId || '',
        senderAccountId: body.senderAccountId,
        senderIdentifier: body.senderIdentifier,
      });
      res.set('Cache-Control', 'no-store').json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Inbox resolve failed';
      const unavailable = /PostgreSQL is not configured|ECONNREFUSED|connect/i.test(message);
      res.status(unavailable ? 503 : 500).json({ error: message });
    }
  });

  app.post('/api/whatsapp/sessions/:sessionId/logout', async (req, res) => {
    try {
      const mgr = await getWhatsappManager();
      if (!mgr.ownedBy(req.params.sessionId, res.locals.uid as string)) {
        res.status(403).json({ error: 'That WhatsApp session belongs to another account' });
        return;
      }
      await mgr.logoutSession(req.params.sessionId);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Logout failed' });
    }
  });

  app.get('/api/gmail/inbox', async (req, res) => {
    try {
      const maxResults = Math.max(1, Math.min(100, Number(req.query.maxResults) || 20));
      const credentials = await gmailSenderAccess((res.locals.uid as string), req.query.accountId, true);
      const messages = await listGmailMessages(credentials.accessToken, maxResults);
      res.set('Cache-Control', 'no-store').json({ messages });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Gmail inbox sync error' });
    }
  });

  app.post('/api/gmail/send', async (req, res) => {
    try {
      const { accountId, toEmail, subject, body, threadId, inReplyTo } = req.body;
      if (typeof toEmail !== 'string' || typeof body !== 'string' || !toEmail || !body) {
        res.status(400).json({ error: 'A recipient and message body are required.' });
        return;
      }
      const credentials = await gmailSenderAccess((res.locals.uid as string), accountId);
      const result = await sendGmailMessage({
        accessToken: credentials.accessToken, fromEmail: credentials.email, toEmail,
        subject: subject || 'Following up', body, threadId, inReplyTo,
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

  app.post('/api/ai/build-workflow', async (req, res) => {
    try {
      const prompt = req.body?.prompt;
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) {
        res.status(400).json({ error: 'prompt is required and must be 4000 characters or fewer' });
        return;
      }
      const targetListId = req.body?.targetListId ?? 'ALL';
      const targetTag = req.body?.targetTag ?? 'ALL';
      if (typeof targetListId !== 'string' || targetListId.length > 128 || typeof targetTag !== 'string' || targetTag.length > 128) {
        res.status(400).json({ error: 'targetListId and targetTag must be strings of at most 128 characters' });
        return;
      }
      const generated = await buildWorkflowDraftFromPrompt({ prompt });
      const draft = {
        name: generated.name, mode: 'AI_AUTONOMOUS', status: 'DRAFT', aiMissionPrompt: generated.aiMissionPrompt,
        nodes: [
          { id: 'n_trigger', type: 'trigger_leads', title: 'Lead Source & Tag Filter', subtitle: 'Select list & target tags', x: 60, y: 170, config: { listId: targetListId, tag: targetTag } },
          { id: 'n_guard', type: 'guard_exclusion', title: 'Exclusion & Dedupe Guard', subtitle: 'Check OutreachLog ledger', x: 270, y: 170, config: { excludeContacted: true } },
          { id: 'n_ai', type: 'ai_personalizer', title: 'AI Brain / Personalizer', subtitle: 'Gemini AI per lead', x: 480, y: 170, config: {} },
          { id: 'n_router', type: 'router_split', title: 'Channel Router', subtitle: 'Route by available contact', x: 690, y: 170, config: { strategy: 'AUTO' } },
          { id: 'n_wa', type: 'whatsapp_sender', title: 'WhatsApp Sender', subtitle: 'Selected connected accounts', x: 910, y: 75, config: {} },
          { id: 'n_gmail', type: 'gmail_sender', title: 'Gmail Sender', subtitle: 'Selected authorized accounts', x: 910, y: 265, config: {} },
          { id: 'n_wait', type: 'wait_followup', title: 'Wait & Follow-Up', subtitle: 'Halt automatically on reply', x: 1130, y: 170, config: { waitDays: 3 } },
          { id: 'n_crm', type: 'crm_sync', title: 'CRM & Inbox Sync', subtitle: 'Update lead state', x: 1340, y: 170, config: { nextState: 'FOLLOW_UP' } },
        ],
        edges: [
          { id: 'e1', source: 'n_trigger', target: 'n_guard' }, { id: 'e2', source: 'n_guard', target: 'n_ai' },
          { id: 'e3', source: 'n_ai', target: 'n_router' }, { id: 'e4', source: 'n_router', target: 'n_wa', label: 'Has Phone' },
          { id: 'e5', source: 'n_router', target: 'n_gmail', label: 'Has Email' }, { id: 'e6', source: 'n_wa', target: 'n_wait' },
          { id: 'e7', source: 'n_gmail', target: 'n_wait' }, { id: 'e8', source: 'n_wait', target: 'n_crm' },
        ],
        delayMinSec: 45, delayMaxSec: 120, excludeContacted: true, targetListId, targetTag,
        selectedAccountIds: [], sendLimit: 25, emailsPerHour: 20, runsCount: 0,
      };
      validateWorkflowGraph(draft as any);
      res.set('Cache-Control', 'no-store').json(draft);
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : 'AI workflow draft could not be created' });
    }
  });

  app.post('/api/pipelines/:id/run', async (req, res) => {
    try {
      const run = await startWorkflowRun(res.locals.uid as string, req.params.id, req.body ?? {});
      res.status(202).set('Cache-Control', 'no-store').json(run);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Pipeline run could not be queued';
      const status = message === 'Pipeline not found' ? 404 : /PostgreSQL is not configured|ECONNREFUSED|connect/i.test(message) ? 503 : 400;
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/pipelines/:id/status', async (req, res) => {
    try {
      if (typeof req.body?.runId !== 'string' || !req.body.runId) {
        res.status(400).json({ error: 'runId is required' });
        return;
      }
      const run = await setWorkflowRunStatus(res.locals.uid as string, req.params.id, req.body.runId, req.body.status);
      res.set('Cache-Control', 'no-store').json(run);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Pipeline run status could not be changed';
      res.status(message === 'Pipeline run not found' ? 404 : 400).json({ error: message });
    }
  });

  app.get('/api/pipelines/runs', async (req, res) => {
    try {
      const pipelineId = typeof req.query.pipelineId === 'string' ? req.query.pipelineId : undefined;
      const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
      res.set('Cache-Control', 'no-store').json({ runs: await listWorkflowRuns(res.locals.uid as string, { pipelineId, limit }) });
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : 'Workflow runs could not load' });
    }
  });

  return app;
}
