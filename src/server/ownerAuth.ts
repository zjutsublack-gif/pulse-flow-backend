import { verificationAuth } from './firebaseAdmin.ts';

const allowedOrigins = new Set(
  (process.env.FRONTEND_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean),
);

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
  if (!token) return null;
  const auth = verificationAuth();
  if (!auth) return null;
  try {
    const decoded = await auth.verifyIdToken(token);
    if (!decoded.uid) return null;
    return { uid: decoded.uid, email: typeof decoded.email === 'string' ? decoded.email : '' };
  } catch {
    return null;
  }
}
