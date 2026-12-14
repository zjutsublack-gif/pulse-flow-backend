/**
 * Origin allowlisting for the API and the WebSocket upgrade.
 *
 * Browsers send the origin without a trailing slash, so configured values are
 * normalized the same way. An entry may start with `*.` to allow a subdomain
 * family, for example `*.vercel.app` for preview deployments.
 */

const rawOrigins = (process.env.FRONTEND_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim().toLowerCase())
  .filter(Boolean);

const exactOrigins = new Set();
const wildcardSuffixes = [];

for (const entry of rawOrigins) {
  const normalized = entry.replace(/\/+$/, '');
  if (normalized.startsWith('*.')) wildcardSuffixes.push(normalized.slice(1));
  else exactOrigins.add(normalized);
}

/** The configured origin to echo back, or null when the caller is not allowed. */
export function allowedOrigin(origin: string | undefined): string | null {
  if (!origin) return null;
  const normalized = origin.trim().toLowerCase().replace(/\/+$/, '');
  if (exactOrigins.has(normalized)) return normalized;
  if (wildcardSuffixes.some((suffix) => normalized.endsWith(suffix))) return normalized;
  return null;
}

/**
 * Requests without an Origin header are server-to-server calls (curl, health
 * probes) and are allowed. Browser calls must match the allowlist.
 */
export function allowsOrigin(origin: string | undefined): boolean {
  return !origin || allowedOrigin(origin) !== null;
}
