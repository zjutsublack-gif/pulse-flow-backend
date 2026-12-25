import { randomUUID } from 'node:crypto';
import { ensureInboxTables, normalizeRecipientKey, syncInboxIndex, workspacePool } from './workspaceStore.ts';

/**
 * Server-side inbox identity resolution.
 *
 * Before this, the browser matched an inbound WhatsApp reply to a lead with an
 * exact string compare (`lead.phoneE164 === fromPhoneE164`) over the in-memory
 * lead list. That failed whenever formats differed (trunk zero, missing country
 * code, spaces) or Baileys delivered a LID instead of a phone number — so every
 * reply created a brand-new inbox thread with a garbage number.
 *
 * This resolver runs in Postgres with indexes:
 *  1. exact recipient-digits thread lookup (inbox_thread_index)
 *  2. lead lookup by normalized phone digits (exact, then suffix/country-code)
 *  3. thread lookup by leadId
 * and upserts the thread + message in the dedicated inbox tables. The browser
 * only mirrors the result into state. No full scans anywhere.
 */

const digitsOf = (value: unknown) =>
  typeof value === 'string' ? value.replace(/\D/g, '') : '';

/** Canonical key: strip 00 prefix and trunk zero, add +1 for bare 10-digit. */
export function normalizePhoneKey(value: unknown): string {
  let digits = digitsOf(value);
  if (digits.length < 7) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  const hadTrunkZero = digits.startsWith('0');
  if (hadTrunkZero) digits = digits.slice(1);
  // Only treat a bare 10-digit number as US/CA when it had no trunk zero:
  // 0321... (PK trunk) must stay 321... so it suffix-matches 92321...,
  // while 2125550147 (US local) becomes 12125550147.
  if (!hadTrunkZero && digits.length === 10) digits = `1${digits}`;
  return digits;
}

export interface ResolvedInbound {
  threadId: string;
  created: boolean;
  lead: Record<string, any> | null;
  thread: Record<string, any>;
  matchedBy: 'thread-index' | 'phone' | 'lead' | 'new' | 'lid' | 'unresolved-lid';
}

async function findLeadByPhone(client: any, uid: string, rawPhone: string) {
  const key = normalizePhoneKey(rawPhone);
  if (!key) return null;
  // Exact digits (covers E.164 stored numbers — the common case, indexed).
  const exact = (await client.query(
    `SELECT id, data FROM workspace_records
     WHERE uid=$1 AND collection IN ('leads','leadChunks')
       AND regexp_replace(COALESCE(data->>'phoneE164',''), '\\D', '', 'g')=$2
     LIMIT 1`,
    [uid, digitsOf(rawPhone) || key],
  )).rows[0];
  if (exact?.data?.phoneE164) return exact.data as Record<string, any>;
  // Normalized / suffix match for trunk-zero or missing-country-code numbers.
  const rows = (await client.query(
    `SELECT id, data FROM workspace_records
     WHERE uid=$1 AND collection IN ('leads','leadChunks')
       AND data->>'phoneE164' IS NOT NULL AND data->>'phoneE164' <> ''
     ORDER BY id LIMIT 5000`,
    [uid],
  )).rows;
  for (const row of rows) {
    const stored = normalizePhoneKey(row.data?.phoneE164);
    if (!stored) continue;
    if (stored === key) return row.data;
    const [longer, shorter] = key.length > stored.length ? [key, stored] : [stored, key];
    if (longer.endsWith(shorter) && longer.length - shorter.length <= 3 && shorter.length >= 7) {
      return row.data;
    }
  }
  return null;
}

async function findThread(client: any, uid: string, channel: string, recipientKey: string) {
  if (!recipientKey) return null;
  const indexed = (await client.query(
    `SELECT thread_id FROM inbox_thread_index WHERE uid=$1 AND channel=$2 AND recipient_key=$3 LIMIT 1`,
    [uid, channel, recipientKey],
  )).rows[0];
  if (indexed?.thread_id) {
    const row = (await client.query(
      'SELECT id, data FROM inbox_threads WHERE uid=$1 AND id=$2', [uid, indexed.thread_id],
    )).rows[0];
    if (row) return row.data as Record<string, any>;
  }
  const direct = (await client.query(
    `SELECT id, data FROM inbox_threads
     WHERE uid=$1 AND channel=$2 AND recipient_digits=$3 LIMIT 1`,
    [uid, channel, recipientKey],
  )).rows[0];
  if (direct) return direct.data as Record<string, any>;
  return null;
}

