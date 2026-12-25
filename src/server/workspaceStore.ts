import pg from 'pg';

const { Pool } = pg;
const connectionString = process.env.DATABASE_URL;
const pool = connectionString ? new Pool({ connectionString, max: 8 }) : null;
let initialized: Promise<unknown> | undefined;

export const workspaceCollections = [
  'users', 'workspaceSettings', 'leadLists', 'leads', 'leadChunks', 'senderAccounts',
  'campaigns', 'pipelines', 'outreachLogs',
  // Inbox threads live in their own tables (see ensureInboxTables) so inbox reads,
  // unread counts and thread lookups never scan the leads/outreach JSONB rows.
  // The legacy 'conversations' collection is still accepted on read for old data.
  'inboxThreads', 'inboxMessages',
];

export async function workspacePool() {
  if (!pool) throw new Error('PostgreSQL is not configured');
  initialized ??= pool.query(`
    CREATE TABLE IF NOT EXISTS workspace_records (
      uid text NOT NULL, collection text NOT NULL, id text NOT NULL, data jsonb NOT NULL,
      PRIMARY KEY (uid, collection, id)
    );
    CREATE INDEX IF NOT EXISTS workspace_records_list
      ON workspace_records (uid, collection, (data->>'listId'), id);
    CREATE INDEX IF NOT EXISTS workspace_records_owner
      ON workspace_records (uid, collection, id);
    CREATE INDEX IF NOT EXISTS workspace_records_phone
      ON workspace_records (uid, collection, (data->>'phoneE164'))
      WHERE collection IN ('leads','leadChunks');
    CREATE INDEX IF NOT EXISTS workspace_records_recipient
      ON workspace_records (uid, collection, (lower(data->>'recipientIdentifier')))
      WHERE collection = 'outreachLogs';
  `).catch((error) => {
    initialized = undefined;
    throw error;
  });
  await initialized;
  await ensureInboxTables(pool);
  return pool;
}

/**
 * Dedicated inbox storage, physically separate from the leads table:
 * - inbox_threads: one row per conversation thread (was: conversations)
 * - inbox_messages: one row per message (was: conversations/{id}/messages)
 * - inbox_thread_index: fast (uid, channel, recipientKey) lookup so an inbound
 *   reply finds its existing thread (and lead) in one indexed query instead of
 *   scanning every conversation in the browser.
 * Legacy rows in workspace_records (collection 'conversations') are migrated
 * lazily on first boot; reads keep working for any unmigrated rows.
 */
