import { randomUUID } from 'node:crypto';
import { campaignAccessToken, GmailGrantExpired } from './campaignOAuth.ts';
import { sendGmailMessage } from './gmailService.ts';
import { personalizeLeadOutreach } from './aiService.ts';
import { workspacePool } from './workspaceStore.ts';
import { whatsappManager } from './whatsappService.ts';

const WORKER_LOCK = 87415004;
const NODE_TYPES = new Set([
  'trigger_leads', 'guard_exclusion', 'ai_personalizer', 'router_split',
  'whatsapp_sender', 'gmail_sender', 'wait_followup', 'crm_sync',
  'delay', 'delay_node', 'suggested_delay', 'condition',
]);
const SEND_TYPES = new Set(['whatsapp_sender', 'gmail_sender']);
const TERMINAL_STATES = new Set(['REPLIED', 'INTERESTED', 'WON']);
const SUCCESS_LOG_STATUSES = ['SENT', 'DELIVERED', 'READ', 'REPLIED'];
const validEmail = (value: unknown): value is string =>
  typeof value === 'string' && /^[^\s<>,;@]+@[^\s<>,;@]+\.[^\s<>,;@]+$/.test(value) && value.length <= 254;
const phoneDigits = (value: unknown) => typeof value === 'string' ? value.replace(/\D/g, '') : '';
const stamp = () => ({ seconds: Date.now() / 1000 });

let schema: Promise<unknown> | undefined;
async function dbPool() {
  const db = await workspacePool();
  schema ??= db.query(`
    CREATE TABLE IF NOT EXISTS workflow_runs (
      uid text NOT NULL, id text NOT NULL, pipeline_id text NOT NULL,
      status text NOT NULL DEFAULT 'RUNNING', send_limit integer NOT NULL,
      total_count integer NOT NULL DEFAULT 0, processed_count integer NOT NULL DEFAULT 0,
      sent_count integer NOT NULL DEFAULT 0, failed_count integer NOT NULL DEFAULT 0,
      skipped_count integer NOT NULL DEFAULT 0, uncertain_count integer NOT NULL DEFAULT 0,
      pipeline_snapshot jsonb NOT NULL, pause_reason text NOT NULL DEFAULT '', last_sent_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (uid,id)
    );
    CREATE INDEX IF NOT EXISTS workflow_runs_owner_time ON workflow_runs (uid,created_at DESC);
    CREATE INDEX IF NOT EXISTS workflow_runs_pipeline_time ON workflow_runs (uid,pipeline_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS workflow_jobs (
      uid text NOT NULL, run_id text NOT NULL, position integer NOT NULL, lead_id text NOT NULL,
      status text NOT NULL DEFAULT 'PENDING', node_id text NOT NULL, context jsonb NOT NULL DEFAULT '{}'::jsonb,
      next_at timestamptz NOT NULL DEFAULT now(), claimed_node_id text NOT NULL DEFAULT '',
      claimed_at timestamptz, sent_count integer NOT NULL DEFAULT 0, last_error text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (uid,run_id,position),
      FOREIGN KEY (uid,run_id) REFERENCES workflow_runs(uid,id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS workflow_jobs_due ON workflow_jobs (next_at,uid,run_id,position)
      WHERE status='PENDING';
    CREATE INDEX IF NOT EXISTS workflow_jobs_run_status ON workflow_jobs (uid,run_id,status);
    ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS last_sent_at timestamptz;
  `).catch((error) => { schema = undefined; throw error; });
  await schema;
  return db;
}

type PipelineNode = { id: string; type: string; config?: Record<string, unknown> };
type PipelineEdge = { id?: string; source: string; target: string; label?: string };
type Pipeline = Record<string, any> & { nodes: PipelineNode[]; edges: PipelineEdge[] };

export function validateWorkflowGraph(pipeline: Pipeline) {
  if (!Array.isArray(pipeline.nodes) || !Array.isArray(pipeline.edges) || pipeline.nodes.length < 1 || pipeline.nodes.length > 100 || pipeline.edges.length > 500) {
    throw new Error('Pipeline must have nodes and edges within supported graph limits');
  }
  const ids = new Set<string>();
  for (const node of pipeline.nodes) {
    if (!node || typeof node.id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(node.id) || ids.has(node.id)) {
      throw new Error('Every pipeline node must have a unique valid id');
    }
    if (!NODE_TYPES.has(node.type)) throw new Error(`Unsupported pipeline node type: ${String(node.type)}`);
    if (node.config !== undefined && (!node.config || typeof node.config !== 'object' || Array.isArray(node.config) ||
        Object.values(node.config).some((value) => !['string','number','boolean'].includes(typeof value)))) {
      throw new Error(`Invalid config on node ${node.id}`);
    }
    ids.add(node.id);
  }
  const starts = pipeline.nodes.filter((node) => node.type === 'trigger_leads');
  if (starts.length !== 1) throw new Error('Pipeline must contain exactly one lead trigger');
  const adjacency = new Map<string, PipelineEdge[]>();
  const edgeIds = new Set<string>();
  for (const edge of pipeline.edges) {
    if (!edge || (typeof edge.id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(edge.id)) ||
        typeof edge.source !== 'string' || typeof edge.target !== 'string' || !ids.has(edge.source) || !ids.has(edge.target) ||
        (edge.label !== undefined && typeof edge.label !== 'string')) {
      throw new Error('Every pipeline edge must reference existing nodes');
    }
    if (edge.id && (typeof edge.id !== 'string' || edgeIds.has(edge.id))) throw new Error('Pipeline edge ids must be unique');
    if (edge.id) edgeIds.add(edge.id);
    const outgoing = adjacency.get(edge.source) || [];
    outgoing.push(edge);
    adjacency.set(edge.source, outgoing);
  }
  const color = new Map<string, number>();
  const visit = (id: string) => {
    const state = color.get(id) || 0;
    if (state === 1) throw new Error('Pipeline graph cannot contain cycles');
    if (state === 2) return;
    color.set(id, 1);
    for (const edge of adjacency.get(id) || []) visit(edge.target);
    color.set(id, 2);
  };
  for (const id of ids) visit(id);
  const reachable = new Set<string>();
  const markReachable = (id: string) => {
    if (reachable.has(id)) return;
    reachable.add(id);
    for (const edge of adjacency.get(id) || []) markReachable(edge.target);
  };
  markReachable(starts[0].id);
  if (!pipeline.nodes.some((node) => reachable.has(node.id) && SEND_TYPES.has(node.type))) {
    throw new Error('Pipeline must have a reachable WhatsApp or Gmail sender');
  }
  return { startId: starts[0].id, adjacency };
}

