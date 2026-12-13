# Pulse Flow backend

Persistent Node.js 24 service for Railway. Runs Gmail, Gemini, and the WhatsApp multi-device connection. API requests and WebSocket upgrades require a Firebase ID token for one configured workspace owner. The public health endpoint is `GET /api/health`.

## Deploy on Railway

1. Create a GitHub service from this repository. Use one replica and keep the service running for WhatsApp. The Railway config starts the app and probes `/api/health`.
2. Under Networking, generate a public domain. Use the origin of this domain for the Vercel variable `VITE_API_URL`.
3. Add the following Railway variables.

| Variable | Value |
| --- | --- |
| `FIREBASE_PROJECT_ID` | `pulseflow-firebase`, or the project ID used by the frontend |
| `FIREBASE_OWNER_UID` | Your Firebase Authentication user UID, from Authentication → Users |
| `FRONTEND_ORIGINS` | The full Vercel origin, such as `https://your-app.vercel.app`. Separate multiple origins with commas and omit trailing slashes. |
| `GEMINI_API_KEY` | Your server-side Gemini key |
| `WHATSAPP_SESSIONS_DIR` | `/data/whatsapp` with a Railway volume mounted at `/data` |

4. Attach the volume so linked WhatsApp devices survive redeploys. Keep its contents private.
5. Confirm `/api/health` returns JSON, then sign in via Vercel with the configured owner account and pair WhatsApp. The health endpoint confirms server startup. Verify live WhatsApp, Gmail, and Gemini from the signed-in app.

For local development, use Node.js 24, copy `.env.example` to `.env`, fill in the values, run `npm ci`, then `node --env-file=.env server.ts`.

Frontend repository: https://github.com/zjutsublack-gif/pulse-flow-frontend

## PostgreSQL workspace storage

Set the backend Railway variable `DATABASE_URL` to the private Postgres connection reference. The application creates its tables and indexes when it first accesses workspace storage. Firebase still authenticates users.

Before enabling PostgreSQL in Vercel, copy the existing workspace. Run the migration from a trusted environment that can reach PostgreSQL and has Google Application Default Credentials with Firestore read access. Set `FIREBASE_PROJECT_ID`, `FIREBASE_OWNER_UID`, and `DATABASE_URL` there. Keep credentials out of Git and frontend configuration.

1. Run `node scripts/migrate-firestore.ts` to preview source counts.
2. Pause edits and sending, then run `node scripts/migrate-firestore.ts --apply` against an empty destination for this workspace. Interrupted copies can be retried while Firestore remains unchanged. The script preserves IDs, expands lead chunks into individual rows, checks destination counts, and leaves Firestore intact.
3. Set `VITE_WORKSPACE_STORAGE=postgres` in Vercel production and redeploy. Check sign-in, lead counts, a test import, campaign settings, and inbox history before resuming sending. The default build keeps using Firestore until cutover.
4. Firebase sign-in and in-memory Gmail access tokens are retained. Campaign timers still run in the signed-in browser tab.

Once PostgreSQL receives new writes, reconcile them before switching back to Firestore.