let inboxReady: Promise<unknown> | undefined;
export async function ensureInboxTables(db: any) {
  inboxReady ??= (async () => {
    await db.query(`
      CREATE OR REPLACE FUNCTION normalize_key(v text) RETURNS text AS $$
      DECLARE d text := regexp_replace(COALESCE(v,''), '[^0-9]', '', 'g');
      BEGIN
        IF length(d) < 7 THEN RETURN ''; END IF;
        IF left(d,2) = '00' THEN d := substr(d,3); END IF;
        IF left(d,1) = '0' THEN
          RETURN CASE WHEN length(d) > 1 THEN substr(d,2) ELSE '' END;
        END IF;
        IF length(d) = 10 THEN RETURN '1' || d; END IF;
        RETURN d;
      END $$ LANGUAGE plpgsql IMMUTABLE;
      CREATE TABLE IF NOT EXISTS inbox_threads (
        uid text NOT NULL, id text NOT NULL, data jsonb NOT NULL,
        channel text NOT NULL DEFAULT '',
        recipient_identifier text NOT NULL DEFAULT '',
        recipient_digits text NOT NULL DEFAULT '',
        lead_id text NOT NULL DEFAULT '',
        unread_count integer NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (uid, id)
      );
      CREATE INDEX IF NOT EXISTS inbox_threads_recipient
        ON inbox_threads (uid, channel, recipient_digits);
      CREATE INDEX IF NOT EXISTS inbox_threads_recipient_raw
        ON inbox_threads (uid, channel, lower(recipient_identifier));
      CREATE INDEX IF NOT EXISTS inbox_threads_updated
        ON inbox_threads (uid, updated_at DESC);
      CREATE INDEX IF NOT EXISTS inbox_threads_lead
        ON inbox_threads (uid, lead_id) WHERE lead_id <> '';
      CREATE TABLE IF NOT EXISTS inbox_messages (
        uid text NOT NULL, thread_id text NOT NULL, id text NOT NULL, data jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (uid, thread_id, id)
      );
      CREATE INDEX IF NOT EXISTS inbox_messages_thread_time
        ON inbox_messages (uid, thread_id, created_at, id);
      CREATE TABLE IF NOT EXISTS inbox_thread_index (
        uid text NOT NULL, channel text NOT NULL, recipient_key text NOT NULL,
        thread_id text NOT NULL, lead_id text NOT NULL DEFAULT '',
        PRIMARY KEY (uid, channel, recipient_key)
      );
      CREATE INDEX IF NOT EXISTS inbox_thread_index_thread
        ON inbox_thread_index (uid, thread_id);
    `);
    // Backfill: recipient_digits must hold the NORMALIZED key (trunk-zero
    // stripped, bare 10-digit prefixed with 1) so lookups by normalized key
    // hit. Rewrites any rows written before normalization (raw digits only).
    await db.query(`
      UPDATE inbox_threads SET recipient_digits = normalize_key(recipient_identifier)
        WHERE recipient_identifier <> '' AND recipient_digits <> normalize_key(recipient_identifier)
    `).catch(() => undefined);
    await db.query(`
      INSERT INTO inbox_thread_index (uid, channel, recipient_key, thread_id, lead_id)
      SELECT uid, channel, recipient_digits, id, lead_id FROM inbox_threads
        WHERE recipient_digits <> ''
      ON CONFLICT (uid, channel, recipient_key) DO NOTHING
    `).catch(() => undefined);
    await db.query(`
      INSERT INTO inbox_thread_index (uid, channel, recipient_key, thread_id, lead_id)
      SELECT uid, channel, 'lead:' || lead_id, id, lead_id FROM inbox_threads
        WHERE lead_id <> ''
      ON CONFLICT (uid, channel, recipient_key) DO NOTHING
    `).catch(() => undefined);
    // Self-check: the SQL mirror must agree with normalizeRecipientKey.
    // (A lost backslash in the regex once made it strip the letter "D"
    // instead of non-digits — fail loudly rather than corrupt index keys.)
    const nk = (await db.query(`
      SELECT normalize_key('+923214230067') AS a, normalize_key('03214230067') AS b,
             normalize_key('2125550147') AS c, normalize_key('+12125550147') AS d
    `)).rows[0];
    if (!nk || nk.a !== '923214230067' || nk.b !== '3214230067' || nk.c !== '12125550147' || nk.d !== '12125550147') {
      throw new Error(`normalize_key SQL mismatch: ${JSON.stringify(nk)}`);
    }
    // One-time lazy migration of legacy conversation rows (idempotent).
    const legacy = await db.query(
      "SELECT count(*)::integer AS n FROM workspace_records WHERE collection='conversations'",
    );
    if (legacy.rows[0]?.n > 0) {
      await db.query(`
        INSERT INTO inbox_threads (uid, id, data, channel, recipient_identifier, recipient_digits, lead_id, unread_count, updated_at)
        SELECT uid, id, data,
          COALESCE(data->>'channel',''),
          COALESCE(data->>'recipientIdentifier',''),
          normalize_key(COALESCE(data->>'recipientIdentifier','')),
          COALESCE(data->>'leadId',''),
          COALESCE((data->>'unreadCount')::integer, 0),
          COALESCE(to_timestamp(NULLIF((data->'updatedAt'->>'seconds')::double precision, 0)), now())
        FROM workspace_records WHERE collection='conversations'
        ON CONFLICT (uid, id) DO NOTHING
      `).catch(() => undefined);
      await db.query(`
        INSERT INTO inbox_messages (uid, thread_id, id, data, created_at)
        SELECT uid, split_part(collection, '/', 2), id, data,
          COALESCE(to_timestamp(NULLIF((data->'createdAt'->>'seconds')::double precision, 0)), now())
        FROM workspace_records WHERE collection LIKE 'conversations/%/messages'
        ON CONFLICT (uid, thread_id, id) DO NOTHING
      `).catch(() => undefined);
      await db.query(`
        INSERT INTO inbox_thread_index (uid, channel, recipient_key, thread_id, lead_id)
        SELECT uid, channel, recipient_digits, id, lead_id FROM inbox_threads
          WHERE recipient_digits <> ''
        ON CONFLICT (uid, channel, recipient_key) DO NOTHING
      `).catch((e) => console.error('[inbox] legacy index backfill failed:', e.message));
      // Migrated threads also need their lead: keys (backfill above ran before
      // the migration inserted these rows).
      await db.query(`
        INSERT INTO inbox_thread_index (uid, channel, recipient_key, thread_id, lead_id)
        SELECT uid, channel, 'lead:' || lead_id, id, lead_id FROM inbox_threads
          WHERE lead_id <> ''
        ON CONFLICT (uid, channel, recipient_key) DO NOTHING
      `).catch((e) => console.error('[inbox] legacy lead index failed:', e.message));
    }
  })().catch((error) => {
    inboxReady = undefined;
    throw error;
  });
  await inboxReady;
}

