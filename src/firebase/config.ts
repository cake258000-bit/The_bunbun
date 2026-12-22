import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, type Auth } from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  type Firestore,
} from 'firebase/firestore';
import rawFirebaseConfig from '../../firebase-applet-config.json';

const env =
  typeof import.meta !== 'undefined' && import.meta.env
    ? import.meta.env
    : ({} as Record<string, string | undefined>);

function sanitizeFirestoreDatabaseId(candidate: string | undefined, fallback: string): string {
  const clean = (candidate || '').trim();
  if (!clean || clean.includes('://') || clean.includes('/')) {
    return fallback || '(default)';
  }
  return clean;
}

export const activeFirebaseInfo = {
  apiKey: (env.VITE_FIREBASE_API_KEY || '').trim() || rawFirebaseConfig?.apiKey || '',
  authDomain: (env.VITE_FIREBASE_AUTH_DOMAIN || '').trim() || rawFirebaseConfig?.authDomain || '',
  projectId: (env.VITE_FIREBASE_PROJECT_ID || '').trim() || rawFirebaseConfig?.projectId || '',
  storageBucket: (env.VITE_FIREBASE_STORAGE_BUCKET || '').trim() || rawFirebaseConfig?.storageBucket || '',
  messagingSenderId:
    (env.VITE_FIREBASE_MESSAGING_SENDER_ID || '').trim() || rawFirebaseConfig?.messagingSenderId || '',
  appId: (env.VITE_FIREBASE_APP_ID || '').trim() || rawFirebaseConfig?.appId || '',
  firestoreDatabaseId: sanitizeFirestoreDatabaseId(
    env.VITE_FIREBASE_DATABASE_ID,
    rawFirebaseConfig?.firestoreDatabaseId || '(default)',
  ),
};

export const ADMIN_OWNER_EMAIL = (env.VITE_ADMIN_OWNER_EMAIL || 'cake.258000@gmail.com').trim();

export function isOptionalFirebaseConfigured(): boolean {
  return Boolean(
    activeFirebaseInfo.apiKey &&
      activeFirebaseInfo.authDomain &&
      activeFirebaseInfo.projectId &&
      activeFirebaseInfo.appId,
  );
}

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;
let cachedDb: Firestore | null = null;

export function getOptionalFirebaseApp(): FirebaseApp | null {
  if (!isOptionalFirebaseConfigured()) return null;
  if (cachedApp) return cachedApp;
  try {
    cachedApp =
      getApps().length > 0
        ? getApp()
        : initializeApp({
            apiKey: activeFirebaseInfo.apiKey,
            authDomain: activeFirebaseInfo.authDomain,
            projectId: activeFirebaseInfo.projectId,
            storageBucket: activeFirebaseInfo.storageBucket,
            messagingSenderId: activeFirebaseInfo.messagingSenderId,
            appId: activeFirebaseInfo.appId,
          });
    return cachedApp;
  } catch {
    return null;
  }
}

export function getOptionalFirebaseAuth(): Auth | null {
  if (cachedAuth) return cachedAuth;
  const app = getOptionalFirebaseApp();
  if (!app) return null;
  try {
    cachedAuth = getAuth(app);
    return cachedAuth;
  } catch {
    return null;
  }
}

export function getOptionalFirestore(): Firestore | null {
  if (cachedDb) return cachedDb;
  const app = getOptionalFirebaseApp();
  if (!app) return null;
  try {
    cachedDb = initializeFirestore(
      app,
      { experimentalAutoDetectLongPolling: true },
      activeFirebaseInfo.firestoreDatabaseId,
    );
    return cachedDb;
  } catch {
    try {
      cachedDb = getFirestore(app, activeFirebaseInfo.firestoreDatabaseId);
      return cachedDb;
    } catch {
      return null;
    }
  }
}

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

// Backward-compatible optional exports (never throw if unconfigured)
export const auth = getOptionalFirebaseAuth();
export const db = getOptionalFirestore();

export async function waitForAuthReady(): Promise<void> {
  const a = getOptionalFirebaseAuth();
  if (!a) return;
  try {
    if (typeof a.authStateReady === 'function') {
      await a.authStateReady();
    }
  } catch {
    // Ignore auth readiness edge errors
  }
}

async function testConnection(): Promise<void> {
  if (!db) return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

if (typeof window !== 'undefined') {
  void testConnection();
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const currentUser = getOptionalFirebaseAuth()?.currentUser ?? null;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentUser?.uid ?? null,
      email: currentUser?.email ?? null,
      emailVerified: currentUser?.emailVerified ?? null,
      isAnonymous: currentUser?.isAnonymous ?? null,
      tenantId: currentUser?.tenantId ?? null,
      providerInfo:
        currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}
