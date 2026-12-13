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
