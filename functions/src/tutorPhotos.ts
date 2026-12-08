import { randomBytes } from 'node:crypto';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https';
import sharp from 'sharp';
import { requireActiveAccount, requireDemoEmulator } from './accounts';

const maxInputBytes = 2 * 1024 * 1024;
const captureLifetimeMs = 5 * 60 * 1000;

async function tutorAccount(request: CallableRequest<unknown>) {
  requireDemoEmulator();
  const tutor = await requireActiveAccount(request);
  if (tutor.role !== 'TUTOR') throw new HttpsError('permission-denied', 'A tutor account is required.');
  return tutor.uid;
}

export const beginTutorPhotoCapture = onCall({ maxInstances: 3 }, async request => {
  const uid = await tutorAccount(request);
  const db = getFirestore();
  const sessionId = randomBytes(24).toString('base64url');
  return db.runTransaction(async tx => {
    const [identity, candidate, verification, user] = await tx.getAll(
      db.doc(`tutorIdentity/${uid}`), db.doc(`tutorProfileCandidates/${uid}`),
      db.doc(`tutorVerification/${uid}`), db.doc(`users/${uid}`),
    );
    const status = verification.get('status') ?? 'DRAFT';
    if (user.get('status') !== 'ACTIVE' || user.get('role') !== 'TUTOR' ||
        identity.get('synthetic') !== true || candidate.get('synthetic') !== true) {
      throw new HttpsError('permission-denied', 'An active sample tutor application is required.');
    }
    if (status !== 'DRAFT' && status !== 'REJECTED' && status !== 'APPROVED') {
      throw new HttpsError('failed-precondition', 'This application is already in review or suspended.');
    }
    const expiresAt = Timestamp.fromMillis(Date.now() + captureLifetimeMs);
    tx.set(db.doc(`tutorPhotoSessions/${uid}`), { sessionId, expiresAt, status: 'OPEN' });
    return { sessionId, expiresAt: expiresAt.toDate().toISOString() };
  });
});

function validCapture(session: FirebaseFirestore.DocumentSnapshot, sessionId: string) {
  const expiresAt = session.get('expiresAt');
  return session.get('sessionId') === sessionId && session.get('status') === 'OPEN' &&
    expiresAt instanceof Timestamp && expiresAt.toMillis() > Date.now();
}

export const uploadTutorPhoto = onCall({ maxInstances: 3, concurrency: 2 }, async request => {
  const uid = await tutorAccount(request);
  const { sessionId, jpeg } = (request.data ?? {}) as { sessionId?: unknown; jpeg?: unknown };
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(sessionId) ||
      typeof jpeg !== 'string' || !jpeg || jpeg.length > 4 * Math.ceil(maxInputBytes / 3) ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(jpeg) || jpeg.length % 4 !== 0) {
    throw new HttpsError('invalid-argument', 'Provide a capture ID and a JPEG of up to 2 MB.');
  }
  const db = getFirestore();
  const sessionRef = db.doc(`tutorPhotoSessions/${uid}`);
  if (!validCapture(await sessionRef.get(), sessionId)) {
    throw new HttpsError('failed-precondition', 'Start a fresh camera capture.');
  }
  const bytes = Buffer.from(jpeg, 'base64');
  if (bytes.length > maxInputBytes) throw new HttpsError('invalid-argument', 'The photo exceeds 2 MB.');
  let photo: Buffer;
  try {
    const image = sharp(bytes, { limitInputPixels: 24_000_000, failOn: 'warning' });
    const { format, width, height } = await image.metadata();
    if (format !== 'jpeg' || !width || !height || Math.min(width, height) < 160) throw new Error('Invalid JPEG');
    photo = await image.rotate().resize(480, 480, { fit: 'cover', withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer();
  } catch {
    throw new HttpsError('invalid-argument', 'Use a readable JPEG at least 160 pixels wide and tall.');
  }
  if (photo.length > 300_000) throw new HttpsError('invalid-argument', 'The processed photo is too large.');

  const verificationRef = db.doc(`tutorVerification/${uid}`);
  const pendingRef = db.doc(`tutorPendingPhotos/${uid}`);
  return db.runTransaction(async tx => {
    const [session, verification, user, identity, candidate] = await tx.getAll(
      sessionRef, verificationRef, db.doc(`users/${uid}`),
      db.doc(`tutorIdentity/${uid}`), db.doc(`tutorProfileCandidates/${uid}`),
    );
    if (!validCapture(session, sessionId)) throw new HttpsError('failed-precondition', 'Start a fresh camera capture.');
    if (user.get('status') !== 'ACTIVE' || user.get('role') !== 'TUTOR' ||
        identity.get('synthetic') !== true || candidate.get('synthetic') !== true) {
      throw new HttpsError('permission-denied', 'An active sample tutor application is required.');
    }
    const status = verification.get('status') ?? 'DRAFT';
    if (status !== 'DRAFT' && status !== 'REJECTED' && status !== 'APPROVED') {
      throw new HttpsError('failed-precondition', 'This application is already in review or suspended.');
    }
    tx.set(pendingRef, { jpeg: photo, submittedAt: FieldValue.serverTimestamp() });
    tx.set(verificationRef, { status: 'SUBMITTED', photoPending: true, submittedAt: FieldValue.serverTimestamp() });
    tx.update(sessionRef, { status: 'USED' });
    if (status === 'APPROVED') {
      tx.delete(db.doc(`tutorProfiles/${uid}`));
      tx.delete(db.doc(`tutorApprovedPhotos/${uid}`));
    }
    tx.create(db.collection('auditLogs').doc(), {
      action: 'tutor-photo-submitted', actorUid: uid, tutorUid: uid, createdAt: FieldValue.serverTimestamp(),
    });
    return { status: 'SUBMITTED' };
  });
});
