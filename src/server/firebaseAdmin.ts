import { createPrivateKey } from 'node:crypto';
import { cert, getApps, initializeApp, type App, type ServiceAccount } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';

/**
 * One Admin SDK instance for token verification and user management.
 *
 * Verifying an ID token only needs the project ID (public certificates), but
 * listing, creating, disabling, and deleting users needs service-account
 * credentials. Keeping both paths in one place makes the missing-credential
 * case explicit instead of surfacing as a generic 503.
 *
 * The credential is accepted in three shapes because dashboards mangle multi-line
 * secrets differently:
 *   1. the whole service-account JSON,
 *   2. that JSON base64-encoded,
 *   3. only the private key PEM, with FIREBASE_CLIENT_EMAIL alongside it.
 */

export class AdminCredentialsError extends Error {
  constructor() {
    super(
      'Account management needs Firebase Admin credentials. Set FIREBASE_SERVICE_ACCOUNT to the service-account JSON key (raw or base64), or set FIREBASE_PRIVATE_KEY with FIREBASE_CLIENT_EMAIL.',
    );
  }
}

let cachedApp: App | null = null;

/** Dashboards store `\n` literally; the PEM parser needs real line breaks. */
function normalizePrivateKey(value: string): string {
  return value.replace(/\\r/g, '').replace(/\\n/g, '\n').trim();
}

/**
 * Railway and similar dashboards store secrets shell-escaped, so a pasted JSON key can
 * arrive as `{\"type\": ...\"private_key\": \"...\\n...\"}`. Decoding it as a quoted
 * string restores the real characters. Anything unparseable is left untouched.
 */
function unescapePayload(text: string): string | null {
  const trimmed = text.trim();
  const body = trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
  if (!body.includes('\\')) return null;
  try {
    const decoded = JSON.parse(`"${body}"`) as string;
    return decoded === body ? null : decoded;
  } catch {
    return null;
  }
}

function isJson(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('{') && trimmed.endsWith('}');
}

function isPem(text: string): boolean {
  return text.includes('BEGIN PRIVATE KEY') || text.includes('BEGIN RSA PRIVATE KEY');
}

function asJson(text: string): ServiceAccount | null {
  if (!isJson(text)) return null;
  const parsed = JSON.parse(text) as ServiceAccount & { private_key?: string };
  if (typeof parsed.private_key === 'string') {
    parsed.private_key = normalizePrivateKey(parsed.private_key);
  }
  return parsed;
}

/** Private-key-only setup, using the client email and project from the environment. */
function asPemOnly(text: string): ServiceAccount | null {
  if (!isPem(text)) return null;
  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  if (!clientEmail || !projectId) throw new AdminCredentialsError();
  return {
    projectId,
    clientEmail,
    privateKey: normalizePrivateKey(text),
  } as ServiceAccount;
}

/** A credential is only useful if its key can actually sign. */
function isUsable(credential: ServiceAccount): boolean {
  // Parsed JSON keeps snake_case; the object we build by hand uses camelCase.
  const raw = credential as { privateKey?: string; private_key?: string };
  const key = raw.privateKey ?? raw.private_key;
  if (typeof key !== 'string' || !isPem(key)) return false;
  try {
    createPrivateKey(normalizePrivateKey(key));
    return true;
  } catch {
    return false;
  }
}

function tryAllShapes(text: string): ServiceAccount | null {
  let candidate: string | null = text;
  // Dashboards may escape the value once or twice; peel until it parses.
  for (let pass = 0; pass < 3 && candidate; pass += 1) {
    try {
      const parsed = asJson(candidate) ?? asPemOnly(candidate);
      if (parsed && isUsable(parsed)) return parsed;
    } catch {
      // Fall through to the next shape.
    }
    candidate = unescapePayload(candidate);
  }
  return null;
}

function parseServiceAccount(raw: string): ServiceAccount {
  const text = raw.trim();

  const direct = tryAllShapes(text);
  if (direct) return direct;

  // Fall back to base64 of any of the shapes above.
  let decoded = '';
  try {
    decoded = Buffer.from(text, 'base64').toString('utf8').trim();
  } catch {
    decoded = '';
  }
  const fromBase64 = decoded ? tryAllShapes(decoded) : null;
  if (fromBase64) return fromBase64;

  throw new AdminCredentialsError();
}

function serviceAccount(): ServiceAccount | null {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  if (!raw || !raw.trim()) return null;
  return parseServiceAccount(raw);
}

/** True when the process can call user-management APIs, not just verify tokens. */
export function hasAdminCredentials(): boolean {
  if (process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_KEY) return true;
  if (process.env.FIREBASE_PRIVATE_KEY && process.env.FIREBASE_CLIENT_EMAIL) return true;
  return Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
}

export function adminApp(): App {
  if (cachedApp) return cachedApp;
  const existing = getApps();
  if (existing.length > 0) {
    cachedApp = existing[0];
    return cachedApp;
  }
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const credentials = serviceAccount() ?? asPemOnly(process.env.FIREBASE_PRIVATE_KEY || '');
  cachedApp = credentials
    ? initializeApp({
        credential: cert(credentials),
        // The key's own project wins; the env var is a fallback.
        projectId: credentials.projectId || projectId,
      })
    : initializeApp({ projectId });
  return cachedApp;
}

export function adminAuth(): Auth {
  return getAuth(adminApp());
}

/** Auth client for token verification, or null when the project is not configured. */
export function verificationAuth(): Auth | null {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!projectId && !hasAdminCredentials()) return null;
  try {
    return adminAuth();
  } catch {
    // A malformed service-account value must not break plain token verification.
    if (!projectId) return null;
    try {
      return getAuth(initializeApp({ projectId }, 'verification-only'));
    } catch {
      return null;
    }
  }
}
