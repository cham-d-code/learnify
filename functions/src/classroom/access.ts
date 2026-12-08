import { getFirestore, type Transaction, type Timestamp } from 'firebase-admin/firestore';
import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { requireActiveAccount, requireDemoEmulator } from '../accounts';

export type Role = 'PARENT' | 'STUDENT' | 'TUTOR';
export type Actor = { uid: string; role: Role };
export type State = 'REQUESTED' | 'CONFIRMED' | 'STARTING' | 'LIVE' | 'COMPLETED' | 'CANCELLED' | 'NO_SHOW' | 'FAILED';
export type Classroom = {
  tutorUid: string; studentUid: string; bookingParentUid: string; subject: string; grade: number;
  startsAt: Timestamp; endsAt: Timestamp; status: State; roomName: string; mediaDiagnostic?: boolean; recordingDiagnostic?: boolean; updatedAt?: Timestamp;
  recordingStatus: 'NOT_STARTED' | 'STARTING' | 'RECORDING' | 'PROCESSING' | 'READY' | 'FAILED'; actualStartAt?: Timestamp; actualEndAt?: Timestamp;
};

export async function classroomActor(request: CallableRequest<unknown>, role?: Role): Promise<Actor> {
  requireDemoEmulator();
  const actor = await requireActiveAccount(request);
  if (actor.role === 'ADMIN' || (role && actor.role !== role)) deny();
  return actor as Actor;
}

export function deny(): never {
  throw new HttpsError('permission-denied', 'This classroom is unavailable to your account.');
}

export function precondition(message: string): never {
  throw new HttpsError('failed-precondition', message);
}

export function dataFields(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpsError('invalid-argument', 'Provide valid request fields.');
  }
  return data as Record<string, unknown>;
}

export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new HttpsError('invalid-argument', 'Provide a valid identifier.');
  }
  return value;
}

export type ClassParticipants = Pick<Classroom, 'bookingParentUid' | 'studentUid' | 'tutorUid'>;

export function participantRole(actor: Actor, classroom: ClassParticipants) {
  if ((actor.role === 'PARENT' && actor.uid === classroom.bookingParentUid) ||
      (actor.role === 'TUTOR' && actor.uid === classroom.tutorUid) ||
      (actor.role === 'STUDENT' && actor.uid === classroom.studentUid)) return actor.role;
  return deny();
}

export async function requireClassAccess(tx: Transaction, actor: Actor, classroom: ClassParticipants) {
  participantRole(actor, classroom);
  const db = getFirestore();
  const { tutorUid, studentUid, bookingParentUid } = classroom;
  const [parent, student, tutor, link, approval, verification, profile] = await tx.getAll(
    db.doc(`users/${bookingParentUid}`), db.doc(`users/${studentUid}`), db.doc(`users/${tutorUid}`),
    db.doc(`guardianLinks/${studentUid}`), db.doc(`guardianApprovals/${studentUid}`),
    db.doc(`tutorVerification/${tutorUid}`), db.doc(`tutorProfiles/${tutorUid}`),
  );
  if (parent.get('role') !== 'PARENT' || student.get('role') !== 'STUDENT' || tutor.get('role') !== 'TUTOR' ||
      [parent, student, tutor].some(user => user.get('status') !== 'ACTIVE') ||
      link.get('status') !== 'ACTIVE' || link.get('parentUid') !== bookingParentUid ||
      link.get('studentUid') !== studentUid || !link.get('verifiedAt') ||
      approval.get('status') !== 'VERIFIED' || approval.get('parentUid') !== bookingParentUid ||
      verification.get('status') !== 'APPROVED' || profile.get('verified') !== true) deny();
  return link.get('permissions.approveBookings') === true;
}

// Historical summaries remain available to the verified linked guardian even
// when the tutor is re-verifying or suspended after the class.
export async function requireClassGuardian(tx: Transaction, actor: Actor,
  classroom: Pick<ClassParticipants, 'bookingParentUid' | 'studentUid'>) {
  if (actor.role !== 'PARENT' || actor.uid !== classroom.bookingParentUid) deny();
  const db = getFirestore();
  const studentUid = classroom.studentUid;
  const [parent, student, link, approval] = await tx.getAll(
    db.doc(`users/${actor.uid}`), db.doc(`users/${studentUid}`),
    db.doc(`guardianLinks/${studentUid}`), db.doc(`guardianApprovals/${studentUid}`),
  );
  if (parent.get('role') !== 'PARENT' || parent.get('status') !== 'ACTIVE' ||
      student.get('role') !== 'STUDENT' || student.get('status') !== 'ACTIVE' ||
      link.get('status') !== 'ACTIVE' || link.get('parentUid') !== actor.uid ||
      link.get('studentUid') !== studentUid || !link.get('verifiedAt') ||
      approval.get('status') !== 'VERIFIED' || approval.get('parentUid') !== actor.uid) deny();
}
