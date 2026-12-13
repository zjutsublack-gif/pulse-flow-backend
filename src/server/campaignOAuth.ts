import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { workspacePool } from './workspaceStore.ts';

const scope = 'https://www.googleapis.com/auth/gmail.send';
function settings() {
  const { GMAIL_OAUTH_CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET, GMAIL_OAUTH_REDIRECT_URI, GMAIL_TOKEN_ENCRYPTION_KEY } = process.env;
  if (!GMAIL_OAUTH_CLIENT_ID || !GMAIL_OAUTH_CLIENT_SECRET || !GMAIL_OAUTH_REDIRECT_URI ||
      !GMAIL_TOKEN_ENCRYPTION_KEY || !/^[a-f\d]{64}$/i.test(GMAIL_TOKEN_ENCRYPTION_KEY)) {
    throw new Error('Backend Gmail OAuth is not configured');
  }
  return {
    client_id: GMAIL_OAUTH_CLIENT_ID, client_secret: GMAIL_OAUTH_CLIENT_SECRET,
    redirect_uri: GMAIL_OAUTH_REDIRECT_URI, key: Buffer.from(GMAIL_TOKEN_ENCRYPTION_KEY, 'hex'),
  };
}

async function tokenRequest(params: Record<string, string>) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', body: new URLSearchParams(params), signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('Google authorization failed. Reconnect the Gmail sender.');
  return response.json();
}

export async function campaignPool() {
  const pool = await workspacePool();
  await (schema ??= pool.query(`
    CREATE TABLE IF NOT EXISTS gmail_campaign_oauth_state (
      state text PRIMARY KEY, uid text NOT NULL, account_id text NOT NULL, verifier text NOT NULL,
      expires_at timestamptz NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gmail_campaign_credentials (
      uid text NOT NULL, account_id text NOT NULL, email text NOT NULL, token text NOT NULL,
      PRIMARY KEY(uid, account_id)
    );
    CREATE TABLE IF NOT EXISTS gmail_campaign_runs (
      uid text NOT NULL, id text NOT NULL, next_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(uid, id)
    );
    CREATE TABLE IF NOT EXISTS gmail_campaign_jobs (
      uid text NOT NULL, campaign_id text NOT NULL, position integer NOT NULL,
      lead_id text NOT NULL, recipient text NOT NULL, subject text NOT NULL, body text NOT NULL,
      status text NOT NULL DEFAULT 'PENDING', reason text,
      PRIMARY KEY(uid, campaign_id, position), UNIQUE(uid, campaign_id, recipient)
    );
    CREATE INDEX IF NOT EXISTS gmail_campaign_pending ON gmail_campaign_jobs(uid, campaign_id, position)
      WHERE status = 'PENDING';
    CREATE INDEX IF NOT EXISTS workspace_outreach_recipient ON workspace_records
      (uid, (lower(data->>'recipientIdentifier'))) WHERE collection='outreachLogs';
  `).catch((error) => { schema = undefined; throw error; }));
  return pool;
}
let schema: Promise<unknown> | undefined;

export async function gmailAuthorizationUrl(uid: string, accountId: string) {
  const config = settings();
  const pool = await campaignPool();
  const result = await pool.query(
    "SELECT data->>'identifier' AS email FROM workspace_records WHERE uid=$1 AND collection='senderAccounts' AND id=$2 AND data->>'channel'='GMAIL'",
    [uid, accountId],
  );
  const email = result.rows[0]?.email;
  if (!email) throw new Error('Gmail sender account not found');
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  await pool.query('DELETE FROM gmail_campaign_oauth_state WHERE expires_at < now()');
  await pool.query(
    "INSERT INTO gmail_campaign_oauth_state VALUES ($1,$2,$3,$4,now()+interval '10 minutes')",
    [state, uid, accountId, verifier],
  );
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: config.client_id, redirect_uri: config.redirect_uri, response_type: 'code',
    state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    access_type: 'offline', prompt: 'consent select_account', login_hint: email,
    scope: `openid email ${scope}`,
  });
}

export async function completeGmailAuthorization(state: string, code: string) {
  const config = settings();
  const pool = await campaignPool();
  const entry = (await pool.query(
    'DELETE FROM gmail_campaign_oauth_state WHERE state=$1 AND expires_at>now() RETURNING *', [state],
  )).rows[0];
  if (!entry) throw new Error('Authorization expired');
  const token = await tokenRequest({
    client_id: config.client_id, client_secret: config.client_secret, redirect_uri: config.redirect_uri,
    code_verifier: entry.verifier, code, grant_type: 'authorization_code',
  });
  if (!token.refresh_token || !token.scope?.split(' ').includes(scope)) throw new Error('Gmail send permission is required');
  const response = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${token.access_token}` }, signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('Could not confirm the Gmail address');
  const profile = await response.json();
  const sender = (await pool.query(
    "SELECT data->>'identifier' AS email FROM workspace_records WHERE uid=$1 AND collection='senderAccounts' AND id=$2",
    [entry.uid, entry.account_id],
  )).rows[0];
  if (!profile.email_verified || !sender?.email || profile.email.toLowerCase() !== sender.email.toLowerCase()) {
    throw new Error('Choose the Google account that matches this Gmail sender');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', config.key, iv);
  cipher.setAAD(Buffer.from(JSON.stringify([entry.uid, entry.account_id])));
  const encrypted = Buffer.concat([cipher.update(token.refresh_token, 'utf8'), cipher.final()]);
  const sealed = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
  await pool.query(`
    INSERT INTO gmail_campaign_credentials VALUES ($1,$2,$3,$4)
    ON CONFLICT(uid, account_id) DO UPDATE SET email=EXCLUDED.email, token=EXCLUDED.token
  `, [entry.uid, entry.account_id, profile.email.toLowerCase(), sealed]);
}

export async function campaignAccessToken(uid: string, id: string, sealed: string): Promise<string> {
  const config = settings();
  const bytes = Buffer.from(sealed, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', config.key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(JSON.stringify([uid, id])));
  decipher.setAuthTag(bytes.subarray(12, 28));
  const refreshToken = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  const token = await tokenRequest({
    client_id: config.client_id, client_secret: config.client_secret,
    refresh_token: refreshToken, grant_type: 'refresh_token',
  });
  return token.access_token;
}
