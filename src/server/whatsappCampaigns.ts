import { randomUUID } from 'node:crypto';
import { ensureInboxTables, normalizeRecipientKey, syncInboxIndex, workspacePool } from './workspaceStore.ts';

/**
 * WhatsApp campaigns are queued and sent by this process, never by the browser.
 * Each job is claimed inside a transaction before dispatch so a pause, restart or
 * second replica can never double-send the same contact.
 */

const WORKER_LOCK = 87415003;

let schema: Promise<unknown> | undefined;

export async function waCampaignPool() {
  const pool = await workspacePool();
  schema ??= pool.query(`
    CREATE TABLE IF NOT EXISTS wa_campaign_runs (
      uid text NOT NULL, id text NOT NULL, next_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (uid, id)
    );
    CREATE TABLE IF NOT EXISTS wa_campaign_jobs (
      uid text NOT NULL, campaign_id text NOT NULL, position integer NOT NULL,
      lead_id text NOT NULL, recipient text NOT NULL, body text NOT NULL,
      status text NOT NULL DEFAULT 'PENDING', attempts integer NOT NULL DEFAULT 0, reason text,
      PRIMARY KEY (uid, campaign_id, position), UNIQUE (uid, campaign_id, recipient)
    );
    CREATE INDEX IF NOT EXISTS wa_campaign_pending ON wa_campaign_jobs (uid, campaign_id, position)
      WHERE status = 'PENDING';
    CREATE INDEX IF NOT EXISTS workspace_records_phone
      ON workspace_records (uid, collection, (data->>'phoneE164'))
      WHERE collection IN ('leads','leadChunks');
  `).catch((error) => {
    schema = undefined;
    throw error;
  });
  await schema;
  await ensureInboxTables(pool);
  return pool;
}

const phoneDigits = (value: unknown) =>
  typeof value === 'string' ? value.replace(/\D/g, '') : '';

