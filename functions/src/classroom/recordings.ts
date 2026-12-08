import { pipeline } from 'node:stream/promises';
import { FieldValue, getFirestore, Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { HttpsError, onCall, onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { authenticateAccount, requireDemoEmulator } from '../accounts';
import { recordingObject } from './recordingStorage';
import { classroomActor, dataFields, deny, identifier, precondition, type Actor } from './access';

export const retentionMs = 10 * 24 * 60 * 60 * 1000;
const maxRange = 1024 * 1024;
const options = { maxInstances: 3 };

function expiry(end: Timestamp) {
  return end.toMillis() + retentionMs;
}

async function authorizePlayback(actor: Actor, classId: string) {
  if (actor.role !== 'PARENT') deny();
  const db = getFirestore();
  return db.runTransaction(async tx => {
    const [classroom, recording, account] = await tx.getAll(
      db.doc(`classes/${classId}`), db.doc(`recordings/${classId}`), db.doc(`users/${actor.uid}`),
    );
    if (!classroom.exists || classroom.get('bookingParentUid') !== actor.uid ||
        account.get('role') !== 'PARENT' || account.get('status') !== 'ACTIVE') deny();
    const studentUid = classroom.get('studentUid');
    const [link, approval] = await tx.getAll(db.doc(`guardianLinks/${studentUid}`), db.doc(`guardianApprovals/${studentUid}`));
    if (link.get('status') !== 'ACTIVE' || link.get('parentUid') !== actor.uid || link.get('studentUid') !== studentUid ||
        !(link.get('verifiedAt') instanceof Timestamp) || approval.get('parentUid') !== actor.uid ||
        approval.get('status') !== 'VERIFIED') deny();
    const end = classroom.get('actualEndAt');
    const expiresAt = recording.get('expiresAt');
    if (classroom.get('status') !== 'COMPLETED' || !(end instanceof Timestamp) || recording.get('status') !== 'READY' ||
        recording.get('synthetic') !== true || !(expiresAt instanceof Timestamp) || expiresAt.toMillis() !== expiry(end) ||
        Date.now() >= expiry(end)) precondition('The recording is not available for playback.');
    return { recording: recording.data()!, expiresAt: expiry(end) };
  });
}

export const getRecordingPlayback = onCall(options, async request => {
  const actor = await classroomActor(request, 'PARENT');
  const classId = identifier(dataFields(request.data).classId);
  const authorized = await authorizePlayback(actor, classId);
  recordingObject(classId, authorized.recording);
  return {
    path: `/streamClassRecording?classId=${encodeURIComponent(classId)}`,
    requiresAuthorization: true,
    expiresAt: new Date(authorized.expiresAt).toISOString(),
  };
});

function parseRange(header: string | undefined, size: number) {
  const match = /^bytes=(\d+)-(\d*)$/.exec(header ?? 'bytes=0-');
  if (!match) return;
  const start = Number(match[1]);
  const requestedEnd = match[2] === '' ? size - 1 : Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start >= size || requestedEnd < start) return;
  return { start, end: Math.min(requestedEnd, size - 1, start + maxRange - 1) };
}

export const streamClassRecording = onRequest(options, async (request, response) => {
  response.set('Cache-Control', 'private, no-store');
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.set('Allow', 'GET, HEAD').sendStatus(405);
    return;
  }
  try {
    requireDemoEmulator();
    const token = /^Bearer (\S+)$/i.exec(request.get('authorization') ?? '')?.[1];
    const actor = await authenticateAccount(token);
    if (actor.role !== 'PARENT') deny();
    const classId = identifier(request.query.classId);
    const { recording } = await authorizePlayback({ uid: actor.uid, role: actor.role }, classId);
    const file = recordingObject(classId, recording);
    const [metadata] = await file.getMetadata();
    const size = Number(metadata.size);
    if (!Number.isSafeInteger(size) || size < 1 || metadata.contentType !== 'video/mp4') {
      precondition('The recording object is unavailable.');
    }
    if (request.method === 'HEAD') {
      await authorizePlayback({ uid: actor.uid, role: actor.role }, classId);
      response.set({ 'Content-Length': String(size), 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4' }).status(200).end();
      return;
    }
    const range = parseRange(request.get('range'), size);
    if (!range) {
      response.set('Content-Range', `bytes */${size}`).sendStatus(416);
      return;
    }
    // Recheck the link and clock after Storage I/O and before releasing each chunk.
    const access = await authorizePlayback({ uid: actor.uid, role: actor.role }, classId);
    if (access.recording.operationId !== recording.operationId) precondition('The recording object has changed.');
    await getFirestore().collection('auditLogs').add({
      action: 'recording-chunk-access', classId, actorUid: actor.uid, createdAt: FieldValue.serverTimestamp(),
    });
    const remaining = access.expiresAt - Date.now();
    if (remaining <= 0) precondition('The recording is not available for playback.');
    response.status(206).set({
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Content-Length': String(range.end - range.start + 1),
      'Content-Type': 'video/mp4',
    });
    const stream = file.createReadStream(range);
    const deadline = setTimeout(() => stream.destroy(new Error('Recording access expired.')), Math.min(remaining, 2_147_483_647));
    try {
      await pipeline(stream, response);
    } finally {
      clearTimeout(deadline);
    }
  } catch (error) {
    if (response.headersSent || response.destroyed) {
      response.destroy();
      return;
    }
    const code = error instanceof HttpsError ? error.code : String((error as { code?: unknown }).code);
    const statuses: Record<string, number> = { unauthenticated: 401, 'permission-denied': 403, 'invalid-argument': 400,
      'failed-precondition': 404, '404': 404 };
    response.status(statuses[code] ?? 500).json({ error: 'Recording unavailable.' });
  }
});

export async function deleteDueRecording(classId: string, remove = removeRecordingObject) {
  const db = getFirestore();
  const ref = db.doc(`recordings/${classId}`);
  const recording = await db.runTransaction(async tx => {
    const snapshot = await tx.get(ref);
    const data = snapshot.data();
    if (!data || data.synthetic !== true || !['READY', 'PROCESSING', 'FAILED', 'EXPIRED'].includes(data.status) ||
        !(data.expiresAt instanceof Timestamp) || data.expiresAt.toMillis() > Date.now() ||
        (data.retryAt instanceof Timestamp && data.retryAt.toMillis() > Date.now())) return;
    tx.update(ref, { status: 'EXPIRED', retryAt: Timestamp.now() });
    return data;
  });
  if (!recording) return;

  try {
    await remove(classId, recording);
  } catch {
    await db.runTransaction(async tx => {
      const current = await tx.get(ref);
      if (current.get('status') !== 'EXPIRED' || current.get('operationId') !== recording.operationId) return;
      tx.update(ref, { deletionAttempts: FieldValue.increment(1), lastDeletionError: 'OBJECT_DELETION_FAILED',
        retryAt: Timestamp.fromMillis(Date.now() + 15 * 60 * 1000) });
    });
    return;
  }

  await db.runTransaction(async tx => {
    const current = await tx.get(ref);
    if (current.get('status') !== 'EXPIRED' || current.get('operationId') !== recording.operationId) return;
    tx.update(ref, { status: 'DELETED', deletedAt: FieldValue.serverTimestamp(), objectPath: FieldValue.delete(),
      lastDeletionError: FieldValue.delete(), retryAt: FieldValue.delete() });
    tx.create(db.collection('auditLogs').doc(), {
      action: 'recording-deleted', classId, createdAt: FieldValue.serverTimestamp(),
    });
  });
}

async function removeRecordingObject(classId: string, recording: DocumentData) {
  const file = recordingObject(classId, recording);
  await file.delete({ ignoreNotFound: true });
  const [exists] = await file.exists();
  if (exists) throw new Error('Recording object still exists.');
}

export const expireRecordings = onSchedule('every 15 minutes', async () => {
  if (process.env.FUNCTIONS_EMULATOR !== 'true') return;
  requireDemoEmulator();
  const recordings = getFirestore().collection('recordings');
  const now = Timestamp.now();
  const [due, retry] = await Promise.all([
    recordings.where('status', 'in', ['READY', 'PROCESSING', 'FAILED'])
      .where('expiresAt', '<=', now).orderBy('expiresAt').limit(20).get(),
    recordings.where('status', '==', 'EXPIRED')
      .where('retryAt', '<=', now).orderBy('retryAt').limit(10).get(),
  ]);
  for (const doc of [...due.docs, ...retry.docs]) await deleteDueRecording(doc.id);
});
