import { startGmailWorker } from './src/server/gmailCampaigns.ts';
import { startWhatsAppCampaignWorker } from './src/server/whatsappCampaigns.ts';
import { startWorkflowWorker } from './src/server/workflowRuns.ts';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { createApiApp } from './src/server/createApiApp.ts';
import { allowsOrigin, verifyUser } from './src/server/ownerAuth.ts';
import { whatsappManager } from './src/server/whatsappService.ts';

const server = http.createServer(createApiApp());
const wss = new WebSocketServer({ noServer: true });
/** Each socket is bound to the uid that completed the handshake. */
const socketOwners = new WeakMap<WebSocket, string>();

server.on('upgrade', async (req, socket, head) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  const [protocol, token] = (req.headers['sec-websocket-protocol'] || '').split(',').map((value) => value.trim());
  const identity = pathname === '/ws/whatsapp' && protocol === 'pulse-flow' && allowsOrigin(req.headers.origin)
    ? await verifyUser(token) : null;
  const allowed = Boolean(identity);
  if (!allowed || socket.destroyed) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    socketOwners.set(ws, identity!.uid);
    wss.emit('connection', ws);
  });
});

wss.on('connection', (ws: WebSocket) => {
  const uid = socketOwners.get(ws) ?? '';
  // Only this user's linked devices are streamed to this socket.
  for (const session of whatsappManager.listSessions(uid)) {
    ws.send(JSON.stringify({ type: 'session_update', session }));
  }
  const unsubscribe = whatsappManager.subscribe((event) => {
    if (ws.readyState !== WebSocket.OPEN || event.ownerUid !== uid) return;
    ws.send(JSON.stringify(event));
  });
  ws.on('error', () => ws.terminate());
  ws.once('close', unsubscribe);
});

const heartbeats = new WeakSet<WebSocket>();
const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (heartbeats.has(ws)) {
      ws.terminate();
      continue;
    }
    heartbeats.add(ws);
    ws.ping();
  }
}, 30_000);
heartbeatTimer.unref();
wss.on('connection', (ws: WebSocket) => ws.on('pong', () => heartbeats.delete(ws)));

const port = Number(process.env.PORT || 3000);
server.listen(port, '0.0.0.0', () => {
  startGmailWorker();
  startWhatsAppCampaignWorker();
  startWorkflowWorker();
  console.log(`Pulse Flow API listening on port ${port}`);
  void whatsappManager.restorePersistedSessions().catch((error) => {
    console.error('Could not restore WhatsApp sessions:', error);
  });
});