/**
 * Format-variant fallback: a trunk-zero reply keys as the national number
 * (321...) while the stored thread keys as E.164 (92321...) — exact lookups
 * miss. When the lead suffix-match finds nothing (contact not in lead lists),
 * reuse a thread whose stored key ends with the incoming key (or vice versa)
 * within a small country-code difference. Bounded scan over this user's
 * WhatsApp thread keys only.
 */
async function findThreadBySuffix(client: any, uid: string, recipientKey: string) {
  if (!recipientKey || recipientKey.length < 7) return null;
  const rows = (await client.query(
    `SELECT recipient_key, thread_id FROM inbox_thread_index
     WHERE uid=$1 AND channel='WHATSAPP' AND recipient_key NOT LIKE 'lead:%'
     ORDER BY recipient_key LIMIT 5000`,
    [uid],
  )).rows;
  for (const row of rows) {
    const stored = String(row.recipient_key || '');
    if (!stored || stored.length < 7) continue;
    const [longer, shorter] = recipientKey.length > stored.length
      ? [recipientKey, stored] : [stored, recipientKey];
    if (longer.endsWith(shorter) && longer.length - shorter.length <= 3) {
      const thread = (await client.query(
        'SELECT data FROM inbox_threads WHERE uid=$1 AND id=$2', [uid, row.thread_id],
      )).rows[0];
      if (thread) return thread.data as Record<string, any>;
    }
  }
  return null;
}

