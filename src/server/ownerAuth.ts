import { verificationAuth } from './firebaseAdmin.ts';

/**
 * Re-exported for older `server.ts` builds that still import the origin helper from
 * here. Newer code imports it from `./origin.ts` directly. Keeping both entry points
 * means a partial file replacement can never crash the service on boot.
 */
export { allowedOrigin, allowsOrigin } from './origin.ts';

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
