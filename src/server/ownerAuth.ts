import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const projectId = process.env.FIREBASE_PROJECT_ID;
const allowedOrigins = new Set(
  (process.env.FRONTEND_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean),
);
const auth = projectId ? getAuth(initializeApp({ projectId })) : null;

export function allowsOrigin(origin: string | undefined): boolean {
  return !origin || allowedOrigins.has(origin);
}

/**
 * Multi-tenant: any verified Firebase user is allowed in, and every query is scoped
 * to the uid returned here. There is no single-owner gate.
 */
export async function verifyUser(
  token: string | undefined,
): Promise<{ uid: string; email: string } | null> {
  if (!auth || !token) return null;
  try {
    const decoded = await auth.verifyIdToken(token);
    if (!decoded.uid) return null;
    return { uid: decoded.uid, email: typeof decoded.email === 'string' ? decoded.email : '' };
  } catch {
    return null;
  }
}