const clampInt = (value: unknown, min: number, max: number, fallback: number) => {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

export interface WhatsAppCampaignInput {
  name?: string;
  targetListId?: string;
  targetTag?: string;
  selectedAccountIds?: string[];
  subjectTemplate?: string;
  bodyTemplate?: string;
  followUpTemplate?: string;
  pacingMode?: 'FIXED_DELAY' | 'RATE_BASED';
  messagesPerHour?: number;
  delayMinSec?: number;
  delayMaxSec?: number;
  totalAudience?: number;
  excludedCount?: number;
  sendLimit?: number;
  jobs?: Array<{ leadId: string; body: string }>;
}

export async function startWhatsAppCampaign(uid: string, input: WhatsAppCampaignInput) {
  const jobs = Array.isArray(input?.jobs) ? input.jobs : [];
  const accountIds = Array.isArray(input?.selectedAccountIds) ? [...new Set(input.selectedAccountIds)] : [];
  if (!jobs.length || jobs.length > 10000) throw new Error('Add at least one eligible WhatsApp contact');
  if (!accountIds.length) throw new Error('Select the WhatsApp numbers that should send this campaign');
  if (jobs.some((job) => !job?.leadId || typeof job.body !== 'string' || !job.body.trim())) {
    throw new Error('Every WhatsApp message needs a body');
  }

  const pacingMode = input.pacingMode ?? 'FIXED_DELAY';
  if (!['FIXED_DELAY', 'RATE_BASED'].includes(pacingMode)) throw new Error('Invalid campaign pacing mode');
  const delayMinSec = pacingMode === 'RATE_BASED' ? 0 : clampInt(input.delayMinSec, 0, 3600, 20);
  const delayMaxSec = pacingMode === 'RATE_BASED'
    ? 0
    : Math.max(delayMinSec, clampInt(input.delayMaxSec, 0, 3600, Math.max(delayMinSec, 90)));
  const messagesPerHour = clampInt(input.messagesPerHour, 1, 3600, 30);
  const sendLimit = Math.min(jobs.length, clampInt(input.sendLimit, 1, jobs.length, jobs.length));

  const db = await waCampaignPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const workspaceRows = await client.query(
      "SELECT count(*)::integer AS total FROM workspace_records WHERE uid=$1 AND collection='senderAccounts'",
      [uid],
    );
    if (!workspaceRows.rows[0].total) {
      throw new Error(
        'No sender accounts found in the workspace. Add and connect a WhatsApp number in Accounts first.',
      );
    }

    const accounts = await client.query(`
      SELECT id FROM workspace_records
      WHERE uid=$1 AND collection='senderAccounts' AND id=ANY($2::text[])
        AND data->>'channel'='WHATSAPP' AND data->>'isActive'='true'
    `, [uid, accountIds]);
    if (accounts.rowCount !== accountIds.length) {
      throw new Error('Every selected WhatsApp number must still be active in Accounts');
    }

    const leads = await client.query(
      "SELECT id,data FROM workspace_records WHERE uid=$1 AND collection='leads' AND id=ANY($2::text[])",
      [uid, jobs.map((job) => job.leadId)],
    );
    const byId = new Map(leads.rows.map((row) => [row.id as string, row.data as Record<string, any>]));

    const recipients = new Set<string>();
    const queued: Array<{ position: number; lead_id: string; recipient: string; body: string }> = [];
    for (const job of jobs) {
      if (queued.length >= sendLimit) break;
      const lead = byId.get(job.leadId);
      if (!lead || lead.doNotContact || lead.previouslyContacted) continue;
      const digits = phoneDigits(lead.phoneE164);
      if (digits.length < 7) continue;
      if (recipients.has(digits)) continue;
      recipients.add(digits);
      queued.push({
        position: queued.length,
        lead_id: job.leadId,
        recipient: digits,
        body: job.body.slice(0, 4000),
      });
    }
    if (!queued.length) throw new Error('No eligible WhatsApp recipients were found');

    const id = randomUUID();
    const stamp = { seconds: Date.now() / 1000 };
    const campaign = {
      id, ownerId: uid,
      name: String(input.name || 'WhatsApp Outreach').slice(0, 180),
      status: 'LIVE', channel: 'WHATSAPP', execution: 'BACKEND',
      targetListId: input.targetListId ?? '', targetTag: input.targetTag ?? '',
      selectedAccountIds: accounts.rows.map((row) => row.id),
      subjectTemplate: input.subjectTemplate ?? '', bodyTemplate: input.bodyTemplate ?? '',
      followUpTemplate: input.followUpTemplate ?? '', pacingMode,
      emailsPerHour: messagesPerHour, messagesPerHour,
      delayMinSec, delayMaxSec,
      totalAudience: Number(input.totalAudience) || jobs.length,
      totalEligible: queued.length, sendLimit: queued.length,
      sentCount: 0, failedCount: 0, skippedCount: 0,
      excludedCount: (Number(input.excludedCount) || 0) + jobs.length - queued.length,
      replyCount: 0, interestedCount: 0,
      createdAt: stamp, updatedAt: stamp, workerNotice: '',
    };

    await client.query("INSERT INTO workspace_records VALUES ($1,'campaigns',$2,$3)", [uid, id, campaign]);
    await client.query('INSERT INTO wa_campaign_runs (uid,id) VALUES ($1,$2)', [uid, id]);
    await client.query(`
      INSERT INTO wa_campaign_jobs (uid,campaign_id,position,lead_id,recipient,body)
      SELECT $1,$2,position,lead_id,recipient,body
      FROM jsonb_to_recordset($3::jsonb) AS jobs(position int,lead_id text,recipient text,body text)
    `, [uid, id, JSON.stringify(queued)]);
    await client.query('COMMIT');
    return campaign;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function setWhatsAppCampaignStatus(uid: string, id: string, status: unknown) {
  if (!['LIVE', 'PAUSED', 'STOPPED', 'COMPLETED'].includes(String(status))) throw new Error('Invalid status');
  const db = await waCampaignPool();
  const result = await db.query(`
    UPDATE workspace_records
    SET data = data || jsonb_build_object('status', $3::text, 'workerNotice', '')
    WHERE uid=$1 AND id=$2 AND collection='campaigns' AND data->>'execution'='BACKEND'
      AND data->>'channel'='WHATSAPP'
      AND data->>'status' IN ('LIVE','PAUSED','STOPPED')
    RETURNING data
  `, [uid, id, String(status)]);
  if (!result.rowCount) throw new Error('Campaign is unavailable or has already ended');
  if (String(status) === 'LIVE') {
    await db.query(
      'INSERT INTO wa_campaign_runs (uid,id) VALUES ($1,$2) ON CONFLICT (uid,id) DO UPDATE SET next_at=now()',
      [uid, id],
    );
  }
  return result.rows[0].data;
}

export async function listBackendCampaigns(uid: string) {
  const db = await waCampaignPool();
  const result = await db.query(`
    SELECT data FROM workspace_records
    WHERE uid=$1 AND collection='campaigns' AND data->>'execution'='BACKEND'
    ORDER BY (data->'createdAt'->>'seconds')::numeric DESC NULLS LAST LIMIT 200
  `, [uid]);
  return result.rows.map((row) => row.data);
}

async function patchCampaign(client: any, uid: string, id: string, patch: Record<string, unknown>) {
  // workspace_records only has (uid, collection, id, data) — timestamps live inside `data`.
  await client.query(
    "UPDATE workspace_records SET data=data || $3::jsonb WHERE uid=$1 AND collection='campaigns' AND id=$2",
    [uid, id, { ...patch, updatedAt: { seconds: Date.now() / 1000 } }],
  );
}

const sentTodayFor = (account: Record<string, any>) => {
  const today = new Date().toISOString().slice(0, 10);
  return String(account.lastSentAt || '').slice(0, 10) === today ? Number(account.sentToday) || 0 : 0;
};

type Deliver = (params: { sessionId: string; toPhoneE164: string; text: string }) => Promise<{ messageId: string }>;

export async function dispatchWhatsAppCampaigns(deliver?: Deliver) {
  const db = await waCampaignPool();
  const { whatsappManager } = await import('./whatsappService.ts');
  const send: Deliver = deliver ?? ((params) => whatsappManager.sendMessage(params));

  const client = await db.connect();
  let locked = false;
  try {
    locked = (await client.query('SELECT pg_try_advisory_lock($1) AS locked', [WORKER_LOCK])).rows[0].locked;
    if (!locked) return;

    // A crash mid-send is ambiguous for the recipient, so never replay it silently.
    const interrupted = await client.query(`
      UPDATE wa_campaign_jobs SET status='UNCERTAIN', reason='Worker stopped during send'
      WHERE status='SENDING' RETURNING uid,campaign_id
    `);
    for (const row of interrupted.rows) {
      await client.query(`
        UPDATE workspace_records SET data = data || jsonb_build_object(
          'status','PAUSED',
          'workerNotice','A WhatsApp delivery could not be confirmed. Check the phone before resuming.',
          'failedCount', COALESCE((data->>'failedCount')::integer,0)+1)
        WHERE uid=$1 AND id=$2 AND collection='campaigns' AND data->>'status'='LIVE'
      `, [row.uid, row.campaign_id]);
    }

    const runs = await client.query(`
      SELECT r.uid, r.id, c.data AS campaign
      FROM wa_campaign_runs r
      JOIN workspace_records c ON c.uid=r.uid AND c.collection='campaigns' AND c.id=r.id
      WHERE r.next_at <= now() AND c.data->>'status'='LIVE' AND c.data->>'channel'='WHATSAPP'
      ORDER BY r.next_at LIMIT 6
    `);

    for (const run of runs.rows) {
      const uid = run.uid as string;
      const id = run.id as string;
      const campaign = run.campaign as Record<string, any>;

      const sentCount = Number(campaign.sentCount) || 0;
      const sendLimit = Number(campaign.sendLimit) || Number(campaign.totalEligible) || 0;
      if (sendLimit > 0 && sentCount >= sendLimit) {
        await patchCampaign(client, uid, id, { status: 'COMPLETED', workerNotice: '' });
        await client.query('DELETE FROM wa_campaign_runs WHERE uid=$1 AND id=$2', [uid, id]);
        continue;
      }

      const next = (await client.query(`
        SELECT * FROM wa_campaign_jobs
        WHERE uid=$1 AND campaign_id=$2 AND status='PENDING'
        ORDER BY position LIMIT 1
      `, [uid, id])).rows[0];
      if (!next) {
        await patchCampaign(client, uid, id, { status: 'COMPLETED', workerNotice: '' });
        await client.query('DELETE FROM wa_campaign_runs WHERE uid=$1 AND id=$2', [uid, id]);
        continue;
      }

      const lead = (await client.query(
        "SELECT data FROM workspace_records WHERE uid=$1 AND collection='leads' AND id=$2",
        [uid, next.lead_id],
      )).rows[0]?.data as Record<string, any> | undefined;

      const excluded = await client.query(`
        SELECT 1 FROM workspace_records
        WHERE uid=$1 AND collection='outreachLogs'
          AND data->>'channel'='WHATSAPP'
          AND regexp_replace(COALESCE(data->>'recipientIdentifier',''), '\\D', '', 'g')=$2
          AND data->>'status' IN ('SENT','DELIVERED','READ','REPLIED')
        LIMIT 1
      `, [uid, next.recipient]);

      if (!lead || lead.doNotContact || excluded.rowCount ||
          phoneDigits(lead.phoneE164) !== next.recipient) {
        await client.query(
          "UPDATE wa_campaign_jobs SET status='SKIPPED', reason='Lead is no longer eligible' WHERE uid=$1 AND campaign_id=$2 AND position=$3",
          [uid, id, next.position],
        );
        await patchCampaign(client, uid, id, { skippedCount: (Number(campaign.skippedCount) || 0) + 1 });
        await client.query('UPDATE wa_campaign_runs SET next_at=now() WHERE uid=$1 AND id=$2', [uid, id]);
        continue;
      }

      const senders = await client.query(`
        SELECT id, data FROM workspace_records
        WHERE uid=$1 AND collection='senderAccounts' AND id=ANY($2::text[])
          AND data->>'channel'='WHATSAPP' AND data->>'isActive'='true'
      `, [uid, campaign.selectedAccountIds]);

      const sessions = new Map(whatsappManager.listSessions().map((session) => [session.sessionId, session]));

      const now = Date.now();
      const perAccountInterval = Math.ceil(3_600_000 / Math.max(1, Number(campaign.messagesPerHour) || 30));
      const minDelay = Math.max(0, Number(campaign.delayMinSec) || 0) * 1000;
      const maxDelay = Math.max(minDelay, (Number(campaign.delayMaxSec) || 0) * 1000);

      const candidates = senders.rows
        .map((row) => {
          const data = row.data as Record<string, any>;
          const session = sessions.get(String(data.sessionId || ''));
          return {
            id: row.id as string,
            data,
            sessionId: String(data.sessionId || ''),
            connected: session?.status === 'CONNECTED',
            sent: sentTodayFor(data),
            limit: Number(data.dailyLimit) || 0,
            due: (Date.parse(String(data.lastSentAt || '')) || 0) + perAccountInterval,
          };
        })
        .filter((row) => row.sessionId && row.sent < row.limit);

      if (!candidates.length) {
        await patchCampaign(client, uid, id, {
          status: 'PAUSED',
          workerNotice: 'No active WhatsApp number has daily capacity left. Raise the daily limit or add a number in Accounts.',
        });
        await client.query('UPDATE wa_campaign_runs SET next_at=now() WHERE uid=$1 AND id=$2', [uid, id]);
        continue;
      }

      const preferredId = campaign.stickySenderEnabled === false ? '' : String(lead.stickyWhatsappAccountId || '');
      const ready = candidates.filter((row) => row.due <= now);
      const online = (ready.length ? ready : candidates).filter((row) => row.connected);

      if (!online.length) {
        // A socket blip must not kill a running campaign: retry in ~15s and keep it LIVE.
        const target = (ready[0] ?? candidates[0]).sessionId;
        try {
          await whatsappManager.ensureConnected(target, 8_000);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'A WhatsApp session is offline.';
          await patchCampaign(client, uid, id, {
            workerNotice: `${message} Retrying automatically — reconnect this number in Accounts if it stays offline.`,
          });
          await client.query(
            'UPDATE wa_campaign_runs SET next_at=now()+interval \'15 seconds\' WHERE uid=$1 AND id=$2',
            [uid, id],
          );
          continue;
        }
        await client.query('UPDATE wa_campaign_runs SET next_at=now() WHERE uid=$1 AND id=$2', [uid, id]);
        continue;
      }

      if (!ready.length) {
        await client.query(
          'UPDATE wa_campaign_runs SET next_at=to_timestamp($3/1000.0) WHERE uid=$1 AND id=$2',
          [uid, id, Math.min(...candidates.map((row) => row.due))],
        );
        continue;
      }

      const sender = online.find((row) => row.id === preferredId)
        ?? [...online].sort((a, b) => a.sent - b.sent)[0];
      const jitter = minDelay + Math.round(Math.random() * Math.max(0, maxDelay - minDelay));
      const pace = campaign.pacingMode === 'RATE_BASED'
        ? Math.ceil(perAccountInterval / Math.max(1, candidates.length))
        : Math.max(perAccountInterval, jitter);

      await client.query('BEGIN');
      const claim = await client.query(`
        SELECT data->>'status' AS status FROM workspace_records
        WHERE uid=$1 AND collection='campaigns' AND id=$2 FOR UPDATE
      `, [uid, id]);
      if (claim.rows[0]?.status !== 'LIVE') {
        await client.query('ROLLBACK');
        continue;
      }
      const jobClaim = await client.query(`
        UPDATE wa_campaign_jobs SET status='SENDING'
        WHERE uid=$1 AND campaign_id=$2 AND position=$3 AND status='PENDING'
        RETURNING position
      `, [uid, id, next.position]);
      if (!jobClaim.rowCount) {
        await client.query('ROLLBACK');
        continue;
      }
      const claimedAt = new Date();
      await client.query(
        "UPDATE workspace_records SET data=data || $3::jsonb WHERE uid=$1 AND collection='senderAccounts' AND id=$2",
        [uid, sender.id, {
          lastSentAt: claimedAt.toISOString(),
          sentToday: sender.sent + 1,
          status: 'CONNECTED',
        }],
      );
      await client.query(
        'UPDATE wa_campaign_runs SET next_at=to_timestamp($3/1000.0) WHERE uid=$1 AND id=$2',
        [uid, id, claimedAt.getTime() + pace],
      );
      await client.query('COMMIT');

      let result: { messageId: string };
      try {
        result = await send({
          sessionId: sender.sessionId,
          toPhoneE164: `+${next.recipient}`,
          text: next.body,
        });
      } catch (error) {
        const attempts = Number(next.attempts) || 0;
        const message = error instanceof Error ? error.message : 'WhatsApp send failed';
        // A dropped socket is transient: requeue the message and keep the campaign LIVE.
        const transient = /not connected|socket|timeout|ECONN|Connection|restart/i.test(message);
        const retry = attempts < 3;
        await client.query('BEGIN');
        await client.query(
          retry
            ? "UPDATE wa_campaign_jobs SET status='PENDING', attempts=attempts+1, reason=$4 WHERE uid=$1 AND campaign_id=$2 AND position=$3"
            : "UPDATE wa_campaign_jobs SET status='FAILED', attempts=attempts+1, reason=$4 WHERE uid=$1 AND campaign_id=$2 AND position=$3",
          [uid, id, next.position, message],
        );
        await patchCampaign(client, uid, id, retry
          ? {
              workerNotice: transient
                ? `${message} Retrying automatically.`
                : `${message} Retrying (${attempts + 1}/3).`,
            }
          : {
              status: 'PAUSED',
              workerNotice: message,
              failedCount: (Number(campaign.failedCount) || 0) + 1,
            });
        await client.query('COMMIT');
        if (retry) {
          await client.query(
            'UPDATE wa_campaign_runs SET next_at=now()+interval \'15 seconds\' WHERE uid=$1 AND id=$2',
            [uid, id],
          );
        }
        continue;
      }

      const stamp = { seconds: Date.now() / 1000 };
      const logId = randomUUID();
      await client.query('BEGIN');
      const log = {
        id: logId, ownerId: uid, campaignId: id, leadId: lead.id as string,
        leadName: lead.businessName, pipelineId: '',
        senderAccountId: sender.id, senderIdentifier: String(sender.data.identifier || ''),
        channel: 'WHATSAPP', recipientIdentifier: `+${next.recipient}`,
        subject: '', messageBody: next.body, status: 'SENT',
        externalMessageId: result.messageId, threadId: '', createdAt: stamp, updatedAt: stamp,
      };
      await client.query("INSERT INTO workspace_records VALUES ($1,'outreachLogs',$2,$3)", [uid, logId, log]);
      await client.query(
        "UPDATE workspace_records SET data=data || $3::jsonb WHERE uid=$1 AND collection='leads' AND id=$2",
        [uid, next.lead_id, {
          previouslyContacted: true,
          stickyWhatsappAccountId: sender.id,
          pipelineState: lead.pipelineState === 'NEW_LEAD' ? 'FOLLOW_UP' : lead.pipelineState,
          updatedAt: stamp,
        }],
      );
      await recordWhatsAppConversation(client, uid, lead, log, stamp);
      await client.query(
        "UPDATE wa_campaign_jobs SET status='SENT', reason=NULL WHERE uid=$1 AND campaign_id=$2 AND position=$3",
        [uid, id, next.position],
      );

      const nextSentCount = (Number(campaign.sentCount) || 0) + 1;
      await patchCampaign(client, uid, id, nextSentCount >= sendLimit
        ? { sentCount: nextSentCount, status: 'COMPLETED', workerNotice: '' }
        : { sentCount: nextSentCount });
      if (nextSentCount >= sendLimit) {
        await client.query('DELETE FROM wa_campaign_runs WHERE uid=$1 AND id=$2', [uid, id]);
      }
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock($1)', [WORKER_LOCK]);
    } finally {
      client.release();
    }
  }
}

async function recordWhatsAppConversation(
  client: any,
  uid: string,
  lead: Record<string, any>,
  log: Record<string, any>,
  stamp: { seconds: number },
) {
  // Fast path: dedicated inbox index (one indexed lookup, no table scan).
  const indexed = (await client.query(
    `SELECT thread_id FROM inbox_thread_index WHERE uid=$1 AND channel='WHATSAPP' AND recipient_key=$2 LIMIT 1`,
    [uid, normalizeRecipientKey(log.recipientIdentifier)],
  )).rows[0];
  let existing: any = indexed
    ? (await client.query('SELECT id, data FROM inbox_threads WHERE uid=$1 AND id=$2', [uid, indexed.thread_id])).rows[0]
    : undefined;
  if (!existing) {
    // Legacy fallback: raw digits against unmigrated conversation rows.
    existing = (await client.query(`
      SELECT id, data FROM workspace_records
      WHERE uid=$1 AND collection='conversations' AND data->>'channel'='WHATSAPP'
        AND regexp_replace(COALESCE(data->>'recipientIdentifier',''), '\D', '', 'g')=$2
      LIMIT 1
    `, [uid, phoneDigits(log.recipientIdentifier)])).rows[0];
  }
  const id = (existing?.id as string) || randomUUID();
  const row = {
    ...existing?.data, id, ownerId: uid, leadId: lead.id, leadName: lead.businessName,
    leadCategory: lead.category || 'WhatsApp Contact', leadRating: lead.rating || 0,
    leadReviews: lead.reviewCount || 0, leadHighlight: lead.reviewHighlight || '',
    leadCity: lead.city || '', leadState: lead.state || '', leadTags: lead.tags || [],
    channel: 'WHATSAPP', senderAccountId: log.senderAccountId,
    senderIdentifier: log.senderIdentifier, recipientIdentifier: log.recipientIdentifier,
    threadId: '', lastMessagePreview: String(log.messageBody).slice(0, 140),
    unreadCount: Number(existing?.data?.unreadCount) || 0,
    pipelineState: lead.pipelineState === 'NEW_LEAD' ? 'FOLLOW_UP' : lead.pipelineState,
    createdAt: existing?.data?.createdAt || stamp, updatedAt: stamp,
  };
  await client.query(`
    INSERT INTO inbox_threads (uid,id,data,channel,recipient_identifier,recipient_digits,lead_id,unread_count,updated_at)
    VALUES ($1,$2,$3,'WHATSAPP',$4,$5,$6,$7,now())
    ON CONFLICT (uid,id) DO UPDATE SET data=EXCLUDED.data, recipient_identifier=EXCLUDED.recipient_identifier,
      recipient_digits=EXCLUDED.recipient_digits, lead_id=EXCLUDED.lead_id, unread_count=EXCLUDED.unread_count, updated_at=now()
  `, [uid, id, row, row.recipientIdentifier, normalizeRecipientKey(row.recipientIdentifier), String(row.leadId || ''), Number(row.unreadCount) || 0]);
  await syncInboxIndex(client, uid, row);

  const messageId = randomUUID();
  await client.query('INSERT INTO inbox_messages (uid,thread_id,id,data,created_at) VALUES ($1,$2,$3,$4,now())', [uid, id, messageId, {
    id: messageId, ownerId: uid, conversationId: id, direction: 'OUTBOUND', channel: 'WHATSAPP',
    senderIdentifier: log.senderIdentifier, subject: '', body: log.messageBody,
    externalMessageId: log.externalMessageId, createdAt: stamp, updatedAt: stamp,
  }]);
  return;
}

async function recordWhatsAppConversationLegacy(
  client: any,
  uid: string,
  lead: Record<string, any>,
  log: Record<string, any>,
  stamp: { seconds: number },
) {
  const existing = (await client.query(`
    SELECT id, data FROM workspace_records
    WHERE uid=$1 AND collection='conversations' AND data->>'channel'='WHATSAPP'
      AND regexp_replace(COALESCE(data->>'recipientIdentifier',''), '\\D', '', 'g')=$2
    LIMIT 1
  `, [uid, phoneDigits(log.recipientIdentifier)])).rows[0];

  const id = (existing?.id as string) || randomUUID();
  const row = {
    ...existing?.data, id, ownerId: uid, leadId: lead.id, leadName: lead.businessName,
    leadCategory: lead.category || 'WhatsApp Contact', leadRating: lead.rating || 0,
    leadReviews: lead.reviewCount || 0, leadHighlight: lead.reviewHighlight || '',
    leadCity: lead.city || '', leadState: lead.state || '', leadTags: lead.tags || [],
    channel: 'WHATSAPP', senderAccountId: log.senderAccountId,
    senderIdentifier: log.senderIdentifier, recipientIdentifier: log.recipientIdentifier,
    threadId: '', lastMessagePreview: String(log.messageBody).slice(0, 140),
    unreadCount: Number(existing?.data?.unreadCount) || 0,
    pipelineState: lead.pipelineState === 'NEW_LEAD' ? 'FOLLOW_UP' : lead.pipelineState,
    createdAt: existing?.data?.createdAt || stamp, updatedAt: stamp,
  };
  await client.query(`
    INSERT INTO workspace_records VALUES ($1,'conversations',$2,$3)
    ON CONFLICT (uid,collection,id) DO UPDATE SET data=EXCLUDED.data
  `, [uid, id, row]);

  const messageId = randomUUID();
  await client.query('INSERT INTO workspace_records VALUES ($1,$2,$3,$4)', [uid, `conversations/${id}/messages`, messageId, {
    id: messageId, ownerId: uid, conversationId: id, direction: 'OUTBOUND', channel: 'WHATSAPP',
    senderIdentifier: log.senderIdentifier, subject: '', body: log.messageBody,
    externalMessageId: log.externalMessageId, createdAt: stamp, updatedAt: stamp,
  }]);
}

export function startWhatsAppCampaignWorker() {
  if (!process.env.DATABASE_URL) return;
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void dispatchWhatsAppCampaigns()
      .catch(() => console.error('WhatsApp campaign worker could not complete a polling cycle'))
      .finally(() => { busy = false; });
  }, 1000);
  timer.unref();
}

export function whatsappWorkerEnabled(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

export async function deleteWhatsAppCampaign(uid: string, id: string) {
  const db = await waCampaignPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT 1 FROM workspace_records WHERE uid=$1 AND collection='campaigns' AND id=$2 FOR UPDATE",
      [uid, id],
    );
    const active = await client.query(
      "SELECT 1 FROM wa_campaign_jobs WHERE uid=$1 AND campaign_id=$2 AND status='SENDING' LIMIT 1",
      [uid, id],
    );
    if (active.rowCount) {
      throw new Error('A WhatsApp message is being sent. Pause the campaign and try again after it finishes.');
    }
    await client.query('DELETE FROM wa_campaign_jobs WHERE uid=$1 AND campaign_id=$2', [uid, id]);
    await client.query('DELETE FROM wa_campaign_runs WHERE uid=$1 AND id=$2', [uid, id]);
    await client.query("DELETE FROM workspace_records WHERE uid=$1 AND collection='campaigns' AND id=$2", [uid, id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
