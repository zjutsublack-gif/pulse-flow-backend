import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const projectId = process.env.FIREBASE_PROJECT_ID;
const ownerUid = process.env.FIREBASE_OWNER_UID;
const allowedOrigins = new Set(
  (process.env.FRONTEND_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean),
);
const auth = projectId && ownerUid ? getAuth(initializeApp({ projectId })) : null;

export function allowsOrigin(origin: string | undefined): boolean {
  return !origin || allowedOrigins.has(origin);
}

export async function verifyOwner(token: string | undefined): Promise<boolean> {
  if (!auth || !token) return false;
  try {
    return (await auth.verifyIdToken(token)).uid === ownerUid;
  } catch {
    return false;
  }
}
