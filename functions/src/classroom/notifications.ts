import { createHash } from 'node:crypto';
import { FieldPath, getFirestore, Timestamp, type Transaction } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { requireDemoEmulator } from '../accounts';
import { classroomActor, dataFields, identifier, requireClassAccess, requireClassGuardian, type Actor, type Classroom } from './access';

const messages = {
  CONFIRMED: 'A class has been confirmed.',
  REMINDER: 'A class starts soon.',
  STARTED: 'A class has started.',
  CANCELLED: 'A class has been cancelled.',
  RECORDING_READY: 'A class recording is available.',
  FEEDBACK_AVAILABLE: 'New class feedback is available.',
};
export type Notice = keyof typeof messages;
const pageSize = 25;
const reminderWindow = 15 * 60_000;
const parentOnly = (kind: Notice) => kind === 'RECORDING_READY' || kind === 'FEEDBACK_AVAILABLE';
const inbox = (uid: string) => getFirestore().collection(`classroomInboxes/${uid}/notices`);

export function queueClassNotice(tx: Transaction, classId: string, classroom: Classroom, kind: Notice) {
  const recipients: Actor[] = [{ uid: classroom.bookingParentUid, role: 'PARENT' }];
  if (!parentOnly(kind)) recipients.push({ uid: classroom.studentUid, role: 'STUDENT' }, { uid: classroom.tutorUid, role: 'TUTOR' });
  const createdAt = Timestamp.now();
  const id = createHash('sha256').update(`${classId}:${kind}`).digest('hex');
  for (const { uid, role } of recipients) {
    tx.create(inbox(uid).doc(id), { classId, kind, createdAt });
    const jobId = createHash('sha256').update(`${uid}:${id}`).digest('hex');
    tx.create(getFirestore().doc(`classroomPushJobs/${jobId}`), {
      uid, role, classId, kind, createdAt, nextAttemptAt: createdAt, attempts: 0, status: 'PENDING',
    });
  }
}

export const enqueueClassReminders = onSchedule('every 5 minutes', async () => {
  if (process.env.FUNCTIONS_EMULATOR !== 'true') return;
  requireDemoEmulator();
  const db = getFirestore();
  const now = Date.now();
  const pending = await db.collection('classes').where('status', '==', 'CONFIRMED')
    .where('startsAt', '>', Timestamp.fromMillis(now))
    .where('startsAt', '<=', Timestamp.fromMillis(now + reminderWindow))
    .orderBy('startsAt').get();
  for (const doc of pending.docs) {
    await db.runTransaction(async tx => {
      const [current, marker] = await tx.getAll(doc.ref, db.doc(`classroomReminderJobs/${doc.id}`));
      const classroom = current.data() as Classroom | undefined;
      if (marker.exists || classroom?.status !== 'CONFIRMED') return;
      const until = classroom.startsAt.toMillis() - Date.now();
      if (until <= 0 || until > reminderWindow) return;
      try {
        await requireClassAccess(tx, { uid: classroom.tutorUid, role: 'TUTOR' }, classroom);
      } catch (error) {
        if (error instanceof HttpsError && error.code === 'permission-denied') return;
        throw error;
      }
      queueClassNotice(tx, doc.id, classroom, 'REMINDER');
      tx.create(marker.ref, { createdAt: Timestamp.now() });
    });
  }
});

export const listClassNotifications = onCall({ maxInstances: 3 }, async request => {
  const actor = await classroomActor(request);
  const { cursor } = dataFields(request.data);
  const collection = inbox(actor.uid);
  const db = getFirestore();
  return db.runTransaction(async tx => {
    let query = collection.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc').limit(pageSize + 1);
    if (cursor !== undefined) {
      const marker = await tx.get(collection.doc(identifier(cursor)));
      if (!marker.exists) throw new HttpsError('invalid-argument', 'The notification page is unavailable.');
      query = query.startAfter(marker);
    }
    const page = await tx.get(query);
    const docs = page.docs.slice(0, pageSize);
    const notices = await Promise.all(docs.map(async doc => {
      const { classId, kind, createdAt } = doc.data() as { classId: string; kind: Notice; createdAt: Timestamp };
      if (!(await eligibleClassNotice(tx, actor, classId, kind))) return null;
      return { id: doc.id, classId, kind, message: messages[kind], createdAt: createdAt.toDate().toISOString() };
    }));
    return { notices: notices.filter(notice => notice !== null), nextCursor: page.size > pageSize ? docs.at(-1)!.id : null };
  });
});


export async function eligibleClassNotice(tx: Transaction, actor: Actor, classId: string, kind: Notice) {
  const db = getFirestore();
  const classroom = (await tx.get(db.doc(`classes/${classId}`))).data() as Classroom | undefined;
  if (!classroom || !Object.hasOwn(messages, kind) || (parentOnly(kind) && actor.role !== 'PARENT')) return false;
  if (kind === 'REMINDER' && (classroom.status !== 'CONFIRMED' || classroom.startsAt.toMillis() <= Date.now())) return false;
  if (kind === 'RECORDING_READY') {
    const recording = await tx.get(db.doc(`recordings/${classId}`));
    const expiry = recording.get('expiresAt');
    if (recording.get('status') !== 'READY' || !(expiry instanceof Timestamp) || expiry.toMillis() <= Date.now()) return false;
  }
  try {
    if (actor.role === 'PARENT') await requireClassGuardian(tx, actor, classroom);
    else await requireClassAccess(tx, actor, classroom);
  } catch (error) {
    if (error instanceof HttpsError && error.code === 'permission-denied') return false;
    throw error;
  }
  return true;
}
