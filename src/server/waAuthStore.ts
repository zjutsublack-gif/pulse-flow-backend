import fs from 'node:fs';
import {
  BufferJSON,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalKeyStore,
} from '@whiskeysockets/baileys';
import { workspacePool } from './workspaceStore.ts';

/**
 * WhatsApp multi-device credentials live in PostgreSQL so a redeploy, restart or
 * horizontal restart keeps every linked number paired. Without this the socket
 * starts empty and every campaign send fails with "session is not connected".
 */
export const whatsappAuthEnabled = (): boolean => Boolean(process.env.DATABASE_URL);

let schema: Promise<unknown> | undefined;

export async function whatsappPool() {
  const pool = await workspacePool();
  schema ??= pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_auth_state (
      session_id text NOT NULL, key_id text NOT NULL, data jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (session_id, key_id)
    );
    CREATE TABLE IF NOT EXISTS whatsapp_session_registry (
      session_id text PRIMARY KEY, phone text, push_name text,
      status text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE whatsapp_session_registry ADD COLUMN IF NOT EXISTS owner_uid text;
  `).catch((error) => {
    schema = undefined;
    throw error;
  });
  await schema;
  return pool;
}

const parse = (raw: unknown) => JSON.parse(JSON.stringify(raw), BufferJSON.reviver);
const serialize = (value: unknown) => JSON.parse(JSON.stringify(value, BufferJSON.replacer));

async function readKey(sessionId: string, keyId: string) {
  const pool = await whatsappPool();
  const row = (await pool.query(
    'SELECT data FROM whatsapp_auth_state WHERE session_id=$1 AND key_id=$2', [sessionId, keyId],
  )).rows[0];
  return row ? parse(row.data) : null;
}

export async function hasSessionCreds(sessionId: string): Promise<boolean> {
  if (!whatsappAuthEnabled()) return false;
  const pool = await whatsappPool();
  const result = await pool.query(
    "SELECT 1 FROM whatsapp_auth_state WHERE session_id=$1 AND key_id='creds' LIMIT 1", [sessionId],
  );
  return result.rowCount === 1;
}

export async function listPersistedSessions(): Promise<string[]> {
  if (!whatsappAuthEnabled()) return [];
  const pool = await whatsappPool();
  const result = await pool.query("SELECT session_id FROM whatsapp_auth_state WHERE key_id='creds'");
  return result.rows.map((row) => row.session_id as string);
}

export async function useDbAuthState(sessionId: string): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}> {
  const pool = await whatsappPool();
  const storedCreds = (await readKey(sessionId, 'creds')) as AuthenticationCreds | null;
  const creds: AuthenticationCreds = storedCreds ?? initAuthCreds();

  const store: SignalKeyStore = {
    get: async (type, ids) => {
      const result: Record<string, unknown> = {};
      if (!ids.length) return result;
      const { rows } = await pool.query(
        'SELECT key_id, data FROM whatsapp_auth_state WHERE session_id=$1 AND key_id=ANY($2::text[])',
        [sessionId, ids.map((id) => `${type}-${id}`)],
      );
      const byKey = new Map(rows.map((row) => [row.key_id as string, row.data]));
      for (const id of ids) {
        const stored = byKey.get(`${type}-${id}`);
        if (stored === undefined) continue;
        let value = parse(stored);
        if (type === 'app-state-sync-key' && value) {
          value = proto.Message.AppStateSyncKeyData.fromObject(value);
        }
        result[id] = value;
      }
      return result;
    },
    set: async (data) => {
      const removals: string[] = [];
      const upserts: Array<{ key_id: string; data: unknown }> = [];
      for (const [type, byId] of Object.entries(data)) {
        for (const [id, value] of Object.entries(byId ?? {})) {
          if (value === null || value === undefined) removals.push(`${type}-${id}`);
          else upserts.push({ key_id: `${type}-${id}`, data: serialize(value) });
        }
      }
      if (removals.length) {
        await pool.query(
          'DELETE FROM whatsapp_auth_state WHERE session_id=$1 AND key_id=ANY($2::text[])',
          [sessionId, removals],
        );
      }
      if (upserts.length) {
        await pool.query(`
          INSERT INTO whatsapp_auth_state (session_id, key_id, data)
          SELECT $1, key_id, data FROM jsonb_to_recordset($2::jsonb) AS rows(key_id text, data jsonb)
          ON CONFLICT (session_id, key_id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()
        `, [sessionId, JSON.stringify(upserts)]);
      }
    },
  };

  return {
    state: { creds, keys: makeCacheableSignalKeyStore(store) },
    saveCreds: async () => {
      await pool.query(`
        INSERT INTO whatsapp_auth_state (session_id, key_id, data) VALUES ($1,'creds',$2)
        ON CONFLICT (session_id, key_id) DO UPDATE SET data=EXCLUDED.data, updated_at=now()
      `, [sessionId, serialize(creds)]);
    },
  };
}

export async function deleteSessionAuth(sessionId: string): Promise<void> {
  if (!whatsappAuthEnabled()) return;
  const pool = await whatsappPool();
  await pool.query('DELETE FROM whatsapp_auth_state WHERE session_id=$1', [sessionId]);
  await pool.query('DELETE FROM whatsapp_session_registry WHERE session_id=$1', [sessionId]);
}

/** Which workspace user linked each session, so a restart restores per-user ownership. */
export async function getSessionOwners(): Promise<Map<string, string>> {
  if (!whatsappAuthEnabled()) return new Map();
  const pool = await whatsappPool();
  const result = await pool.query(
    "SELECT session_id, owner_uid FROM whatsapp_session_registry WHERE owner_uid IS NOT NULL",
  );
  return new Map(result.rows.map((row) => [row.session_id as string, row.owner_uid as string]));
}

export async function recordSessionStatus(
  sessionId: string,
  status: string,
  phone: string | null,
  pushName: string | null,
  ownerUid?: string | null,
): Promise<void> {
  if (!whatsappAuthEnabled()) return;
  const pool = await whatsappPool();
  await pool.query(`
    INSERT INTO whatsapp_session_registry (session_id, phone, push_name, status, owner_uid, updated_at)
    VALUES ($1,$2,$3,$4,$5,now())
    ON CONFLICT (session_id) DO UPDATE SET
      phone=COALESCE(EXCLUDED.phone, whatsapp_session_registry.phone),
      push_name=COALESCE(EXCLUDED.push_name, whatsapp_session_registry.push_name),
      status=EXCLUDED.status,
      owner_uid=COALESCE(EXCLUDED.owner_uid, whatsapp_session_registry.owner_uid),
      updated_at=now()
  `, [sessionId, phone, pushName, status, ownerUid ?? null]);
}

/**
 * One-time import of credentials that still live in the file session store.
 * Devices linked before this change are only on disk, so without this the
 * Postgres-backed store starts empty and every send fails until a rescan.
 */
export async function importFileSession(sessionId: string, authDir: string): Promise<boolean> {
  if (!whatsappAuthEnabled()) return false;
  if (await hasSessionCreds(sessionId)) return false;
  const credsPath = `${authDir}/creds.json`;
  if (!fs.existsSync(credsPath)) return false;

  const pool = await whatsappPool();
  const rows: Array<{ key_id: string; data: unknown }> = [];
  for (const entry of fs.readdirSync(authDir)) {
    if (!entry.endsWith('.json') || entry.includes('.bad')) continue;
    const keyId = entry === 'creds.json' ? 'creds' : entry.slice(0, -'.json'.length);
    try {
      const raw = JSON.parse(fs.readFileSync(`${authDir}/${entry}`, 'utf8'));
      rows.push({ key_id: keyId, data: serialize(raw) });
    } catch {
      // A half-written key file must not abort the whole import.
    }
  }
  if (!rows.some((row) => row.key_id === 'creds')) return false;

  await pool.query(`
    INSERT INTO whatsapp_auth_state (session_id, key_id, data)
    SELECT $1, key_id, data FROM jsonb_to_recordset($2::jsonb) AS rows(key_id text, data jsonb)
    ON CONFLICT (session_id, key_id) DO NOTHING
  `, [sessionId, JSON.stringify(rows)]);
  return true;
}
/** Keeps the sender account row authoritative so Accounts never shows a stale "Connected". */
export async function syncSessionToWorkspace(
  uid: string | null | undefined,
  sessionId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  if (!whatsappAuthEnabled() || !uid) return;
  const pool = await whatsappPool();
  await pool.query(`
    UPDATE workspace_records SET data = data || $3::jsonb
    WHERE uid=$1 AND collection='senderAccounts' AND data->>'sessionId'=$2
  `, [uid, sessionId, patch]);
}
