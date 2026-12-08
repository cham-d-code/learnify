import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';

const roles = ['PARENT', 'STUDENT', 'TUTOR', 'ADMIN'] as const;
type Role = (typeof roles)[number];

function isRole(value: unknown): value is Role {
  return roles.some(role => role === value);
}

const rejectedTokenCodes = new Set([
  'auth/argument-error',
  'auth/invalid-id-token',
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/user-disabled',
  'auth/user-not-found',
]);

export async function requireActiveAccount(request: CallableRequest<unknown>) {
  return authenticateAccount(request.auth?.rawToken);
}

export async function authenticateAccount(rawToken?: string) {
  if (!rawToken) {
    throw new HttpsError('unauthenticated', 'Sign in to continue.');
  }

  // Callable authentication verifies the signature. Revocation and disabled users
  // require an explicit check before any Admin SDK access.
  let token: DecodedIdToken;
  try {
    token = await getAuth().verifyIdToken(rawToken, true);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code && rejectedTokenCodes.has(code)) {
      throw new HttpsError('unauthenticated', 'Sign in again to continue.');
    }
    throw error;
  }

  const { uid } = token;
  if (token.email_verified !== true) {
    throw new HttpsError('permission-denied', 'Verify your email to continue.');
  }

  const account = (await getFirestore().doc(`users/${uid}`).get()).data();
  if (account?.status !== 'ACTIVE' || !isRole(account.role) || account.role !== token.role) {
    throw new HttpsError('permission-denied', 'This account cannot access Learnify.');
  }
  if (account.role === 'ADMIN' && !token.firebase.sign_in_second_factor) {
    throw new HttpsError('permission-denied', 'Staff sign-in requires multi-factor authentication.');
  }

  return { uid, role: account.role };
}


export function requireDemoEmulator() {
  if (process.env.FUNCTIONS_EMULATOR !== 'true' || !['demo-learnify', 'demo-learnify-test'].includes(process.env.GCLOUD_PROJECT ?? '')) {
    throw new HttpsError('failed-precondition', 'This workflow requires the Learnify emulator.');
  }
}
