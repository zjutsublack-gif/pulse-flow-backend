import { AdminCredentialsError, adminAuth, hasAdminCredentials } from './firebaseAdmin.ts';

/**
 * Admin capabilities live on the server: the browser never touches Firebase Admin.
 * Admins are declared with ADMIN_EMAILS so no one can promote themselves.
 */

function firebaseAuth() {
  return adminAuth();
}

/**
 * Token verification only needs the project ID, so an admin can reach these routes
 * while user management still lacks a service account. Report that precisely.
 */
function assertCredentials() {
  if (!hasAdminCredentials()) throw new AdminCredentialsError();
}

export function adminEmails(): Set<string> {
  return new Set(
    (process.env.ADMIN_EMAILS || '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return adminEmails().has(email.toLowerCase());
}

export class NotAdminError extends Error {
  constructor() {
    super('Administrator access is required');
  }
}

function assertAdmin(email: string | null | undefined) {
  if (!isAdminEmail(email)) throw new NotAdminError();
}

export interface AdminUserRow {
  uid: string;
  email: string;
  displayName: string;
  disabled: boolean;
  emailVerified: boolean;
  createdAt: string | null;
  lastSignInAt: string | null;
  providers: string[];
  isAdmin: boolean;
}

function toRow(user: {
  uid: string;
  email?: string;
  displayName?: string;
  disabled: boolean;
  emailVerified: boolean;
  metadata?: { creationTime?: string; lastSignInTime?: string };
  providerData?: Array<{ providerId?: string }>;
}): AdminUserRow {
  const email = user.email || '';
  return {
    uid: user.uid,
    email,
    displayName: user.displayName || '',
    disabled: user.disabled,
    emailVerified: user.emailVerified,
    createdAt: user.metadata?.creationTime ?? null,
    lastSignInAt: user.metadata?.lastSignInTime ?? null,
    providers: (user.providerData || []).map((provider) => provider.providerId || '').filter(Boolean),
    isAdmin: isAdminEmail(email),
  };
}

export async function listAdminUsers(requesterEmail: string | null | undefined, pageToken?: string) {
  assertAdmin(requesterEmail);
  assertCredentials();
  // Firebase caps a page at 1000 users.
  const page = await firebaseAuth().listUsers(1000, pageToken || undefined);
  const users = page.users
    .map(toRow)
    // Firebase can return password accounts with no email; keep the list meaningful.
    .filter((user) => user.email)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  return { users, nextPageToken: page.pageToken ?? null };
}

export async function createAdminUser(
  requesterEmail: string | null | undefined,
  input: { email?: unknown; password?: unknown; displayName?: unknown },
) {
  assertAdmin(requesterEmail);
  assertCredentials();
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  const password = typeof input.password === 'string' ? input.password : '';
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim().slice(0, 120) : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address');
  if (password.length < 8) throw new Error('Password must be at least 8 characters');

  try {
    const created = await firebaseAuth().createUser({
      email,
      password,
      displayName: displayName || email.split('@')[0],
      emailVerified: false,
    });
    return toRow(created);
  } catch (error) {
    const code = (error as { code?: string }).code || '';
    if (code === 'auth/email-already-exists') throw new Error('An account already exists for this email');
    if (code === 'auth/invalid-password') throw new Error('Password must be at least 8 characters');
    throw error;
  }
}

/** Block or restore an account. An admin can never lock themselves out. */
export async function setAdminUserDisabled(
  requesterEmail: string | null | undefined,
  uid: string,
  disabled: boolean,
) {
  assertAdmin(requesterEmail);
  assertCredentials();
  if (typeof uid !== 'string' || !uid) throw new Error('Choose an account');
  const target = await firebaseAuth().getUser(uid);
  if (isAdminEmail(target.email)) throw new Error('Administrator accounts cannot be blocked');
  if (requesterEmail && target.email?.toLowerCase() === requesterEmail.toLowerCase()) {
    throw new Error('You cannot block your own account');
  }
  const updated = await firebaseAuth().updateUser(uid, { disabled });
  // Existing sessions must not stay valid after a block.
  if (disabled) await firebaseAuth().revokeRefreshTokens(uid);
  return toRow(updated);
}

export async function deleteAdminUser(requesterEmail: string | null | undefined, uid: string) {
  assertAdmin(requesterEmail);
  const target = await firebaseAuth().getUser(uid);
  if (isAdminEmail(target.email)) throw new Error('Administrator accounts cannot be deleted');
  if (requesterEmail && target.email?.toLowerCase() === requesterEmail.toLowerCase()) {
    throw new Error('You cannot delete your own account');
  }
  await firebaseAuth().deleteUser(uid);
  return { uid };
}
