import { cert, getApps, initializeApp, type App, type ServiceAccount } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';

/**
 * One Admin SDK instance for token verification and user management.
 *
 * Verifying an ID token only needs the project ID (public certificates), but
 * listing, creating, disabling, and deleting users needs service-account
 * credentials. Keeping both paths in one place makes the missing-credential
 * case explicit instead of surfacing as a generic 503.
 */

export class AdminCredentialsError extends Error {
  constructor() {
    super(
      'Account management needs Firebase Admin credentials. Set FIREBASE_SERVICE_ACCOUNT on the backend to the service-account JSON key.',
    );
  }
}

let cachedApp: App | null = null;

function parseServiceAccount(raw: string): ServiceAccount {
  // Railway variables often carry the JSON directly; base64 avoids newline mangling.
  const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  const parsed = JSON.parse(text) as ServiceAccount & { private_key?: string };
  if (typeof parsed.private_key === 'string') {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }
  return parsed;
}

function serviceAccount(): ServiceAccount | null {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  if (!raw || !raw.trim()) return null;
  try {
    return parseServiceAccount(raw);
  } catch {
    throw new AdminCredentialsError();
  }
}

/** True when the process can call user-management APIs, not just verify tokens. */
export function hasAdminCredentials(): boolean {
  if (process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_KEY) return true;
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
  const credentials = serviceAccount();
  cachedApp = credentials
    ? initializeApp({ credential: cert(credentials), projectId: credentials.projectId || projectId })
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
