import { randomUUID } from 'node:crypto';
import { campaignAccessToken, campaignPool, GmailGrantExpired } from './campaignOAuth.ts';
import { sendGmailMessage } from './gmailService.ts';
import { ensureInboxTables, normalizeRecipientKey, syncInboxIndex } from './workspaceStore.ts';

const validAddress = (value: unknown): value is string =>
  typeof value === 'string' && /^[^\s<>,;@]+@[^\s<>,;@]+\.[^\s<>,;@]+$/.test(value) && value.length <= 254;

export async function startGmailCampaign(uid: string, input: any) {
  if (!input || !Array.isArray(input.jobs) || !input.jobs.length || input.jobs.length > 10000 ||
      !Array.isArray(input.selectedAccountIds) || !input.selectedAccountIds.length ||
      !Number.isInteger(input.emailsPerHour) || input.emailsPerHour < 1 || input.emailsPerHour > 3600 ||
      !Number.isFinite(input.delayMinSec) || input.delayMinSec < 0 || input.delayMinSec > 3600) {
    throw new Error('Invalid campaign schedule or audience');
  }
  const pacingMode = input.pacingMode ?? 'FIXED_DELAY';
  if (!['FIXED_DELAY', 'RATE_BASED'].includes(pacingMode)) throw new Error('Invalid campaign pacing mode');
  const db = await campaignPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const accounts = await client.query(`
      SELECT a.id FROM workspace_records a JOIN gmail_campaign_credentials g
      ON g.uid=a.uid AND g.account_id=a.id AND g.email=lower(a.data->>'identifier')
      WHERE a.uid=$1 AND a.collection='senderAccounts' AND a.id=ANY($2::text[])
        AND a.data->>'channel'='GMAIL' AND a.data->>'isActive'='true'
    `, [uid, input.selectedAccountIds]);
    if (accounts.rowCount !== new Set(input.selectedAccountIds).size) {
      throw new Error('Authorize background sending for each selected Gmail account in Accounts.');
    }
    const leads = await client.query(
      "SELECT id,data FROM workspace_records WHERE uid=$1 AND collection='leads' AND id=ANY($2::text[])",
      [uid, input.jobs.map((job) => job.leadId)],
    );
    const byId = new Map(leads.rows.map(row => [row.id, row.data]));
    const recipients = new Set<string>();
    const requestedLimit = Number(input.sendLimit);
    const sendLimit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(input.jobs.length, Math.floor(requestedLimit)) : input.jobs.length;
    const jobs = [];
    for (const job of input.jobs) {
      if (jobs.length >= sendLimit) break;
      const lead = byId.get(job.leadId);
      if (!lead || lead.doNotContact || lead.previouslyContacted || !validAddress(lead.emailPrimary)) continue;
      const recipient = lead.emailPrimary.toLowerCase();
      if (recipients.has(recipient)) continue;
      if (typeof job.body !== 'string' || !job.body.trim() || typeof job.subject !== 'string') {
        throw new Error('Each email needs a message body and a valid subject');
      }
      recipients.add(recipient);
      jobs.push({ position: jobs.length, lead_id: job.leadId, recipient,
        subject: job.subject.replace(/[\r\n]+/g, ' ').slice(0, 240), body: job.body.slice(0, 16000) });
    }
    if (!jobs.length) throw new Error('No eligible Gmail recipients were found');
    const id = randomUUID();
    const stamp = { seconds: Date.now() / 1000 };
    const campaign = {
      id, ownerId: uid, name: String(input.name || 'Gmail Outreach').slice(0, 180),
      status: 'LIVE', channel: 'GMAIL', execution: 'BACKEND',
      targetListId: input.targetListId, targetTag: input.targetTag,
      selectedAccountIds: accounts.rows.map(row => row.id),
      subjectTemplate: input.subjectTemplate, bodyTemplate: input.bodyTemplate, followUpTemplate: input.followUpTemplate,
      pacingMode, emailsPerHour: input.emailsPerHour,
      delayMinSec: pacingMode === 'RATE_BASED' ? 0 : input.delayMinSec,
      delayMaxSec: pacingMode === 'RATE_BASED' ? 0 : input.delayMinSec,
      totalAudience: Number(input.audienceSize) || jobs.length, sendLimit: jobs.length,
      totalEligible: jobs.length, sentCount: 0, failedCount: 0, skippedCount: 0,
      excludedCount: (Number(input.excludedCount) || 0) + input.jobs.length - jobs.length,
      replyCount: 0, interestedCount: 0, createdAt: stamp, updatedAt: stamp,
    };
    await client.query("INSERT INTO workspace_records VALUES ($1,'campaigns',$2,$3)", [uid,id,campaign]);
    await client.query('INSERT INTO gmail_campaign_runs (uid,id) VALUES ($1,$2)', [uid,id]);
    await client.query(`
      INSERT INTO gmail_campaign_jobs (uid,campaign_id,position,lead_id,recipient,subject,body)
      SELECT $1,$2,position,lead_id,recipient,subject,body
      FROM jsonb_to_recordset($3::jsonb) AS jobs(position int,lead_id text,recipient text,subject text,body text)
    `, [uid,id,JSON.stringify(jobs)]);
    await client.query('COMMIT');
    return campaign;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function setGmailCampaignStatus(uid: string, id: string, status: string) {
  if (!['LIVE','PAUSED','STOPPED'].includes(status)) throw new Error('Invalid status');
  const db = await campaignPool();
  const result = await db.query(`
    UPDATE workspace_records SET data=data || jsonb_build_object('status',$3::text,'workerNotice','')
    WHERE uid=$1 AND id=$2 AND collection='campaigns' AND data->>'execution'='BACKEND'
      AND data->>'status' IN ('LIVE','PAUSED')
    RETURNING data
  `, [uid,id,status]);
  if (!result.rowCount) throw new Error('Campaign is unavailable or has already ended');
  return result.rows[0].data;
}

async function patchCampaign(client: any, uid: string, id: string, patch: object) {
  await client.query("UPDATE workspace_records SET data=data || $3::jsonb WHERE uid=$1 AND collection='campaigns' AND id=$2", [uid,id,patch]);
}

export async function dispatchGmailCampaigns(deliver = sendGmailMessage, accessToken = campaignAccessToken) {
  const pool = await campaignPool();
  const client = await pool.connect();
  let locked = false;
  try {
    locked = (await client.query('SELECT pg_try_advisory_lock(87415002) AS locked')).rows[0].locked;
    if (!locked) return;

    // A prior process could have reached Gmail before dying. Never automatically repeat that send.
    const interrupted = await client.query("UPDATE gmail_campaign_jobs SET status='UNCERTAIN', reason='Worker stopped during send' WHERE status='SENDING' RETURNING uid,campaign_id");
    for (const row of interrupted.rows) {
      await client.query(`
        UPDATE workspace_records SET data=data || jsonb_build_object(
          'status','PAUSED','workerNotice','A delivery could not be confirmed. Check Gmail Sent before retrying it manually.',
          'failedCount',COALESCE((data->>'failedCount')::integer,0)+1)
        WHERE uid=$1 AND id=$2 AND collection='campaigns' AND data->>'status'='LIVE'
      `, [row.uid,row.campaign_id]);
    }

    const runs = await client.query(`
      SELECT r.uid,r.id,c.data FROM gmail_campaign_runs r JOIN workspace_records c
      ON c.uid=r.uid AND c.collection='campaigns' AND c.id=r.id
      WHERE r.next_at<=now() AND c.data->>'status'='LIVE' ORDER BY r.next_at LIMIT 12
    `);
    for (const run of runs.rows) {
      const { uid, id, data: campaign } = run;
      const current = await client.query("SELECT data->>'status' AS status FROM workspace_records WHERE uid=$1 AND collection='campaigns' AND id=$2",[uid,id]);
      if (current.rows[0]?.status !== 'LIVE') continue;
      const next = (await client.query(`
        SELECT * FROM gmail_campaign_jobs WHERE uid=$1 AND campaign_id=$2 AND status='PENDING'
        ORDER BY position LIMIT 1
      `, [uid,id])).rows[0];
      if (!next) {
        await client.query("UPDATE workspace_records SET data=data || '{\"status\":\"COMPLETED\"}'::jsonb WHERE uid=$1 AND collection='campaigns' AND id=$2 AND data->>'status'='LIVE'", [uid,id]);
        continue;
      }
      const lead = (await client.query("SELECT data FROM workspace_records WHERE uid=$1 AND collection='leads' AND id=$2", [uid,next.lead_id])).rows[0]?.data;
      const excluded = await client.query(`
        SELECT 1 FROM workspace_records WHERE uid=$1 AND collection='outreachLogs'
          AND lower(data->>'recipientIdentifier')=$2
          AND data->>'status' IN ('SENT','DELIVERED','READ','REPLIED') LIMIT 1
      `, [uid,next.recipient]);
      if (!lead || lead.doNotContact || lead.previouslyContacted || lead.emailPrimary?.toLowerCase() !== next.recipient || excluded.rowCount) {
        await client.query("UPDATE gmail_campaign_jobs SET status='SKIPPED' WHERE uid=$1 AND campaign_id=$2 AND position=$3", [uid,id,next.position]);
        await patchCampaign(client,uid,id,{ skippedCount: (campaign.skippedCount || 0) + 1 });
        continue;
      }
      const senders = await client.query(`
        SELECT a.id,a.data,g.email,g.token FROM workspace_records a JOIN gmail_campaign_credentials g
        ON g.uid=a.uid AND g.account_id=a.id AND g.email=lower(a.data->>'identifier')
        WHERE a.uid=$1 AND a.collection='senderAccounts' AND a.id=ANY($2::text[])
          AND a.data->>'channel'='GMAIL' AND a.data->>'isActive'='true'
        ORDER BY a.data->>'lastSentAt' NULLS FIRST, a.id
      `, [uid,campaign.selectedAccountIds]);
      const now = Date.now();
      const today = new Date(now).toISOString().slice(0,10);
      const interval = Math.ceil(3_600_000 / campaign.emailsPerHour);
      const available = senders.rows.map(row => ({
        ...row, sent: row.data.lastSentAt?.slice(0,10) === today ? Number(row.data.sentToday) || 0 : 0,
        due: (Date.parse(row.data.lastSentAt) || 0) + Math.max(interval, Number(row.data.campaignIntervalMs) || 0),
      })).filter(row => row.sent < Number(row.data.dailyLimit));
      if (!available.length) {
        await patchCampaign(client,uid,id,{ status:'PAUSED',workerNotice:'No authorized sender has daily capacity. Check Accounts before resuming.' });
        continue;
      }
      const sender = available.find(row => row.due <= now);
      const pace = campaign.pacingMode === 'RATE_BASED'
        ? Math.ceil(interval / available.length)
        : Math.max(interval / available.length, campaign.delayMinSec * 1000);
      if (!sender) {
        await client.query('UPDATE gmail_campaign_runs SET next_at=to_timestamp($3/1000.0) WHERE uid=$1 AND id=$2',
          [uid,id,Math.min(...available.map(row=>row.due))]);
        continue;
      }
      let token: string;
      try {
        token = await accessToken(uid,sender.id,sender.token);
      } catch (error) {
        if (error instanceof GmailGrantExpired) {
          await client.query('DELETE FROM gmail_campaign_credentials WHERE uid=$1 AND account_id=$2 AND token=$3',[uid,sender.id,sender.token]);
        }
        await patchCampaign(client,uid,id,{ status:'PAUSED',workerNotice: error instanceof GmailGrantExpired
          ? `Reconnect ${sender.email} to resume.` : 'Google authorization is unavailable. Resume when Google access is restored.' });
        continue;
      }

      await client.query('BEGIN');
      const claim = await client.query(`
        SELECT 1 FROM workspace_records WHERE uid=$1 AND collection='campaigns' AND id=$2 AND data->>'status'='LIVE' FOR UPDATE
      `, [uid,id]);
      if (!claim.rowCount) {
        await client.query('ROLLBACK');
        continue;
      }
      await client.query("UPDATE gmail_campaign_jobs SET status='SENDING' WHERE uid=$1 AND campaign_id=$2 AND position=$3", [uid,id,next.position]);
      const claimedAt = Date.now();
      await client.query("UPDATE workspace_records SET data=data || $3::jsonb WHERE uid=$1 AND collection='senderAccounts' AND id=$2",
        [uid,sender.id,{lastSentAt:new Date(claimedAt).toISOString(),sentToday:sender.sent+1,campaignIntervalMs:interval}]);
      await client.query('UPDATE gmail_campaign_runs SET next_at=to_timestamp($3/1000.0) WHERE uid=$1 AND id=$2', [uid,id,claimedAt+pace]);
      await client.query('COMMIT');

      let result: Awaited<ReturnType<typeof deliver>>;
      try {
        result = await deliver({ accessToken:token, fromEmail:sender.email, toEmail:next.recipient,
          subject:next.subject || 'Following up', body:next.body });
      } catch {
        await client.query('BEGIN');
        await client.query("UPDATE gmail_campaign_jobs SET status='UNCERTAIN',reason='Gmail send could not be confirmed' WHERE uid=$1 AND campaign_id=$2 AND position=$3", [uid,id,next.position]);
        await client.query(`
          UPDATE workspace_records SET data=data || $3::jsonb ||
            CASE WHEN data->>'status'='LIVE' THEN '{"status":"PAUSED"}'::jsonb ELSE '{}'::jsonb END
          WHERE uid=$1 AND collection='campaigns' AND id=$2
        `, [uid,id,{failedCount:(campaign.failedCount||0)+1,workerNotice:'Gmail did not confirm delivery. Check Sent before retrying manually.'}]);
        await client.query('COMMIT');
        continue;
      }

      await client.query('BEGIN');
      const logId = randomUUID();
      const stamp = { seconds: Date.now()/1000 };
      const log = { id:logId,ownerId:uid,campaignId:id,leadId:next.lead_id,leadName:lead.businessName,
        pipelineId:'',senderAccountId:sender.id,senderIdentifier:sender.email,channel:'GMAIL',
        recipientIdentifier:next.recipient,subject:next.subject,messageBody:next.body,status:'SENT',
        externalMessageId:result.id,threadId:result.threadId,createdAt:stamp,updatedAt:stamp };
      await client.query("INSERT INTO workspace_records VALUES ($1,'outreachLogs',$2,$3)",[uid,logId,log]);
      await client.query("UPDATE workspace_records SET data=data || $3::jsonb WHERE uid=$1 AND collection='leads' AND id=$2",
        [uid,next.lead_id,{previouslyContacted:true,stickyGmailAccountId:sender.id,
          pipelineState:lead.pipelineState==='NEW_LEAD'?'FOLLOW_UP':lead.pipelineState,updatedAt:stamp}]);
      await recordConversation(client, uid, lead, log, stamp);
      await client.query("UPDATE gmail_campaign_jobs SET status='SENT' WHERE uid=$1 AND campaign_id=$2 AND position=$3", [uid,id,next.position]);
      await patchCampaign(client,uid,id,{sentCount:(campaign.sentCount||0)+1});
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock(87415002)');
    } finally {
      client.release();
    }
  }
}

async function recordConversation(client: any, uid: string, lead: any, log: any, stamp: { seconds: number }) {
  await ensureInboxTables(client).catch(() => undefined);
  let conversation = (await client.query(`
    SELECT id,data FROM inbox_threads
    WHERE uid=$1 AND channel='GMAIL' AND lower(recipient_identifier)=lower($2) LIMIT 1
  `, [uid,log.recipientIdentifier])).rows[0];
  if (!conversation) {
    conversation = (await client.query(`
      SELECT id,data FROM workspace_records WHERE uid=$1 AND collection='conversations'
        AND data->>'channel'='GMAIL' AND lower(data->>'recipientIdentifier')=$2 LIMIT 1
    `, [uid,log.recipientIdentifier])).rows[0];
  }
  const id = conversation?.id || randomUUID();
  const row = {
    ...conversation?.data,id,ownerId:uid,leadId:lead.id,leadName:lead.businessName,leadCategory:lead.category,
    leadRating:lead.rating,leadReviews:lead.reviewCount,leadHighlight:lead.reviewHighlight,leadCity:lead.city,
    leadState:lead.state,leadTags:lead.tags,channel:'GMAIL',senderAccountId:log.senderAccountId,
    senderIdentifier:log.senderIdentifier,recipientIdentifier:log.recipientIdentifier,threadId:log.threadId,
    lastMessagePreview:log.messageBody.slice(0,140),unreadCount:conversation?.data.unreadCount||0,
    pipelineState:lead.pipelineState==='NEW_LEAD'?'FOLLOW_UP':lead.pipelineState,
    createdAt:conversation?.data.createdAt||stamp,updatedAt:stamp,
  };
  const messageId = randomUUID();
  await client.query(`
    INSERT INTO inbox_threads (uid,id,data,channel,recipient_identifier,recipient_digits,lead_id,unread_count,updated_at)
    VALUES ($1,$2,$3,'GMAIL',$4,$5,$6,$7,now())
    ON CONFLICT (uid,id) DO UPDATE SET data=EXCLUDED.data, recipient_identifier=EXCLUDED.recipient_identifier,
      recipient_digits=EXCLUDED.recipient_digits, lead_id=EXCLUDED.lead_id, unread_count=EXCLUDED.unread_count, updated_at=now()
  `,[uid,id,row,log.recipientIdentifier,normalizeRecipientKey(log.recipientIdentifier),String(lead.id||''),Number(row.unreadCount)||0]);
  await syncInboxIndex(client, uid, row).catch(() => undefined);
  await client.query('INSERT INTO inbox_messages (uid,thread_id,id,data,created_at) VALUES ($1,$2,$3,$4,now())',[uid,id,messageId,{
    id:messageId,ownerId:uid,conversationId:id,direction:'OUTBOUND',channel:'GMAIL',
    senderIdentifier:log.senderIdentifier,subject:log.subject,body:log.messageBody,
    externalMessageId:log.externalMessageId,createdAt:stamp,updatedAt:stamp,
  }]);
}

export function startGmailWorker() {
  if (!process.env.DATABASE_URL || !process.env.GMAIL_OAUTH_CLIENT_ID) return;
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void dispatchGmailCampaigns()
      .catch(() => console.error('Gmail campaign worker could not complete a polling cycle'))
      .finally(() => { busy = false; });
  }, 1000);
  timer.unref();
}

