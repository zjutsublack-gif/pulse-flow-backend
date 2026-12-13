function encodeBase64Url(input: string): string {
  return Buffer.from(input, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function decodeBase64Url(data?: string): string {
  if (!data) return '';
  const base64 = data.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(base64, 'base64').toString('utf-8');
}

function extractPlainTextFromPayload(payload: any): string {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      const found = extractPlainTextFromPayload(part);
      if (found) return found;
    }
  }
  if (payload.body?.data) {
    return decodeBase64Url(payload.body.data).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return '';
}

export async function getGmailProfile(accessToken: string): Promise<{
  emailAddress: string;
  messagesTotal: number;
  threadsTotal: number;
}> {
  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gmail profile fetch failed (${res.status}): ${errText}`);
  }
  return res.json();
}

export async function sendGmailMessage(params: {
  accessToken: string;
  fromEmail: string;
  toEmail: string;
  subject: string;
  body: string;
  threadId?: string;
  inReplyTo?: string;
}): Promise<{ id: string; threadId: string }> {
  if ([params.fromEmail, params.toEmail, params.subject, params.inReplyTo || ''].some((value) => /[\r\n]/.test(value))) {
    throw new Error('Email headers cannot contain line breaks');
  }
  const headers = [
    `From: ${params.fromEmail}`,
    `To: ${params.toEmail}`,
    `Subject: ${params.subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
  ];
  if (params.inReplyTo) {
    headers.push(`In-Reply-To: ${params.inReplyTo}`);
    headers.push(`References: ${params.inReplyTo}`);
  }

  const rawMessage = `${headers.join('\r\n')}\r\n\r\n${params.body}`;
  const raw = encodeBase64Url(rawMessage);

  const payload: Record<string, string> = { raw };
  if (params.threadId) {
    payload.threadId = params.threadId;
  }

  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gmail send failed (${res.status}): ${errText}`);
  }

  return res.json();
}

export interface GmailSyncedMessage {
  id: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  messageIdHeader: string;
  snippet: string;
  body: string;
  isUnread: boolean;
}

export async function listGmailMessages(accessToken: string, maxResults = 20): Promise<GmailSyncedMessage[]> {
  const listRes = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${maxResults}&q=${encodeURIComponent('-in:spam -in:trash')}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );
  if (!listRes.ok) {
    const errText = await listRes.text();
    throw new Error(`Gmail list failed (${listRes.status}): ${errText}`);
  }

  const listData = (await listRes.json()) as { messages?: Array<{ id: string; threadId: string }> };
  const refs = listData.messages ?? [];
  if (refs.length === 0) return [];

  const details = await Promise.all(
    refs.slice(0, 15).map(async (ref) => {
      const msgRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${ref.id}?format=full`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );
      if (!msgRes.ok) return null;
      const msg = (await msgRes.json()) as any;
      const headersList: Array<{ name: string; value: string }> = msg.payload?.headers || [];
      const getHeader = (name: string) =>
        headersList.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';

      const body = extractPlainTextFromPayload(msg.payload) || msg.snippet || '';
      return {
        id: msg.id,
        threadId: msg.threadId,
        from: getHeader('From'),
        to: getHeader('To'),
        subject: getHeader('Subject') || '(No Subject)',
        date: getHeader('Date') || new Date(Number(msg.internalDate || Date.now())).toISOString(),
        messageIdHeader: getHeader('Message-ID'),
        snippet: msg.snippet || '',
        body: body.slice(0, 8000),
        isUnread: Array.isArray(msg.labelIds) && msg.labelIds.includes('UNREAD'),
      } satisfies GmailSyncedMessage;
    })
  );

  return details.filter((d): d is GmailSyncedMessage => d !== null);
}
