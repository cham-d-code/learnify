import { createHash } from 'node:crypto';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { onCall } from 'firebase-functions/v2/https';
import type { WebhookEvent } from 'livekit-server-sdk';
import { classroomActor, dataFields, deny, identifier, precondition, requireClassGuardian, type Classroom } from './access';

const maximumIntervals = 250;
const providerId = /^[A-Za-z0-9_-]{1,128}$/;
const key = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
type TrackedRole = 'TUTOR' | 'STUDENT';
type Interval = {
  role: TrackedRole;
  roomSid: string;
  joinedAt?: Timestamp;
  leftAt?: Timestamp;
};

export async function applyAttendanceEvent(event: WebhookEvent) {
  const kind = event.event;
  if (kind !== 'participant_joined' && kind !== 'participant_left' && kind !== 'room_finished') return;
  const room = event.room;
  const at = Number(event.createdAt) * 1000;
  if (!room || !providerId.test(room.name) || !providerId.test(room.sid) ||
      !Number.isSafeInteger(at) || at <= 0 || at > Date.now() + 60_000) return;

  const db = getFirestore();
  const matches = await db.collection('classes').where('roomName', '==', room.name).limit(2).get();
  if (matches.size !== 1) return;

  const ref = matches.docs[0].ref;
  await db.runTransaction(async tx => {
    const classroom = (await tx.get(ref)).data() as Classroom | undefined;
    if (!classroom?.mediaDiagnostic || classroom.roomName !== room.name ||
        !['LIVE', 'COMPLETED', 'FAILED'].includes(classroom.status) ||
        !(classroom.actualStartAt instanceof Timestamp) || at < classroom.actualStartAt.toMillis() - 5000) return;
    const occurredAt = Timestamp.fromMillis(at);
    if (kind === 'room_finished') {
      const closing = ref.collection('attendanceRooms').doc(key(room.sid));
      const prior = (await tx.get(closing)).get('finishedAt');
      if (!(prior instanceof Timestamp) || occurredAt.toMillis() < prior.toMillis()) {
        tx.set(closing, { finishedAt: occurredAt });
      }
      return;
    }

    const participant = event.participant;
    if (!participant || !providerId.test(participant.sid)) return;
    const role = participant.identity === classroom.tutorUid ? 'TUTOR'
      : participant.identity === classroom.studentUid ? 'STUDENT' : undefined;
    if (!role) return;

    const interval = ref.collection('attendance').doc(key(room.sid, participant.sid));
    const previous = await tx.get(interval);
    if (previous.exists && previous.get('role') !== role) return;
    const field = kind === 'participant_joined' ? 'joinedAt' : 'leftAt';
    const prior = previous.get(field);
    // A provider participant SID represents one connection. Writes keep the
    // earliest timestamp of each kind, so retries or out-of-order delivery converge.
    if (!(prior instanceof Timestamp) || occurredAt.toMillis() < prior.toMillis()) {
      tx.set(interval, { roomSid: room.sid, role, [field]: occurredAt }, { merge: true });
    }
  });
}

function connectedTime(intervals: Interval[], start: number, end: number, roomEnds: Map<string, number>) {
  let estimated = false;
  let observedConnection = false;
  const ranges = intervals.flatMap(interval => {
    if (!(interval.joinedAt instanceof Timestamp)) return [];
    const from = Math.max(interval.joinedAt.toMillis(), start);
    const fromLeave = interval.leftAt?.toMillis();
    const fromRoom = roomEnds.get(interval.roomSid);
    const until = Math.min(end, fromLeave ?? Infinity, fromRoom ?? Infinity);
    if (until < from || from >= end) return [];
    observedConnection = true;
    if (until === from) return [];
    if (fromLeave === undefined) estimated = true;
    return [{ from, until }];
  }).sort((a, b) => a.from - b.from);
  let total = 0;
  let through = start;
  for (const range of ranges) {
    if (range.until > through) {
      total += range.until - Math.max(through, range.from);
      through = range.until;
    }
  }
  return { connectedSeconds: Math.floor(total / 1000), estimated, observedConnection };
}

export const getClassAttendance = onCall({ maxInstances: 3 }, async request => {
  const parent = await classroomActor(request, 'PARENT');
  const classId = identifier(dataFields(request.data).classId);
  const db = getFirestore();
  const ref = db.doc(`classes/${classId}`);
  return db.runTransaction(async tx => {
    const classroom = (await tx.get(ref)).data() as Classroom | undefined;
    if (!classroom) deny();
    await requireClassGuardian(tx, parent, classroom);
    if (classroom.status !== 'COMPLETED' && classroom.status !== 'FAILED') {
      precondition('The attendance summary is available after class.');
    }

    const start = classroom.actualStartAt?.toMillis();
    const end = classroom.actualEndAt?.toMillis();
    const durationSeconds = start !== undefined && end !== undefined
      ? Math.max(0, Math.floor((end - start) / 1000)) : null;
    if (!classroom.mediaDiagnostic || start === undefined || end === undefined) {
      return { state: 'UNAVAILABLE', durationSeconds, attendance: [] };
    }
    const snapshot = await tx.get(ref.collection('attendance').limit(maximumIntervals + 1));
    if (snapshot.empty) return { state: 'UNAVAILABLE', durationSeconds, attendance: [] };
    if (snapshot.size > maximumIntervals) return { state: 'INCOMPLETE', durationSeconds, attendance: [] };
    const intervals = snapshot.docs.map(doc => doc.data() as Interval);
    const roomSids = [...new Set(intervals.map(interval => interval.roomSid))];
    const endings = await tx.getAll(...roomSids.map(sid => ref.collection('attendanceRooms').doc(key(sid))));
    const roomEnds = new Map<string, number>();
    endings.forEach((room, index) => {
      const closed = room.get('finishedAt');
      if (closed instanceof Timestamp) roomEnds.set(roomSids[index], closed.toMillis());
    });
    return {
      state: 'AVAILABLE', durationSeconds,
      attendance: (['TUTOR', 'STUDENT'] as const).map(role => ({
        role, ...connectedTime(intervals.filter(interval => interval.role === role), start, end, roomEnds),
      })),
    };
  });
});