export async function deleteScheduledCampaign(uid: string, id: string) {
  const db = await campaignPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT 1 FROM workspace_records WHERE uid=$1 AND collection='campaigns' AND id=$2 FOR UPDATE",
      [uid, id],
    );
    const active = await client.query(
      "SELECT 1 FROM gmail_campaign_jobs WHERE uid=$1 AND campaign_id=$2 AND status='SENDING' LIMIT 1",
      [uid, id],
    );
    if (active.rowCount) throw new Error('An email is being sent. Pause the campaign and try again after it finishes.');
    await client.query('DELETE FROM gmail_campaign_jobs WHERE uid=$1 AND campaign_id=$2', [uid, id]);
    await client.query('DELETE FROM gmail_campaign_runs WHERE uid=$1 AND id=$2', [uid, id]);
    await client.query("DELETE FROM workspace_records WHERE uid=$1 AND collection='campaigns' AND id=$2", [uid, id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function withLiveWhatsAppCampaign<T>(uid: string, id: string, send: () => Promise<T>): Promise<T> {
  const db = await campaignPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(`
      SELECT 1 FROM workspace_records
      WHERE uid=$1 AND collection='campaigns' AND id=$2 AND data->>'channel'='WHATSAPP'
        AND data->>'status'='LIVE' FOR UPDATE
    `, [uid,id]);
    if (!result.rowCount) throw new Error('This campaign is no longer live');
    const message = await send();
    await client.query('COMMIT');
    return message;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