/**
 * Canonical recipient key stored in recipient_digits / inbox_thread_index:
 * strips a leading 00, drops a trunk zero, and prefixes +1 for bare 10-digit
 * (US/CA) numbers. Must stay in sync with normalizePhoneKey in inboxResolve.ts,
 * normalizePhoneKey in the frontend's src/utils/phone.ts, and the normalize_key
 * SQL function installed by ensureInboxTables.
 */
export const normalizeRecipientKey = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  let digits = value.replace(/\D/g, '');
  if (digits.length < 7) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  const hadTrunkZero = digits.startsWith('0');
  if (hadTrunkZero) digits = digits.slice(1);
  if (!hadTrunkZero && digits.length === 10) digits = `1${digits}`;
  return digits;
};

export const recipientDigitsOf = normalizeRecipientKey;

/** Keep the thread index in sync with an inbox_threads row (called inside callers' transactions). */
export async function syncInboxIndex(client: any, uid: string, thread: Record<string, any>) {
  const threadId = String(thread.id || '');
  if (!threadId) return;
  const channel = String(thread.channel || '');
  const digits = normalizeRecipientKey(thread.recipientIdentifier);
  const leadId = String(thread.leadId || '');
  if (digits) {
    await client.query(`
      INSERT INTO inbox_thread_index (uid, channel, recipient_key, thread_id, lead_id)
      VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (uid, channel, recipient_key)
      DO UPDATE SET thread_id=EXCLUDED.thread_id, lead_id=EXCLUDED.lead_id
    `, [uid, channel, digits, threadId, leadId]);
  }
  if (leadId) {
    // Also index by lead so a reply can find the thread even when the stored
    // recipient number differs in format from the incoming JID digits.
    await client.query(`
      INSERT INTO inbox_thread_index (uid, channel, recipient_key, thread_id, lead_id)
      VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (uid, channel, recipient_key) DO NOTHING
    `, [uid, channel, `lead:${leadId}`, threadId, leadId]).catch(() => undefined);
  }
}

type RecordData = { [key: string]: unknown };
type Write = { kind: 'set' | 'update' | 'delete'; collection: string; id: string; data?: RecordData; merge?: boolean };
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_.@:-]{1,256}$/.test(id);
const validCollection = (name: unknown): name is string =>
  typeof name === 'string' && (workspaceCollections.includes(name) ||
    name === 'conversations' ||
    /^conversations\/[a-zA-Z0-9_.@:-]{1,256}\/messages$/.test(name));

const isLegacyConversationCollection = (name: string) => name === 'conversations';
const legacyMessagesThreadId = (name: string) => name.split('/')[1] || '';

async function readInboxThreads(uid: string, input: RecordData) {
  const db = await workspacePool();
  const limit = Math.min(10000, Math.max(1, Number(input.limit) || 500));
  const after = typeof input.after === 'string' ? input.after : undefined;
  const id = typeof input.id === 'string' ? input.id : undefined;
  const args: unknown[] = [uid];
  const clauses = ['uid = $1'];
  if (id) { args.push(id); clauses.push(`id = $${args.length}`); }
  if (after) { args.push(after); clauses.push(`id > $${args.length}`); }
  args.push(limit);
  const { rows } = await db.query(
    `SELECT id, data FROM inbox_threads WHERE ${clauses.join(' AND ')} ORDER BY id LIMIT $${args.length}`, args,
  );
  const seen = new Set(rows.map((r: any) => r.id));
  let merged = rows;
  // Fall back to any legacy rows not yet migrated (first boot after deploy).
  if (!id) {
    const legacyArgs: unknown[] = [uid, limit];
    const legacy = await db.query(
      `SELECT id, data FROM workspace_records WHERE uid=$1 AND collection='conversations' ORDER BY id LIMIT $2`, legacyArgs,
    );
    const extra = legacy.rows.filter((r: any) => !seen.has(r.id));
    if (extra.length) merged = [...rows, ...extra].slice(0, limit);
  }
  return merged;
}