function successfulRecipientSet(rows: Array<{ data: Record<string, any> }>) {
  const recipients = new Set<string>();
  for (const row of rows) {
    const value = String(row.data?.recipientIdentifier || (row as any).recipientIdentifier || '').trim().toLowerCase();
    if (value) recipients.add(value);
    const digits = phoneDigits(value);
    if (digits.length >= 7) recipients.add(digits);
  }
  return recipients;
}

export async function startWorkflowRun(uid: string, pipelineId: string, input: unknown) {
  if (!uid) throw new Error('Sign in to start a pipeline');
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const sendLimit = body.sendLimit === undefined ? 10000 : body.sendLimit;
  if (!Number.isInteger(sendLimit) || Number(sendLimit) < 1 || Number(sendLimit) > 10000) {
    throw new Error('sendLimit must be an integer from 1 to 10000');
  }
  const db = await dbPool();
  const pipelineRow = (await db.query(
    "SELECT data FROM workspace_records WHERE uid=$1 AND collection='pipelines' AND id=$2",
    [uid, pipelineId],
  )).rows[0];
  if (!pipelineRow) throw new Error('Pipeline not found');
  const pipeline = pipelineRow.data as Pipeline;
  validateWorkflowGraph(pipeline);
  let selectedAccountIds = Array.isArray(pipeline.selectedAccountIds) ? [...new Set(pipeline.selectedAccountIds.map(String))] : [];
  const selectedAccounts = selectedAccountIds.length
    ? await db.query("SELECT id,data FROM workspace_records WHERE uid=$1 AND collection='senderAccounts' AND id=ANY($2::text[]) AND data->>'isActive'='true'", [uid,selectedAccountIds])
    : await db.query("SELECT id,data FROM workspace_records WHERE uid=$1 AND collection='senderAccounts' AND data->>'isActive'='true'", [uid]);
  if (selectedAccountIds.length && selectedAccounts.rowCount !== selectedAccountIds.length) throw new Error('One or more selected sender accounts are unavailable or inactive');
  selectedAccountIds = selectedAccounts.rows.map((row: any) => String(row.id));
  if (!selectedAccountIds.length) throw new Error('Connect or activate a sender account before running this pipeline');
  pipeline.selectedAccountIds = selectedAccountIds;
  pipeline.selectedAccountChannels = [...new Set(selectedAccounts.rows.map((row: any) => String(row.data?.channel || '')))];
  const emailsPerHour = Number(pipeline.emailsPerHour ?? 20);
  if (!Number.isInteger(emailsPerHour) || emailsPerHour < 1 || emailsPerHour > 3600) throw new Error('Max messages per hour must be from 1 to 3600');
  pipeline.emailsPerHour = emailsPerHour;
  const successfulLogs = pipeline.excludeContacted
    ? await db.query("SELECT data->>'recipientIdentifier' AS \"recipientIdentifier\" FROM workspace_records WHERE uid=$1 AND collection='outreachLogs' AND data->>'status'=ANY($2::text[])", [uid, SUCCESS_LOG_STATUSES])
    : { rows: [] as Array<{ data: Record<string, any> }> };
  const contacted = successfulRecipientSet(successfulLogs.rows);
  const tag = String(pipeline.targetTag || 'ALL');
  const listId = String(pipeline.targetListId || 'ALL');
  const selectedLeads: Array<{ id: string; data: Record<string, any> }> = [];
  const queuedRecipientKeys = new Set<string>();
  let afterId = '';
  while (selectedLeads.length < Number(sendLimit)) {
    const page = await db.query(`SELECT id,data FROM workspace_records
      WHERE uid=$1 AND collection='leads' AND id>$4
        AND data->>'doNotContact' IS DISTINCT FROM 'true'
        AND ($2='ALL' OR data->>'listId'=$2)
        AND ($3='ALL' OR COALESCE(data->'tags','[]'::jsonb) ? $3)
        AND (NOT $5::boolean OR data->>'previouslyContacted' IS DISTINCT FROM 'true')
      ORDER BY id LIMIT $6`, [uid,listId,tag,afterId,Boolean(pipeline.excludeContacted),500]);
    if (!page.rows.length) break;
    for (const row of page.rows) {
      const lead = row.data as Record<string, any>;
      if (pipeline.excludeContacted) {
        const email = String(lead.emailPrimary || '').trim().toLowerCase();
        const phone = phoneDigits(lead.phoneE164);
        if ((email && contacted.has(email)) || (phone && contacted.has(phone))) continue;
      }
      const email = String(lead.emailPrimary || '').trim().toLowerCase();
      const phone = phoneDigits(lead.phoneE164);
      if ((email && queuedRecipientKeys.has(`email:${email}`)) || (phone && queuedRecipientKeys.has(`phone:${phone}`))) continue;
      if (email) queuedRecipientKeys.add(`email:${email}`);
      if (phone) queuedRecipientKeys.add(`phone:${phone}`);
      selectedLeads.push(row);
      if (selectedLeads.length >= Number(sendLimit)) break;
    }
    afterId = page.rows[page.rows.length - 1].id;
  }
  if (selectedLeads.length > 10000) throw new Error('A pipeline run cannot queue more than 10000 leads');
  if (!selectedLeads.length) throw new Error('No leads match this pipeline audience');
  const { startId } = validateWorkflowGraph(pipeline);
  const id = randomUUID();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      INSERT INTO workflow_runs (uid,id,pipeline_id,status,send_limit,total_count,pipeline_snapshot)
      VALUES ($1,$2,$3,'RUNNING',$4,$5,$6)
    `, [uid,id,pipelineId,Number(sendLimit),selectedLeads.length,pipeline]);
    await client.query(`
      INSERT INTO workflow_jobs (uid,run_id,position,lead_id,node_id)
      SELECT $1,$2,position,lead_id,$3 FROM jsonb_to_recordset($4::jsonb) AS rows(position integer,lead_id text)
    `, [uid,id,startId,JSON.stringify(selectedLeads.map((row,position) => ({position,lead_id:row.id})))]);
    await client.query(`
      UPDATE workspace_records SET data=data || jsonb_build_object('runsCount',COALESCE((data->>'runsCount')::integer,0)+1,'updatedAt',$3::jsonb)
      WHERE uid=$1 AND collection='pipelines' AND id=$2
    `, [uid,pipelineId,stamp()]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  return getWorkflowRun(uid, id);
}

export async function getWorkflowRun(uid: string, id: string) {
  const db = await dbPool();
  const result = await db.query('SELECT * FROM workflow_runs WHERE uid=$1 AND id=$2', [uid,id]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id, pipelineId: row.pipeline_id, status: row.status, sendLimit: row.send_limit,
    totalCount: row.total_count, processedCount: row.processed_count, sentCount: row.sent_count,
    failedCount: row.failed_count, skippedCount: row.skipped_count, uncertainCount: row.uncertain_count,
    pauseReason: row.pause_reason, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export async function listWorkflowRuns(uid: string, options: { pipelineId?: string; limit?: number } = {}) {
  const db = await dbPool();
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit || 30)));
  const values: unknown[] = [uid];
  let where = 'uid=$1';
  if (options.pipelineId) { values.push(options.pipelineId); where += ` AND pipeline_id=$${values.length}`; }
  values.push(limit);
  const rows = await db.query(`SELECT * FROM workflow_runs WHERE ${where} ORDER BY created_at DESC LIMIT $${values.length}`, values);
  return rows.rows.map((row) => ({
    id: row.id, pipelineId: row.pipeline_id, status: row.status, sendLimit: row.send_limit,
    totalCount: row.total_count, processedCount: row.processed_count, sentCount: row.sent_count,
    failedCount: row.failed_count, skippedCount: row.skipped_count, uncertainCount: row.uncertain_count,
    pauseReason: row.pause_reason, createdAt: row.created_at, updatedAt: row.updated_at,
  }));
}

export async function setWorkflowRunStatus(uid: string, pipelineId: string, runId: string, status: unknown) {
  if (!['RUNNING', 'PAUSED', 'STOPPED'].includes(String(status))) throw new Error('Status must be RUNNING, PAUSED, or STOPPED');
  const db = await dbPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query('SELECT * FROM workflow_runs WHERE uid=$1 AND id=$2 AND pipeline_id=$3 FOR UPDATE', [uid,runId,pipelineId]);
    const row = selected.rows[0];
    if (!row) throw new Error('Pipeline run not found');
    if (row.status === 'COMPLETED' || row.status === 'STOPPED') throw new Error('This pipeline run has already ended');
    if (status === 'RUNNING') {
      const uncertain = await client.query("SELECT 1 FROM workflow_jobs WHERE uid=$1 AND run_id=$2 AND status='UNCERTAIN' LIMIT 1", [uid,runId]);
      if (uncertain.rowCount) throw new Error('This run contains an uncertain send; it will not be replayed. A new run requires reviewing the provider first.');
    }
    await client.query('UPDATE workflow_runs SET status=$3,pause_reason=$4,updated_at=now() WHERE uid=$1 AND id=$2', [uid,runId,status,status === 'PAUSED' ? 'Paused by user' : '']);
    if (status === 'STOPPED') {
      const stopped = await client.query("UPDATE workflow_jobs SET status='SKIPPED',last_error='Stopped by user',updated_at=now() WHERE uid=$1 AND run_id=$2 AND status IN ('PENDING','PROCESSING') RETURNING 1", [uid,runId]);
      await client.query("UPDATE workflow_runs SET skipped_count=skipped_count+$3,processed_count=processed_count+$3,updated_at=now() WHERE uid=$1 AND id=$2", [uid,runId,stopped.rowCount]);
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  return getWorkflowRun(uid,runId);
}

function interpolate(template: unknown, lead: Record<string, any>) {
  let value = String(template ?? '');
  value = value.replace(/\{([^{}|]+\|[^{}]+)\}/g, (whole, choices: string) => {
    const options = choices.split('|'); return options[Math.floor(Math.random() * options.length)] || whole;
  });
  const fields: Record<string, unknown> = { ...lead, firstName: String(lead.businessName || '').split(/\s+/)[0] || '' };
  return value.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_match, key: string) => {
    const result = key.split('.').reduce<any>((object, part) => object?.[part], fields);
    return result === undefined || result === null ? '' : Array.isArray(result) ? result.join(', ') : String(result);
  }).slice(0, 16000);
}

function outgoingEdges(pipeline: Pipeline, nodeId: string) { return pipeline.edges.filter((edge) => edge.source === nodeId); }
function chooseEdge(pipeline: Pipeline, node: PipelineNode, context: Record<string, any>, lead: Record<string, any>) {
  const edges = outgoingEdges(pipeline,node.id);
  if (!edges.length) return null;
  if (node.type === 'condition') {
    const field = String(node.config?.field || '');
    const actual = field.split('.').reduce<any>((value, key) => value?.[key], lead);
    const expected = String(node.config?.value ?? '').trim().toLowerCase();
    const value = String(actual ?? '').trim().toLowerCase();
    const operator = String(node.config?.operator || 'equals');
    let matches = false;
    if (operator === 'empty') matches = actual === undefined || actual === null || value === '';
    else if (operator === 'not_empty') matches = actual !== undefined && actual !== null && value !== '';
    else if (operator === 'contains') matches = value.includes(expected);
    else if (operator === 'gte') matches = Number(actual) >= Number(node.config?.value);
    else if (operator === 'lte') matches = Number(actual) <= Number(node.config?.value);
    else if (operator === 'not_equals') matches = value !== expected;
    else matches = value === expected;
    const positive = edges.find((edge) => ['true','yes','match','matched'].includes(String(edge.label || '').trim().toLowerCase()));
    const negative = edges.find((edge) => ['false','no','else','otherwise'].includes(String(edge.label || '').trim().toLowerCase()));
    return (matches ? positive : negative) || edges.find((edge) => !String(edge.label || '').trim()) || null;
  }
  if (node.type === 'router_split' || node.type === 'guard_exclusion') {
    const channel = context.channel;
    const canPhone = Boolean(phoneDigits(lead.phoneE164));
    const canEmail = validEmail(lead.emailPrimary);
    const configured = pipeline.nodes;
    const selectedChannels = new Set((pipeline.selectedAccountChannels || []).map(String));
    const hasWaSender = configured.some((n) => n.type === 'whatsapp_sender') && selectedChannels.has('WHATSAPP');
    const hasGmailSender = configured.some((n) => n.type === 'gmail_sender') && selectedChannels.has('GMAIL');
    let preferred = channel;
    if (node.type === 'router_split' && (!preferred || (preferred === 'WHATSAPP' && (!canPhone || !hasWaSender)) || (preferred === 'GMAIL' && (!canEmail || !hasGmailSender)))) {
      preferred = canPhone && hasWaSender ? 'WHATSAPP' : canEmail && hasGmailSender ? 'GMAIL' : '';
    }
    const labelValue = node.type === 'guard_exclusion' ? true : Boolean(preferred);
    const matched = edges.find((edge) => {
      const label = String(edge.label || '').trim().toLowerCase();
      if (!label) return false;
      if (label.includes('has phone') || label.includes('phone') || label.includes('whatsapp')) return preferred === 'WHATSAPP' && canPhone;
      if (label.includes('has email') || label.includes('email') || label.includes('gmail')) return preferred === 'GMAIL' && canEmail;
      if (['true','yes','eligible','clean'].includes(label)) return labelValue;
      if (['false','no','excluded','contacted'].includes(label)) return !labelValue;
      return false;
    });
    if (matched) { if (node.type === 'router_split') context.channel = preferred; return matched; }
    const defaultEdge = edges.find((edge) => !String(edge.label || '').trim());
    if (node.type === 'router_split' && preferred) context.channel = preferred;
    return defaultEdge || (edges.length === 1 ? edges[0] : null);
  }
  return edges.find((edge) => !String(edge.label || '').trim()) || (edges.length === 1 ? edges[0] : null);
}

async function finishJob(db: any, uid: string, runId: string, position: number, status: 'SENT'|'FAILED'|'SKIPPED', reason = '') {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const changed = await client.query(`UPDATE workflow_jobs SET status=$4,last_error=$5,claimed_node_id='',claimed_at=NULL,updated_at=now()
      WHERE uid=$1 AND run_id=$2 AND position=$3 AND status IN ('PENDING','PROCESSING') RETURNING sent_count`, [uid,runId,position,status,reason]);
    if (!changed.rowCount) { await client.query('ROLLBACK'); return; }
    const counts = status === 'SENT' ? { processed_count: 1 } : status === 'FAILED' ? { processed_count: 1, failed_count: 1 } : { processed_count: 1, skipped_count: 1 };
    await client.query(`UPDATE workflow_runs SET processed_count=processed_count+$3,failed_count=failed_count+$4,skipped_count=skipped_count+$5,updated_at=now()
      WHERE uid=$1 AND id=$2`, [uid,runId,counts.processed_count,counts.failed_count || 0,counts.skipped_count || 0]);
    await updateRunCompletion(client,uid,runId);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
async function updateRunCompletion(client: any, uid: string, runId: string) {
  await client.query(`UPDATE workflow_runs r SET status='COMPLETED',updated_at=now()
    WHERE r.uid=$1 AND r.id=$2 AND r.status='RUNNING' AND NOT EXISTS (
      SELECT 1 FROM workflow_jobs j WHERE j.uid=r.uid AND j.run_id=r.id AND j.status IN ('PENDING','PROCESSING','SENDING'))`, [uid,runId]);
}
async function pauseRun(db: any, uid: string, runId: string, reason: string) {
  await db.query("UPDATE workflow_runs SET status='PAUSED',pause_reason=$3,updated_at=now() WHERE uid=$1 AND id=$2 AND status='RUNNING'", [uid,runId,reason.slice(0,500)]);
}

async function getLiveLead(db: any, uid: string, leadId: string) {
  const result = await db.query("SELECT data FROM workspace_records WHERE uid=$1 AND collection='leads' AND id=$2", [uid,leadId]);
  return result.rows[0]?.data as Record<string, any> | undefined;
}
async function nextNode(db: any, uid: string, runId: string, position: number, nextId: string | null, context: Record<string, any>, delayMs = 0) {
  if (!nextId) return finishJob(db,uid,runId,position,context.sentCount > 0 ? 'SENT' : 'SKIPPED',context.sentCount > 0 ? '' : 'Graph ended without a send');
  const updated = await db.query(`UPDATE workflow_jobs SET node_id=$4,context=$5,next_at=now()+($6::double precision * interval '1 millisecond'),status='PENDING',claimed_node_id='',claimed_at=NULL,updated_at=now()
    WHERE uid=$1 AND run_id=$2 AND position=$3 AND status IN ('PROCESSING','PENDING')`, [uid,runId,position,nextId,context,Math.max(0,delayMs)]);
  if (!updated.rowCount) return;
}

async function waitForRunPace(db: any, uid: string, runId: string, position: number, nodeId: string, context: Record<string, any>, pipeline: Pipeline) {
  const perHour = Math.max(1, Math.min(3600, Math.floor(Number(pipeline.emailsPerHour) || 20)));
  const last = (await db.query('SELECT last_sent_at FROM workflow_runs WHERE uid=$1 AND id=$2', [uid,runId])).rows[0]?.last_sent_at;
  if (!last) return false;
  const waitMs = new Date(last).getTime() + Math.ceil(3_600_000 / perHour) - Date.now();
  if (waitMs <= 0) return false;
  await nextNode(db,uid,runId,position,nodeId,context,waitMs);
  return true;
}

async function accountForSend(db: any, uid: string, pipeline: Pipeline, nodeType: string, lead: Record<string, any>) {
  const ids = Array.isArray(pipeline.selectedAccountIds) ? [...new Set(pipeline.selectedAccountIds.map(String))] : [];
  if (!ids.length) return { problem: 'Choose at least one sender account in this pipeline before running it.' };
  const channel = nodeType === 'gmail_sender' ? 'GMAIL' : 'WHATSAPP';
  const result = await db.query("SELECT id,data FROM workspace_records WHERE uid=$1 AND collection='senderAccounts' AND id=ANY($2::text[]) AND data->>'channel'=$3 AND data->>'isActive'='true'", [uid,ids,channel]);
  const sessionById = new Map(whatsappManager.listSessions(uid).map((session: any) => [session.sessionId,session]));
  const currentDate = new Date().toISOString().slice(0,10);
  const accountRows = result.rows.map((row: any) => {
    const data = row.data as Record<string, any>;
    const sent = String(data.lastSentAt || '').slice(0,10) === currentDate ? Number(data.sentToday) || 0 : 0;
    const connected = channel === 'GMAIL' ? true : sessionById.get(String(data.sessionId || ''))?.status === 'CONNECTED';
    return { id: row.id as string, data, sent, limit: Number(data.dailyLimit) || 0, connected };
  });
  if (!accountRows.length) return { problem: `No active selected ${channel} sender accounts are available.` };
  const candidates = accountRows.filter((row: any) => row.connected && row.sent < row.limit);
  if (candidates.length) {
    const sticky = channel === 'GMAIL' ? lead.stickyGmailAccountId : lead.stickyWhatsappAccountId;
    const chosen = candidates.find((row: any) => row.id === sticky) || candidates.sort((a: any,b: any) => a.sent-b.sent)[0];
    if (channel === 'GMAIL') {
      const credential = (await db.query(`SELECT g.token,g.email FROM gmail_campaign_credentials g
        JOIN workspace_records a ON a.uid=g.uid AND a.collection='senderAccounts' AND a.id=g.account_id
          AND lower(a.data->>'identifier')=g.email
        WHERE g.uid=$1 AND g.account_id=$2`, [uid,chosen.id])).rows[0];
      if (!credential) return { problem: `Reconnect Gmail account ${chosen.data.identifier || chosen.id} to enable background sending.` };
      try {
        const accessToken = await campaignAccessToken(uid,chosen.id,credential.token);
        return { account: chosen, channel, accessToken, fromEmail: credential.email };
      } catch (error) {
        if (error instanceof GmailGrantExpired) await db.query('DELETE FROM gmail_campaign_credentials WHERE uid=$1 AND account_id=$2 AND token=$3',[uid,chosen.id,credential.token]);
        return { problem: error instanceof Error ? error.message : 'Gmail authorization is unavailable.' };
      }
    }
    return { account: chosen, channel, sessionId: String(chosen.data.sessionId || '') };
  }
  const hasCapacity = accountRows.some((row: any) => row.sent < row.limit);
  if (channel === 'WHATSAPP' && hasCapacity) return { retryInMs: 15_000, problem: '' };
  if (hasCapacity) return { retryInMs: 15_000, problem: '' };
  const midnight = new Date(); midnight.setUTCHours(24,0,0,0);
  return { retryInMs: midnight.getTime() - Date.now(), problem: '' };
}

async function reserveSender(db: any, uid: string, runId: string, position: number, nodeId: string, account: any) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const job = await client.query("SELECT status FROM workflow_jobs WHERE uid=$1 AND run_id=$2 AND position=$3 FOR UPDATE", [uid,runId,position]);
    const run = await client.query("SELECT status FROM workflow_runs WHERE uid=$1 AND id=$2 FOR UPDATE", [uid,runId]);
    if (!['PENDING','PROCESSING'].includes(job.rows[0]?.status) || run.rows[0]?.status !== 'RUNNING') { await client.query('ROLLBACK'); return false; }
    const accountRow = await client.query("SELECT data FROM workspace_records WHERE uid=$1 AND collection='senderAccounts' AND id=$2 FOR UPDATE", [uid,account.id]);
    const data = accountRow.rows[0]?.data as Record<string, any> | undefined;
    if (!data || data.isActive !== true) { await client.query('ROLLBACK'); return false; }
    const today = new Date().toISOString().slice(0,10);
    const sent = String(data.lastSentAt || '').slice(0,10) === today ? Number(data.sentToday) || 0 : 0;
    const limit = Number(data.dailyLimit) || 0;
    if (sent >= limit) { await client.query('ROLLBACK'); return false; }
    await client.query("UPDATE workflow_jobs SET status='SENDING',claimed_node_id=$4,claimed_at=now(),updated_at=now() WHERE uid=$1 AND run_id=$2 AND position=$3", [uid,runId,position,nodeId]);
    await client.query('UPDATE workspace_records SET data=data || $3::jsonb WHERE uid=$1 AND collection=\'senderAccounts\' AND id=$2', [uid,account.id,{lastSentAt:new Date().toISOString(),sentToday:sent+1}]);
    await client.query('UPDATE workflow_runs SET updated_at=now() WHERE uid=$1 AND id=$2', [uid,runId]);
    await client.query('COMMIT');
    return true;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

async function recordSuccess(db: any, uid: string, runId: string, position: number, pipelineId: string, leadId: string, lead: Record<string, any>, node: PipelineNode, account: any, result: any, context: Record<string, any>, nextId: string | null, pipeline: Pipeline) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const logId = randomUUID(); const now = stamp();
    const channel = node.type === 'gmail_sender' ? 'GMAIL' : 'WHATSAPP';
    const recipient = channel === 'GMAIL' ? String(lead.emailPrimary).trim() : `+${phoneDigits(lead.phoneE164)}`;
    const log = {
      id:logId, ownerId:uid, pipelineId, leadId, leadName:lead.businessName || '',
      senderAccountId:account.id, senderIdentifier:account.data.identifier || account.fromEmail || '',
      channel, recipientIdentifier:recipient, subject:channel === 'GMAIL' ? context.subject || 'Following up' : '',
      messageBody:context.body, status:'SENT', externalMessageId:channel === 'GMAIL' ? result.id : result.messageId,
      threadId:channel === 'GMAIL' ? result.threadId : '', createdAt:now,updatedAt:now,
    };
    await client.query("INSERT INTO workspace_records (uid,collection,id,data) VALUES ($1,'outreachLogs',$2,$3)", [uid,logId,log]);
    await client.query("UPDATE workspace_records SET data=data || $3::jsonb WHERE uid=$1 AND collection='leads' AND id=$2", [uid,leadId,{
      previouslyContacted:true,
      ...(channel === 'GMAIL' ? {stickyGmailAccountId:account.id} : {stickyWhatsappAccountId:account.id}),
      pipelineState:lead.pipelineState === 'NEW_LEAD' ? 'FOLLOW_UP' : lead.pipelineState,updatedAt:now,
    }]);
  const nextContext = {...context,sentCount:(Number(context.sentCount)||0)+1,lastSendAt:now};
    await client.query(`UPDATE workflow_jobs SET sent_count=sent_count+1,status='PROCESSING',node_id=$4,context=$5,claimed_node_id='',claimed_at=NULL,updated_at=now()
      WHERE uid=$1 AND run_id=$2 AND position=$3 AND status='SENDING'`, [uid,runId,position,nextId || '',nextContext]);
    await client.query('UPDATE workflow_runs SET sent_count=sent_count+1,last_sent_at=now(),updated_at=now() WHERE uid=$1 AND id=$2', [uid,runId]);
    await client.query('COMMIT');
    const currentStatus = (await db.query('SELECT status FROM workflow_runs WHERE uid=$1 AND id=$2', [uid,runId])).rows[0]?.status;
    if (currentStatus === 'STOPPED') return finishJob(db,uid,runId,position,'SENT');
    if (nextId) {
      const delayMin = Math.max(0,Number(pipeline.delayMinSec)||0);
      const delayMax = Math.max(delayMin,Number(pipeline.delayMaxSec)||delayMin);
      await nextNode(db,uid,runId,position,nextId,nextContext,(delayMin+Math.random()*(delayMax-delayMin))*1000);
    } else await finishJob(db,uid,runId,position,'SENT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

async function markUncertain(db: any, uid: string, runId: string, position: number, message: string) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const changed = await client.query(`UPDATE workflow_jobs SET status='UNCERTAIN',last_error=$4,updated_at=now()
      WHERE uid=$1 AND run_id=$2 AND position=$3 AND status='SENDING' RETURNING 1`, [uid,runId,position,message.slice(0,500)]);
    if (changed.rowCount) await client.query(`UPDATE workflow_runs SET status=CASE WHEN status='STOPPED' THEN 'STOPPED' ELSE 'PAUSED' END,
      uncertain_count=uncertain_count+1,failed_count=failed_count+1,pause_reason=$3,updated_at=now() WHERE uid=$1 AND id=$2`, [uid,runId,`Provider delivery could not be confirmed. ${message}`.slice(0,500)]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

async function dispatchWaitFollowup(db: any, row: any, pipeline: Pipeline, lead: Record<string, any>, node: PipelineNode, context: Record<string, any>) {
  const { uid, run_id:runId, position, lead_id:leadId } = row;
  const channel = context.channel === 'GMAIL' ? 'GMAIL' : context.channel === 'WHATSAPP' ? 'WHATSAPP' : '';
  const nextEdge = chooseEdge(pipeline,node,context,lead);
  if (lead.doNotContact === true) return finishJob(db,uid,runId,position,context.sentCount > 0 ? 'SENT' : 'SKIPPED','Follow-up stopped because lead is marked do-not-contact');
  if (!channel || !context.sentCount || context.followupSent) return nextNode(db,uid,runId,position,nextEdge?.target || null,context);
  if (channel === 'GMAIL' && !validEmail(lead.emailPrimary)) return finishJob(db,uid,runId,position,'SENT','Follow-up skipped: no valid email address');
  if (channel === 'WHATSAPP' && phoneDigits(lead.phoneE164).length < 7) return finishJob(db,uid,runId,position,'SENT','Follow-up skipped: no valid phone number');
  const followupBody = String(context.followUp || interpolate(node.config?.followUpTemplate,lead) ||
    `Hi ${String(lead.businessName || '').trim()}, just following up in case my earlier note got buried. Happy to share more if useful.`).trim().slice(0,16000);
  if (!followupBody) return nextNode(db,uid,runId,position,nextEdge?.target || null,context);
  if (await waitForRunPace(db,uid,runId,position,node.id,context,pipeline)) return;
  const sendNodeType = channel === 'GMAIL' ? 'gmail_sender' : 'whatsapp_sender';
  const prepared = await accountForSend(db,uid,pipeline,sendNodeType,lead);
  if (prepared.problem) {
    if (prepared.retryInMs) return nextNode(db,uid,runId,position,node.id,context,prepared.retryInMs);
    await pauseRun(db,uid,runId,prepared.problem);
    return db.query("UPDATE workflow_jobs SET status='PENDING',claimed_node_id='',claimed_at=NULL,next_at=now()+interval '30 seconds',updated_at=now() WHERE uid=$1 AND run_id=$2 AND position=$3 AND status='PROCESSING'", [uid,runId,position]);
  }
  if (!prepared.account) return nextNode(db,uid,runId,position,node.id,context,15_000);
  const reserved = await reserveSender(db,uid,runId,position,node.id,prepared.account);
  if (!reserved) return nextNode(db,uid,runId,position,node.id,context,15_000);
  const followupContext = {...context,body:followupBody,subject:context.subject ? `Re: ${context.subject}` : 'Following up',followupSent:true};
  try {
    const result = channel === 'GMAIL'
      ? await sendGmailMessage({accessToken:prepared.accessToken!,fromEmail:prepared.fromEmail!,toEmail:String(lead.emailPrimary).trim(),subject:followupContext.subject,body:followupBody})
      : await whatsappManager.sendMessage({sessionId:prepared.sessionId!,toPhoneE164:String(lead.phoneE164),text:followupBody});
    return recordSuccess(db,uid,runId,position,String(row.pipeline_id),leadId,lead,{...node,type:sendNodeType},prepared.account,result,followupContext,nextEdge?.target || null,pipeline);
  } catch (error) {
    return markUncertain(db,uid,runId,position,error instanceof Error ? error.message : 'Follow-up provider send error');
  }
}

async function executeOne(db: any, row: any) {
  const { uid, run_id:runId, position, lead_id:leadId, node_id:nodeId } = row;
  const pipeline = row.pipeline_snapshot as Pipeline;
  const context = row.context as Record<string, any> || {};
  const node = pipeline.nodes.find((entry) => entry.id === nodeId);
  if (!node) return finishJob(db,uid,runId,position,'FAILED',`Missing node ${nodeId}`);
  const lead = await getLiveLead(db,uid,leadId);
  if (!lead) return finishJob(db,uid,runId,position,'SKIPPED','Lead no longer exists');
  if (context.sentCount > 0 && TERMINAL_STATES.has(String(lead.pipelineState || '').toUpperCase()) && (node.type === 'wait_followup' || SEND_TYPES.has(node.type))) {
    return finishJob(db,uid,runId,position,'SENT',`Follow-up stopped because lead state is ${lead.pipelineState}`);
  }
  if (node.type === 'trigger_leads') {
    const edge = chooseEdge(pipeline,node,context,lead);
    return nextNode(db,uid,runId,position,edge?.target || null,context);
  }
  if (node.type === 'guard_exclusion') {
    const exclude = node.config?.excludeContacted === true || (node.config?.excludeContacted === undefined && pipeline.excludeContacted === true);
    if (lead.doNotContact || (exclude && lead.previouslyContacted)) return finishJob(db,uid,runId,position,'SKIPPED','Excluded by pipeline guard');
    const edge = chooseEdge(pipeline,node,context,lead);
    return nextNode(db,uid,runId,position,edge?.target || null,context);
  }
  if (node.type === 'ai_personalizer') {
    let personalized: any;
    if (pipeline.mode === 'AI_AUTONOMOUS') {
      personalized = await personalizeLeadOutreach({lead:lead as any,missionPrompt:String(pipeline.aiMissionPrompt || 'Introduce our service to this local business.'),preferredChannel:'AUTO'});
    } else {
      const selectedChannels = new Set((pipeline.selectedAccountChannels || []).map(String));
      personalized = {
        recommendedChannel: phoneDigits(lead.phoneE164) && selectedChannels.has('WHATSAPP') ? 'WHATSAPP' : 'GMAIL',
        subject: interpolate(node.config?.templateSubject,lead), body: interpolate(node.config?.templateBody,lead),
        followUp: interpolate(node.config?.followUpTemplate,lead),
      };
    }
    context.channel = personalized.recommendedChannel;
    context.subject = String(personalized.subject || 'Following up').replace(/[\r\n]+/g,' ').slice(0,240);
    context.body = String(personalized.body || '').slice(0,16000);
    context.followUp = String(personalized.followUp || '').slice(0,16000);
    if (!context.body.trim()) return finishJob(db,uid,runId,position,'SKIPPED','Personalizer returned an empty message');
    const edge = chooseEdge(pipeline,node,context,lead);
    return nextNode(db,uid,runId,position,edge?.target || null,context);
  }
  if (node.type === 'router_split') {
    const edge = chooseEdge(pipeline,node,context,lead);
    return nextNode(db,uid,runId,position,edge?.target || null,context);
  }
  if (node.type === 'condition') {
    const edge = chooseEdge(pipeline,node,context,lead);
    return nextNode(db,uid,runId,position,edge?.target || null,context);
  }
  if (SEND_TYPES.has(node.type)) {
    const channel = node.type === 'gmail_sender' ? 'GMAIL' : 'WHATSAPP';
    if (channel === 'GMAIL' && !validEmail(lead.emailPrimary)) return finishJob(db,uid,runId,position,'SKIPPED','Lead has no valid email address');
    if (channel === 'WHATSAPP' && phoneDigits(lead.phoneE164).length < 7) return finishJob(db,uid,runId,position,'SKIPPED','Lead has no valid phone number');
    if (typeof context.body !== 'string' || !context.body.trim()) return finishJob(db,uid,runId,position,'SKIPPED','No message body was prepared for this sender');
    if (lead.doNotContact === true) return finishJob(db,uid,runId,position,context.sentCount > 0 ? 'SENT' : 'SKIPPED','Lead is marked do-not-contact');
    if (pipeline.excludeContacted && Number(context.sentCount || 0) === 0) {
      const email = String(lead.emailPrimary || '').trim().toLowerCase();
      const phone = phoneDigits(lead.phoneE164);
      const newlyContacted = lead.previouslyContacted === true || (await db.query(`
        SELECT 1 FROM workspace_records WHERE uid=$1 AND collection='outreachLogs'
          AND data->>'status'=ANY($2::text[]) AND (
            ($3<>'' AND lower(data->>'recipientIdentifier')=$3) OR
            ($4<>'' AND regexp_replace(COALESCE(data->>'recipientIdentifier',''),'\\D','','g')=$4)
          ) LIMIT 1
      `, [uid,SUCCESS_LOG_STATUSES,email,phone])).rowCount > 0;
      if (newlyContacted) return finishJob(db,uid,runId,position,'SKIPPED','Recipient was contacted after this run was queued');
    }
    const selectedChannel = context.channel;
    if (selectedChannel && selectedChannel !== channel) {
      const edge = chooseEdge(pipeline,node,context,lead);
      return nextNode(db,uid,runId,position,edge?.target || null,context);
    }
    if (await waitForRunPace(db,uid,runId,position,node.id,context,pipeline)) return;
    const prepared = await accountForSend(db,uid,pipeline,node.type,lead);
    if (prepared.problem) {
      if (prepared.retryInMs) return nextNode(db,uid,runId,position,node.id,context,prepared.retryInMs);
      await pauseRun(db,uid,runId,prepared.problem);
      return db.query("UPDATE workflow_jobs SET status='PENDING',claimed_node_id='',claimed_at=NULL,next_at=now()+interval '30 seconds',updated_at=now() WHERE uid=$1 AND run_id=$2 AND position=$3 AND status='PROCESSING'", [uid,runId,position]);
    }
    if (!prepared.account) return nextNode(db,uid,runId,position,node.id,context,15_000);
    const reserved = await reserveSender(db,uid,runId,position,node.id,prepared.account);
    if (!reserved) return nextNode(db,uid,runId,position,node.id,context,15_000);
    try {
      context.channel = channel;
      const result = channel === 'GMAIL'
        ? await sendGmailMessage({accessToken:prepared.accessToken!,fromEmail:prepared.fromEmail!,toEmail:String(lead.emailPrimary).trim(),subject:context.subject || 'Following up',body:context.body || ''})
        : await whatsappManager.sendMessage({sessionId:prepared.sessionId!,toPhoneE164:String(lead.phoneE164),text:String(context.body || '')});
      const edge = chooseEdge(pipeline,node,context,lead);
      return recordSuccess(db,uid,runId,position,String(row.pipeline_id),leadId,lead,node,prepared.account,result,context,edge?.target || null,pipeline);
    } catch (error) {
      return markUncertain(db,uid,runId,position,error instanceof Error ? error.message : 'Provider send error');
    }
  }
  if (node.type === 'wait_followup') {
    if (TERMINAL_STATES.has(String(lead.pipelineState || '').toUpperCase())) return finishJob(db,uid,runId,position,context.sentCount > 0 ? 'SENT' : 'SKIPPED',`Follow-up stopped because lead state is ${lead.pipelineState}`);
    const waitedNodes = Array.isArray(context.waitedNodes) ? context.waitedNodes as string[] : [];
    if (!waitedNodes.includes(node.id)) {
      const nextContext = {...context,waitedNodes:[...waitedNodes,node.id]};
      const waitDays = Math.max(0,Math.min(365,Number(node.config?.waitDays ?? 3) || 0));
      return nextNode(db,uid,runId,position,node.id,nextContext,waitDays * 86_400_000);
    }
    return dispatchWaitFollowup(db,row,pipeline,lead,node,context);
  }
  if (node.type === 'delay' || node.type === 'delay_node' || node.type === 'suggested_delay') {
    const configuredMinutes = Number(node.config?.delayMinutes);
    const min = Math.max(0,Number(node.config?.delayMinSec ?? node.config?.delaySec ?? (Number.isFinite(configuredMinutes) ? configuredMinutes * 60 : 0)) || 0);
    const max = Math.max(min,Number(node.config?.delayMaxSec) || min);
    const edge = chooseEdge(pipeline,node,context,lead);
    return nextNode(db,uid,runId,position,edge?.target || null,context,(min+Math.random()*(max-min))*1000);
  }
  if (node.type === 'crm_sync') {
    const nextState = String(node.config?.nextState || 'FOLLOW_UP');
    if (/^[A-Z_]{2,32}$/.test(nextState) && !TERMINAL_STATES.has(String(lead.pipelineState || '').toUpperCase())) {
      await db.query("UPDATE workspace_records SET data=data || $3::jsonb WHERE uid=$1 AND collection='leads' AND id=$2", [uid,leadId,{pipelineState:nextState,updatedAt:stamp()}]);
    }
    const edge = chooseEdge(pipeline,node,context,lead);
    return nextNode(db,uid,runId,position,edge?.target || null,context);
  }
  return finishJob(db,uid,runId,position,'FAILED',`Unsupported node ${node.type}`);
}

export async function dispatchWorkflowRuns() {
  const db = await dbPool();
  const lockClient = await db.connect();
  let locked = false;
  try {
    locked = Boolean((await lockClient.query('SELECT pg_try_advisory_lock($1) AS locked',[WORKER_LOCK])).rows[0]?.locked);
    if (!locked) return;
    // A process that stopped after a send claim cannot know whether delivery occurred.
    const interrupted = await lockClient.query("UPDATE workflow_jobs SET status='UNCERTAIN',last_error='Worker restarted after provider send claim',updated_at=now() WHERE status='SENDING' RETURNING uid,run_id");
    for (const item of interrupted.rows) {
      await lockClient.query("UPDATE workflow_runs SET status='PAUSED',uncertain_count=uncertain_count+1,failed_count=failed_count+1,pause_reason='A provider send was interrupted and will not be replayed automatically.',updated_at=now() WHERE uid=$1 AND id=$2 AND status='RUNNING'", [item.uid,item.run_id]);
    }
    // Non-send node execution is idempotent; reclaim it after a worker restart.
    await lockClient.query("UPDATE workflow_jobs SET status='PENDING',claimed_node_id='',claimed_at=NULL,updated_at=now() WHERE status='PROCESSING'");
    const due = await lockClient.query(`SELECT j.*,r.pipeline_id,r.pipeline_snapshot FROM workflow_jobs j JOIN workflow_runs r ON r.uid=j.uid AND r.id=j.run_id
      WHERE j.status='PENDING' AND j.next_at<=now() AND r.status='RUNNING' ORDER BY j.next_at,j.created_at LIMIT 20`);
    for (const row of due.rows) {
      const claim = await lockClient.query("UPDATE workflow_jobs SET status='PROCESSING',updated_at=now() WHERE uid=$1 AND run_id=$2 AND position=$3 AND status='PENDING' RETURNING 1", [row.uid,row.run_id,row.position]);
      if (!claim.rowCount) continue;
      try { await executeOne(db,row); }
      catch (error) { await finishJob(db,row.uid,row.run_id,row.position,'FAILED',error instanceof Error ? error.message : 'Workflow node failed'); }
    }
  } finally {
    if (locked) await lockClient.query('SELECT pg_advisory_unlock($1)',[WORKER_LOCK]).catch(() => undefined);
    lockClient.release();
  }
}

let workerTimer: ReturnType<typeof setInterval> | undefined;
export function startWorkflowWorker() {
  if (!process.env.DATABASE_URL || workerTimer) return;
  const tick = () => { void dispatchWorkflowRuns().catch((error) => console.error('[workflow] worker tick failed:', error instanceof Error ? error.message : error)); };
  tick();
  workerTimer = setInterval(tick, 1000);
  workerTimer.unref();
}
