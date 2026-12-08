import { getFirestore, type Transaction } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import type { Classroom } from './access';

const dayMs = 24 * 60 * 60 * 1000;
type Slot = { classId: string; start: number; end: number };

function scheduleRefs(classroom: Classroom) {
  const start = classroom.startsAt.toMillis();
  const end = classroom.endsAt.toMillis();
  const db = getFirestore();
  const refs = [];
  for (let day = Math.floor(start / dayMs); day <= Math.floor((end - 1) / dayMs); day += 1) {
    for (const uid of [classroom.tutorUid, classroom.studentUid]) {
      refs.push(db.doc(`classSchedule/${day}_${uid}`));
    }
  }
  return refs;
}

export async function reserveSchedule(tx: Transaction, classId: string, classroom: Classroom) {
  const start = classroom.startsAt.toMillis();
  const end = classroom.endsAt.toMillis();
  const existing = await tx.getAll(...scheduleRefs(classroom));
  const updates = existing.map(doc => {
    const intervals = ((doc.get('intervals') ?? []) as Slot[]).filter(slot => slot.end > Date.now());
    if (intervals.some(slot => slot.start < end && slot.end > start)) {
      throw new HttpsError('already-exists', 'This time overlaps an existing student or tutor booking.');
    }
    return { ref: doc.ref, intervals: [...intervals, { classId, start, end }] };
  });
  for (const update of updates) tx.set(update.ref, { intervals: update.intervals });
}

export async function releaseSchedule(tx: Transaction, classId: string, classroom: Classroom) {
  const snapshots = await tx.getAll(...scheduleRefs(classroom));
  return snapshots.filter(doc => doc.exists).map(doc => ({
    ref: doc.ref,
    intervals: ((doc.get('intervals') ?? []) as Slot[]).filter(slot => slot.classId !== classId),
  }));
}