async function readInboxMessages(uid: string, input: RecordData, collection: string) {
  const db = await workspacePool();
  const threadId = legacyMessagesThreadId(collection);
  const limit = Math.min(10000, Math.max(1, Number(input.limit) || 200));
  const { rows } = await db.query(
    `SELECT id, data FROM inbox_messages WHERE uid=$1 AND thread_id=$2 ORDER BY created_at, id LIMIT $3`,
    [uid, threadId, limit],
  );
  if (rows.length) return rows;
  const legacy = await db.query(
    `SELECT id, data FROM workspace_records WHERE uid=$1 AND collection=$2 ORDER BY id LIMIT $3`,
    [uid, collection, limit],
  );
  return legacy.rows;
}

export async function readWorkspace(uid: string, input: RecordData) {
  const { collection, id, after, limit = 500, listId, ownerId } = input;
  if (!validCollection(collection) || (id !== undefined && !validId(id)) ||
      (after !== undefined && !validId(after)) || (listId !== undefined && !validId(listId)) ||
      !Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 10000) throw new TypeError('Invalid workspace query');
  if (ownerId !== undefined && ownerId !== uid) return [];
  // Inbox reads come from the dedicated tables, never the leads JSONB table.
  if (isLegacyConversationCollection(collection as string)) return readInboxThreads(uid, input);
  if (typeof collection === 'string' && collection.startsWith('conversations/')) {
    return readInboxMessages(uid, input, collection);
  }
  if (collection === 'inboxThreads') return readInboxThreads(uid, input);
  if (collection === 'inboxMessages') return readInboxMessages(uid, input, String(input.threadId || ''));
  const db = await workspacePool();
  const args: unknown[] = [uid, collection];
  const clauses = ['uid = $1', 'collection = $2'];
  for (const [field, value, op] of [['id', id, '='], ['id', after, '>'], ["data->>'listId'", listId, '=']]) {
    if (value !== undefined) {
      args.push(value);
      clauses.push(`${field} ${op} $${args.length}`);
    }
  }
  args.push(limit);
  const { rows } = await db.query(
    `SELECT id, data FROM workspace_records WHERE ${clauses.join(' AND ')} ORDER BY id LIMIT $${args.length}`, args,
  );
  return rows;
}

