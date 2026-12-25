# Pulse Flow backend

Persistent Node.js 24 service for Railway. Runs Gmail, Gemini, and the WhatsApp multi-device connection. The API is multi-tenant: every request and WebSocket upgrade requires a Firebase ID token, and all data access is scoped to that token's uid, so each signed-in user only ever sees their own workspace, senders and campaigns. The public health endpoint is `GET /api/health`.

## Deploy on Railway

1. Create a GitHub service from this repository. Use one replica and keep the service running for WhatsApp. The Railway config starts the app and probes `/api/health`.
2. Under Networking, generate a public domain. Use the origin of this domain for the Vercel variable `VITE_API_URL`.
3. Add the following Railway variables.

| Variable | Value |
| --- | --- |
| `FIREBASE_PROJECT_ID` | `pulseflow-firebase`, or the project ID used by the frontend |
| `FIREBASE_OWNER_UID` | Optional — only read by the one-time `scripts/migrate-firestore.ts` historical copy script. Any verified Firebase user can sign in to the API. |
| `FRONTEND_ORIGINS` | The full Vercel origin, such as `https://your-app.vercel.app`. Separate multiple origins with commas and omit trailing slashes. Entries may use `*.vercel.app` to allow preview deployments. |
| `ADMIN_EMAILS` | Comma-separated emails allowed to use the in-app Admin page and `/api/admin/*`, such as `you@company.com,ops@company.com`. Server-side only; admins are never granted from the browser. Leave empty to disable administration. |
| `FIREBASE_SERVICE_ACCOUNT` | The whole service-account JSON key from Firebase Console → Project settings → Service accounts. Raw JSON or base64 of that JSON both work. Required for listing, creating, blocking, and deleting users; verifying sign-in tokens works without it. |
| `FIREBASE_PRIVATE_KEY` + `FIREBASE_CLIENT_EMAIL` | Optional alternative to `FIREBASE_SERVICE_ACCOUNT` when you only have the PEM key: paste the `private_key` value and its `client_email`. `FIREBASE_PROJECT_ID` must also be set. |
| `GEMINI_API_KEY` | Your server-side Gemini key |
| `WHATSAPP_SESSIONS_DIR` | `/data/whatsapp` with a Railway volume mounted at `/data` |
| `DATABASE_URL` | Reference to the Railway PostgreSQL plugin. Required for server-side campaign queues and durable WhatsApp credentials. |

4. Attach the volume so linked WhatsApp devices survive redeploys. Keep its contents private.
5. Confirm `/api/health` returns JSON, then sign in via Vercel with any Google account and pair WhatsApp. Each account is isolated: its own leads, senders, campaigns and WhatsApp devices. The health endpoint confirms server startup. Verify live WhatsApp, Gmail, and Gemini from the signed-in app.

For local development, use Node.js 24, copy `.env.example` to `.env`, fill in the values, run `npm ci`, then `node --env-file=.env server.ts`.

Frontend repository: https://github.com/zjutsublack-gif/pulse-flow-frontend

## PostgreSQL workspace storage

Set the backend Railway variable `DATABASE_URL` to the private Postgres connection reference. The application creates its tables and indexes when it first accesses workspace storage. Firebase still authenticates users.

### Inbox tables (separate from leads)

Inbox threads and messages live in dedicated tables — never in the leads table:

| Table | Contents |
| --- | --- |
| `inbox_threads` | One row per conversation thread (`channel`, `recipient_identifier`, `recipient_digits`, `lead_id`, `unread_count`). |
| `inbox_messages` | One row per message, keyed by `(uid, thread_id, id)`. |
| `inbox_thread_index` | `(uid, channel, recipient_key) -> thread_id` fast lookup used to match inbound replies to their existing thread/lead. |

Legacy `conversations` rows in `workspace_records` are migrated into these tables automatically on first boot after deploy. The frontend's existing `conversations` reads/writes are routed to the inbox tables transparently, so no frontend data migration is needed.

Inbound WhatsApp replies are resolved server-side via `POST /api/inbox/resolve` (indexed thread/lead lookup + dedupe by external message id). WhatsApp LID-addressed messages (`...@lid`) are resolved to real phone numbers via `remoteJidAlt` / the LID mapping store; unresolved LIDs are kept as `<digits>@lid` thread keys and are never stored as fake phone numbers.

Optional: set `GEMINI_MODEL` to override the AI model (default `gemini-2.5-flash`).

Workspace storage is PostgreSQL-only. Firebase is used for authentication (ID-token verification) only — no workspace data is read from or written to Firestore. The old `VITE_WORKSPACE_STORAGE` switch has been removed from the frontend, so there is no cutover step: deploying the updated frontend and backend is sufficient. WhatsApp campaign timers run in the signed-in browser tab.

`scripts/migrate-firestore.ts` is retained only as a one-time, manual historical-copy utility for moving an old Firestore workspace into PostgreSQL. It is never run automatically and is not needed for normal operation. If you still need it: run it from a trusted environment that can reach PostgreSQL and has Google Application Default Credentials with Firestore read access, with `FIREBASE_PROJECT_ID`, `FIREBASE_OWNER_UID`, and `DATABASE_URL` set. Preview counts with `node scripts/migrate-firestore.ts`, then copy with `--apply`. The script preserves IDs, expands old lead chunks into individual rows, checks destination counts, and leaves Firestore intact.

## Account administration

`ADMIN_EMAILS` is the only source of administrator access; nothing in the database or browser can grant it. The routes below require a valid Firebase ID token whose email appears in that list.

| Route | Purpose |
| --- | --- |
| `GET /api/admin/me` | Returns `{ isAdmin }` for the signed-in account, so the app can show or hide the Admin page. |
| `GET /api/admin/users?pageToken=` | Lists accounts with status, providers, created and last sign-in timestamps. |
| `POST /api/admin/users` | Creates an email/password account from `{ email, password, displayName }`. |
| `POST /api/admin/users/:uid/status` | Blocks or restores an account with `{ disabled: true \| false }`. Blocking also revokes refresh tokens so open sessions end. |
| `POST /api/admin/users/:uid/delete` | Permanently removes an account. |

An administrator cannot block or delete their own account or another administrator, which prevents locking everyone out. All of this lives in `src/server/adminService.ts` and is mounted in `src/server/createApiApp.ts`; the browser never holds Firebase Admin credentials.

## Background Gmail campaigns

Pulse Flow queues Gmail campaign deliveries in PostgreSQL. The Railway process sends them even when the frontend closes. It pauses on missing authorization, depleted sender capacity, or an unconfirmed provider response. A send interrupted during dispatch is never replayed automatically.

Create a Google OAuth **Web application** client in the Gmail API project with this exact authorized redirect URI:

```
https://pulse-flow-backend-production.up.railway.app/api/gmail/background/callback
```

Set `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET`, and `GMAIL_OAUTH_REDIRECT_URI` on Railway. Set `GMAIL_TOKEN_ENCRYPTION_KEY` to a persistent random 32-byte value expressed as 64 hexadecimal characters. Generate it with `openssl rand -hex 32` and store it in Railway Variables. Rotating that key requires reconnecting sender accounts. Keep it separate from the database and out of Git.

In Pulse Flow, use **Accounts → Gmail → Connect Gmail Account** for each sender. This consent covers Google account identity, `gmail.send`, and `gmail.readonly` for inbox sync. Test-mode OAuth grants can expire, and the selected Google accounts must be approved test users. The backend refreshes access for campaigns, direct messages, and inbox sync. Previously connected send-only accounts can grant inbox access once from Accounts.
