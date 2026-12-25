import { verificationAuth } from './firebaseAdmin.ts';
import { createHash } from 'node:crypto';

// Short-lived verification cache: Firebase ID tokens are valid for ~1h, and the
// frontend sends one on every API call. Verifying (a network round trip to
// Google) on every request made every operation slower. Cache successful
// verifications for 5 minutes keyed by token hash; failures are never cached.
// Revoked users are cut off within 5 minutes (admin block also revokes refresh
// tokens, so their next token refresh fails anyway).
const TOKEN_CACHE_TTL_MS = 5 * 60_000;
const tokenCache = new Map<string, { uid: string; email: string; expiresAt: number }>();

function cacheKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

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
  const key = cacheKey(token);
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return { uid: hit.uid, email: hit.email };
  if (hit) tokenCache.delete(key);
  const auth = verificationAuth();
  if (!auth) return null;
  try {
    const decoded = await auth.verifyIdToken(token);
    if (!decoded.uid) return null;
    const identity = { uid: decoded.uid, email: typeof decoded.email === 'string' ? decoded.email : '' };
    if (tokenCache.size > 5000) tokenCache.clear();
    tokenCache.set(key, { ...identity, expiresAt: Date.now() + TOKEN_CACHE_TTL_MS });
    return identity;
  } catch {
    return null;
  }
}
