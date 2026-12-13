import pg from 'pg';

const { Pool } = pg;
const connectionString = process.env.DATABASE_URL;
const pool = connectionString ? new Pool({ connectionString, max: 8 }) : null;
let initialized: Promise<unknown> | undefined;

export const workspaceCollections = [
  'users', 'workspaceSettings', 'leadLists', 'leads', 'leadChunks', 'senderAccounts',
  'campaigns', 'pipelines', 'outreachLogs', 'conversations',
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
  `).catch((error) => {
    initialized = undefined;
    throw error;
  });
  await initialized;
  return pool;
}

type RecordData = { [key: string]: unknown };
type Write = { kind: 'set' | 'update' | 'delete'; collection: string; id: string; data?: RecordData; merge?: boolean };
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_.@:-]{1,256}$/.test(id);
const validCollection = (name: unknown): name is string =>
  typeof name === 'string' && (workspaceCollections.includes(name) ||
    /^conversations\/[a-zA-Z0-9_.@:-]{1,256}\/messages$/.test(name));

export async function readWorkspace(uid: string, input: RecordData) {
  const { collection, id, after, limit = 500, listId, ownerId } = input;
  if (!validCollection(collection) || (id !== undefined && !validId(id)) ||
      (after !== undefined && !validId(after)) || (listId !== undefined && !validId(listId)) ||
      !Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 10000) throw new TypeError('Invalid workspace query');
  if (ownerId !== undefined && ownerId !== uid) return [];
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
      if (w.kind === 'set' && !w.merge) {
        const rows: Array<{collection: string; id: string; data: RecordData}> = [];
        const seen = new Set<string>();
        while (i < writes.length && writes[i].kind === 'set' && !writes[i].merge) {
          const entry = writes[i];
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