export async function resolveInboundWhatsApp(uid: string, params: {
  fromPhoneE164: string;
  unresolvedLid?: boolean;
  pushName: string;
  body: string;
  externalMessageId: string;
  sessionId: string;
  senderAccountId?: string;
  senderIdentifier?: string;
}): Promise<ResolvedInbound> {
  const db = await workspacePool();
  await ensureInboxTables(db);
  const client = await db.connect();
  const stamp = { seconds: Date.now() / 1000 };
  try {
    await client.query('BEGIN');

    const isLid = Boolean(params.unresolvedLid) || params.fromPhoneE164.trim().endsWith('@lid');
    const recipientIdentifier = isLid
      ? `${digitsOf(params.fromPhoneE164)}@lid`
      : params.fromPhoneE164;
    const recipientKey = isLid ? recipientIdentifier : normalizePhoneKey(params.fromPhoneE164);

    // Match the LEAD first (normalized phone, suffix-aware), then reuse that
    // lead's thread. Matching by raw recipient first created duplicate threads
    // whenever the incoming format differed (trunk zero, missing country code):
    // the thread lookup missed, a new thread was created for the same lead.
    let thread: Record<string, any> | null = null;
    let matchedBy: ResolvedInbound['matchedBy'] = 'thread-index';
    let lead: Record<string, any> | null = null;

    if (!isLid) {
      lead = await findLeadByPhone(client, uid, params.fromPhoneE164);
      if (lead) {
        matchedBy = 'phone';
        thread = await findThread(client, uid, 'WHATSAPP', `lead:${lead.id}`);
        if (!thread) {
          const byLead = (await client.query(
            `SELECT data FROM inbox_threads WHERE uid=$1 AND lead_id=$2 AND channel='WHATSAPP' LIMIT 1`,
            [uid, String(lead.id)],
          )).rows[0];
          if (byLead) { thread = byLead.data; matchedBy = 'lead'; }
        }
        if (!thread) thread = await findThread(client, uid, 'WHATSAPP', recipientKey);
      }
    } else {
      matchedBy = 'unresolved-lid';
    }

    // No lead match: fall back to an existing thread for this exact recipient
    // (e.g. a contact who is not in the lead lists).
    if (!thread) thread = await findThread(client, uid, 'WHATSAPP', recipientKey);
    if (!thread && !isLid) {
      thread = await findThreadBySuffix(client, uid, recipientKey);
      if (thread) matchedBy = 'thread-index';
    }
    if (thread?.leadId && !lead) {
      const row = (await client.query(
        `SELECT data FROM workspace_records WHERE uid=$1 AND collection IN ('leads','leadChunks') AND id=$2 LIMIT 1`,
        [uid, String(thread.leadId)],
      )).rows[0];
      lead = row?.data ?? null;
    }

    const created = !thread;
    const threadId = (thread?.id as string) || randomUUID();
    const resolvedRecipient = thread?.recipientIdentifier && !isLid
      ? thread.recipientIdentifier
      : recipientIdentifier;

    // Dedupe: Baileys can redeliver the same message (reconnect/history sync).
    // If this external id already exists in the thread, return it untouched
    // instead of adding a duplicate message and bumping unread again.
    if (thread && params.externalMessageId) {
      const dup = (await client.query(
        `SELECT id FROM inbox_messages
         WHERE uid=$1 AND thread_id=$2 AND data->>'externalMessageId'=$3 LIMIT 1`,
        [uid, threadId, params.externalMessageId],
      )).rows[0];
      if (dup) {
        await client.query('COMMIT');
        return { threadId, created: false, lead, thread: thread as Record<string, any>, matchedBy };
      }
    }

    const row = {
      ...(thread || {}),
      id: threadId,
      ownerId: uid,
      leadId: lead?.id || thread?.leadId || '',
      leadName: lead?.businessName || thread?.leadName || params.pushName || resolvedRecipient,
      leadCategory: lead?.category || thread?.leadCategory || 'WhatsApp Contact',
      leadRating: lead?.rating ?? thread?.leadRating ?? 0,
      leadReviews: lead?.reviewCount ?? thread?.leadReviews ?? 0,
      leadHighlight: lead?.reviewHighlight || thread?.leadHighlight || '',
      leadCity: lead?.city || thread?.leadCity || '',
      leadState: lead?.state || thread?.leadState || '',
      leadTags: lead?.tags || thread?.leadTags || [],
      channel: 'WHATSAPP',
      senderAccountId: params.senderAccountId || thread?.senderAccountId || '',
      senderIdentifier: params.senderIdentifier || thread?.senderIdentifier || params.sessionId,
      // Never overwrite a real phone number with a LID, and vice versa.
      recipientIdentifier: resolvedRecipient,
      threadId: '',
      lastMessagePreview: params.body.slice(0, 140),
      unreadCount: (Number(thread?.unreadCount) || 0) + 1,
      pipelineState: thread?.pipelineState === 'INTERESTED' ? 'INTERESTED' : 'REPLIED',
      createdAt: thread?.createdAt || stamp,
      updatedAt: stamp,
    };

    await client.query(`
      INSERT INTO inbox_threads (uid,id,data,channel,recipient_identifier,recipient_digits,lead_id,unread_count,updated_at)
      VALUES ($1,$2,$3,'WHATSAPP',$4,$5,$6,$7,now())
      ON CONFLICT (uid,id) DO UPDATE SET data=EXCLUDED.data, recipient_identifier=EXCLUDED.recipient_identifier,
        recipient_digits=EXCLUDED.recipient_digits, lead_id=EXCLUDED.lead_id, unread_count=EXCLUDED.unread_count, updated_at=now()
    `, [uid, threadId, row, row.recipientIdentifier, normalizeRecipientKey(row.recipientIdentifier), String(row.leadId || ''), Number(row.unreadCount) || 0]);
    await syncInboxIndex(client, uid, row);

    const messageId = randomUUID();
    await client.query(
      'INSERT INTO inbox_messages (uid,thread_id,id,data,created_at) VALUES ($1,$2,$3,$4,now())',
      [uid, threadId, messageId, {
        id: messageId, ownerId: uid, conversationId: threadId, direction: 'INBOUND', channel: 'WHATSAPP',
        senderIdentifier: resolvedRecipient, subject: '', body: params.body,
        externalMessageId: params.externalMessageId, createdAt: stamp, updatedAt: stamp,
      }],
    );

    // Mark the lead as replied (only when we actually matched one).
    if (lead?.id) {
      await client.query(
        `UPDATE workspace_records SET data = data || $3::jsonb
         WHERE uid=$1 AND collection IN ('leads','leadChunks') AND id=$2`,
        [uid, String(lead.id), {
          pipelineState: row.pipelineState,
          updatedAt: stamp,
        }],
      );
    }

    await client.query('COMMIT');
    return {
      threadId,
      created,
      lead,
      thread: row,
      matchedBy: created ? (isLid ? 'unresolved-lid' : 'new') : matchedBy,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