export async function writeWorkspace(uid: string, input: unknown, insertOnly = false) {
  if (!Array.isArray(input) || input.length > 1000 || input.some((w) =>
    !w || !validCollection(w.collection) || !validId(w.id) ||
    !['set', 'update', 'delete'].includes(w.kind) ||
    (w.kind !== 'delete' && (!w.data || typeof w.data !== 'object' || Array.isArray(w.data))) ||
    (['users', 'workspaceSettings'].includes(w.collection) && w.id !== uid)
  )) throw new TypeError('Invalid workspace writes');

  const writes = input as Write[];
  const db = await workspacePool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < writes.length;) {
      const w = writes[i];
      // Inbox writes go to the dedicated tables (single-row path; batch path below
      // only handles workspace_records collections).
      if (isLegacyConversationCollection(w.collection) || w.collection === 'inboxThreads') {
        if (w.kind === 'delete') {
          await client.query('DELETE FROM inbox_threads WHERE uid=$1 AND id=$2', [uid, w.id]);
          await client.query('DELETE FROM inbox_thread_index WHERE uid=$1 AND thread_id=$2', [uid, w.id]);
        } else if (w.kind === 'update') {
          const cur = await client.query('SELECT data FROM inbox_threads WHERE uid=$1 AND id=$2', [uid, w.id]);
          const base = (cur.rows[0]?.data as RecordData) || { ...(w.data as RecordData), id: w.id, ownerId: uid };
          const next = { ...base, ...(w.data as RecordData), ownerId: uid };
          await client.query(`
            INSERT INTO inbox_threads (uid,id,data,channel,recipient_identifier,recipient_digits,lead_id,unread_count,updated_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
            ON CONFLICT (uid,id) DO UPDATE SET data=EXCLUDED.data, channel=EXCLUDED.channel,
              recipient_identifier=EXCLUDED.recipient_identifier, recipient_digits=EXCLUDED.recipient_digits,
              lead_id=EXCLUDED.lead_id, unread_count=EXCLUDED.unread_count, updated_at=now()
          `, [uid, w.id, next, String(next.channel || ''), String(next.recipientIdentifier || ''),
              recipientDigitsOf(next.recipientIdentifier), String(next.leadId || ''), Number(next.unreadCount) || 0]);
          await syncInboxIndex(client, uid, next);
        } else {
          const next = { ...(w.data as RecordData), ownerId: uid, id: w.id };
          await client.query(`
            INSERT INTO inbox_threads (uid,id,data,channel,recipient_identifier,recipient_digits,lead_id,unread_count,updated_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
            ON CONFLICT (uid,id) DO UPDATE SET data=EXCLUDED.data, channel=EXCLUDED.channel,
              recipient_identifier=EXCLUDED.recipient_identifier, recipient_digits=EXCLUDED.recipient_digits,
              lead_id=EXCLUDED.lead_id, unread_count=EXCLUDED.unread_count, updated_at=now()
          `, [uid, w.id, next, String(next.channel || ''), String(next.recipientIdentifier || ''),
              recipientDigitsOf(next.recipientIdentifier), String(next.leadId || ''), Number(next.unreadCount) || 0]);
          await syncInboxIndex(client, uid, next);
        }
        i++;
        continue;
      }
      if (w.collection.startsWith('conversations/') || w.collection === 'inboxMessages') {
        const threadId = w.collection.startsWith('conversations/')
          ? legacyMessagesThreadId(w.collection)
          : String((w.data as RecordData)?.conversationId || '');
        if (w.kind === 'delete') {
          await client.query('DELETE FROM inbox_messages WHERE uid=$1 AND thread_id=$2 AND id=$3', [uid, threadId, w.id]);
        } else {
          const next = { ...(w.data as RecordData), ownerId: uid, id: w.id, conversationId: threadId };
          await client.query(`
            INSERT INTO inbox_messages (uid,thread_id,id,data,created_at) VALUES ($1,$2,$3,$4,now())
            ON CONFLICT (uid,thread_id,id) DO UPDATE SET data=EXCLUDED.data
          `, [uid, threadId, w.id, next]);
        }
        i++;
        continue;
      }
      if (w.kind === 'set' && !w.merge) {
        const rows: Array<{collection: string; id: string; data: RecordData}> = [];
        const seen = new Set<string>();
        while (i < writes.length && writes[i].kind === 'set' && !writes[i].merge) {
          const entry = writes[i];
          if (isLegacyConversationCollection(entry.collection) || entry.collection === 'inboxThreads' ||
              entry.collection.startsWith('conversations/') || entry.collection === 'inboxMessages') break;
          const key = `${entry.collection}/${entry.id}`;
          if (seen.has(key)) break;
          seen.add(key);
          rows.push({ collection: entry.collection, id: entry.id, data: { ...entry.data, ownerId: uid } });
          i++;
        }
        await client.query(`
          INSERT INTO workspace_records (uid, collection, id, data)
          SELECT $1, collection, id, data FROM jsonb_to_recordset($2::jsonb)
          AS records(collection text, id text, data jsonb)
          ON CONFLICT (uid, collection, id) ${insertOnly ? 'DO NOTHING' : 'DO UPDATE SET data = EXCLUDED.data'}
        `, [uid, JSON.stringify(rows)]);
        continue;
      }
      const args = [uid, w.collection, w.id];
      if (w.kind === 'delete') {
        await client.query('DELETE FROM workspace_records WHERE uid=$1 AND collection=$2 AND id=$3', args);
      } else if (w.kind === 'update') {
        const result = await client.query(
          'UPDATE workspace_records SET data=data || $4::jsonb WHERE uid=$1 AND collection=$2 AND id=$3',
          [...args, { ...w.data, ownerId: uid }],
        );
        if (!result.rowCount) throw new TypeError('Workspace record does not exist');
      } else {
        await client.query(`
          INSERT INTO workspace_records (uid, collection, id, data) VALUES ($1,$2,$3,$4)
          ON CONFLICT (uid, collection, id) DO UPDATE SET data=workspace_records.data || EXCLUDED.data
        `, [...args, { ...w.data, ownerId: uid }]);
      }
      i++;
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
