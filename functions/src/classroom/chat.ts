import { FieldPath, FieldValue, getFirestore, Timestamp, type Transaction } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { classroomActor, dataFields, deny, identifier, precondition, requireClassAccess, type Actor, type Classroom } from './access';

const pageSize = 25;
const maxMessagesPerMinute = 12;
const options = { maxInstances: 3 };

async function requireChat(tx: Transaction, actor: Actor, classId: string, sending = false) {
  const room = (await tx.get(getFirestore().doc(`classes/${classId}`))).data() as Classroom | undefined;
  if (!room) deny();
  await requireClassAccess(tx, actor, room);
  const writable = ['CONFIRMED', 'STARTING', 'LIVE', 'COMPLETED'].includes(room.status);
  if (room.status === 'REQUESTED' || (sending && !writable)) precondition('Chat is unavailable for this class.');
}

function messageCollection(classId: string, original: boolean) {
  const root = original ? 'conversationHistory' : 'conversations';
  return getFirestore().collection(`${root}/${classId}/messages`);
}

function writer(actor: Actor) {
  if (actor.role === 'PARENT') deny();
}

export const sendMessage = onCall(options, async request => {
  const actor = await classroomActor(request);
  writer(actor);
  const fields = dataFields(request.data);
  const classId = identifier(fields.classId);
  const messageId = identifier(fields.messageId);
  const text = typeof fields.text === 'string' ? fields.text.trim() : '';
  if (!text || text.length > 1000) throw new HttpsError('invalid-argument', 'Enter a message of up to 1,000 characters.');
  const db = getFirestore();
  const projection = messageCollection(classId, false).doc(messageId);
  const history = messageCollection(classId, true).doc(messageId);
  const rate = db.doc(`chatRateLimits/${actor.uid}`);

  return db.runTransaction(async tx => {
    await requireChat(tx, actor, classId, true);
    const [previous, limit] = await tx.getAll(history, rate);
    if (previous.exists) {
      if (previous.get('senderUid') === actor.uid && previous.get('text') === text) return { messageId };
      throw new HttpsError('already-exists', 'This message ID is already in use.');
    }
    const now = Timestamp.now();
    const priorWindow = limit.get('windowStart');
    const currentWindow = priorWindow instanceof Timestamp && now.toMillis() - priorWindow.toMillis() < 60_000;
    const count = currentWindow ? Number(limit.get('count')) : 0;
    if (count >= maxMessagesPerMinute) throw new HttpsError('resource-exhausted', 'Wait a moment before sending another message.');

    const message = { senderUid: actor.uid, senderRole: actor.role, text, createdAt: now, deletedAt: null };
    tx.create(history, message);
    tx.create(projection, message);
    tx.set(rate, { windowStart: currentWindow ? priorWindow : now, count: count + 1 });
    return { messageId };
  });
});

export const deleteMessage = onCall(options, async request => {
  const actor = await classroomActor(request);
  writer(actor);
  const input = dataFields(request.data);
  const classId = identifier(input.classId);
  const messageId = identifier(input.messageId);
  const db = getFirestore();
  const projection = messageCollection(classId, false).doc(messageId);
  const history = messageCollection(classId, true).doc(messageId);

  return db.runTransaction(async tx => {
    await requireChat(tx, actor, classId);
    const [message, original] = await tx.getAll(projection, history);
    if (!message.exists || !original.exists || message.get('senderUid') !== actor.uid || original.get('senderUid') !== actor.uid) deny();
    if (message.get('deletedAt')) return { messageId, deleted: true };
    const deletedAt = Timestamp.now();
    tx.update(projection, { text: FieldValue.delete(), deletedAt });
    tx.update(history, { deletedAt, deletedBy: actor.uid, deletionReason: 'REMOVED_BY_AUTHOR' });
    tx.create(db.collection('auditLogs').doc(), {
      action: 'class-message-deleted', classId, messageId, actorUid: actor.uid, createdAt: deletedAt,
    });
    return { messageId, deleted: true };
  });
});

export const listClassMessages = onCall(options, async request => {
  const actor = await classroomActor(request);
  const input = dataFields(request.data);
  const classId = identifier(input.classId);
  const cursor = input.cursor === undefined ? undefined : identifier(input.cursor);
  const guardian = actor.role === 'PARENT';
  const collection = messageCollection(classId, guardian);

  return getFirestore().runTransaction(async tx => {
    await requireChat(tx, actor, classId);
    let query = collection.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc').limit(pageSize + 1);
    if (cursor) {
      const marker = await tx.get(collection.doc(cursor));
      if (!marker.exists) throw new HttpsError('invalid-argument', 'The chat page is no longer available.');
      query = query.startAfter(marker);
    }

    const page = await tx.get(query);
    const docs = page.docs.slice(0, pageSize);
    return {
      messages: docs.map(doc => {
        const data = doc.data();
        const deleted = data.deletedAt instanceof Timestamp;
        return {
          messageId: doc.id, senderRole: data.senderRole, sentAt: data.createdAt.toDate().toISOString(),
          deletedAt: deleted ? data.deletedAt.toDate().toISOString() : null,
          text: deleted && !guardian ? null : data.text,
          canDelete: !guardian && !deleted && data.senderUid === actor.uid,
        };
      }),
      nextCursor: page.size > pageSize ? docs[docs.length - 1].id : null,
    };
  });
});
