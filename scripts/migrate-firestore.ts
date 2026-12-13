import { initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { workspaceCollections, workspacePool, writeWorkspace } from '../src/server/workspaceStore.ts';

const uid = process.env.FIREBASE_OWNER_UID;
const projectId = process.env.FIREBASE_PROJECT_ID;
if (!uid || !projectId) throw new Error('Set FIREBASE_OWNER_UID and FIREBASE_PROJECT_ID');
const apply = process.argv.includes('--apply');
const source = getFirestore(initializeApp({ projectId }));
const target = apply ? await workspacePool() : null;

function serialize(data: object) {
  return JSON.parse(JSON.stringify(data, (_key, value) => value instanceof Timestamp
    ? { seconds: value.seconds, nanoseconds: value.nanoseconds }
    : value));
}

const counts = new Map<string, number>();
let batch: Array<{ kind: 'set'; collection: string; id: string; data: object }> = [];
async function flush() {
  if (apply && batch.length) await writeWorkspace(uid!, batch, true);
  batch = [];
}
async function copy(collection: string, id: string, data: object) {
  counts.set(collection, (counts.get(collection) || 0) + 1);
  batch.push({ kind: 'set', collection, id, data: serialize(data) });
  if (batch.length >= 300) await flush();
}

try {
  for (const name of ['users', 'workspaceSettings']) {
    const record = await source.collection(name).doc(uid).get();
    if (record.exists) await copy(name, record.id, record.data()!);
  }
  for (const name of workspaceCollections.filter((n) => n !== 'users' && n !== 'workspaceSettings')) {
    for await (const record of source.collection(name).where('ownerId', '==', uid).stream()) {
      const data = record.data();
      if (name === 'leadChunks') {
        for (const lead of data.leads ?? []) {
          await copy('leads', lead.id, { ...lead, listId: data.listId });
        }
        continue;
      }
      await copy(name, record.id, data);
      if (name === 'conversations') {
        for await (const message of record.ref.collection('messages').where('ownerId', '==', uid).stream()) {
          await copy(`conversations/${record.id}/messages`, message.id, message.data());
        }
      }
    }
  }
  await flush();
  console.table([...counts].reduce((summary, [name, count]) => {
    const label = name.startsWith('conversations/') ? 'conversation messages' : name;
    summary[label] = (summary[label] || 0) + count;
    return summary;
  }, {} as Record<string, number>));
  if (target) {
    const result = await target.query(
      'SELECT collection, count(*)::integer AS count FROM workspace_records WHERE uid=$1 GROUP BY collection', [uid],
    );
    const actual = new Map(result.rows.map((row) => [row.collection, row.count]));
    if ([...counts].some(([collection, count]) => actual.get(collection) !== count)) {
      throw new Error('Source and destination counts differ. Review duplicates or prior imports before cutover.');
    }
    console.log('Migration counts match. Firestore data was preserved.');
  } else {
    console.log('Dry run completed. Use --apply to copy records into PostgreSQL.');
  }
} finally {
  await target?.end();
}
