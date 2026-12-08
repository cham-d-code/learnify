import { FieldPath, getFirestore, Timestamp, type Transaction } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { classroomActor, dataFields, deny, identifier, precondition, requireClassAccess, requireClassGuardian,
  type Actor, type Classroom } from './access';

const options = { maxInstances: 3 };
const pageSize = 20;
type Assignment = {
  title: string;
  instructions: string;
  createdAt: Timestamp;
  submission?: { text: string; submittedAt: Timestamp; reviewedAt?: Timestamp };
};

function textField(value: unknown, label: string, limit: number) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > limit) throw new HttpsError('invalid-argument', `Enter ${label} of up to ${limit} characters.`);
  return text;
}

async function assignmentClass(tx: Transaction, actor: Actor, classId: string, writing = false) {
  const ref = getFirestore().doc(`classes/${classId}`);
  const classroom = (await tx.get(ref)).data() as Classroom | undefined;
  if (!classroom) deny();
  if (actor.role === 'PARENT') await requireClassGuardian(tx, actor, classroom);
  else await requireClassAccess(tx, actor, classroom);
  const writable = ['CONFIRMED', 'STARTING', 'LIVE', 'COMPLETED'].includes(classroom.status);
  if (classroom.status === 'REQUESTED' || (writing && !writable)) precondition('Assignments cannot be updated for this class.');
  return { collection: ref.collection('assignments'), writable, subject: classroom.subject, grade: classroom.grade };
}

function view(assignmentId: string, assignment: Assignment) {
  const { title, instructions, createdAt, submission } = assignment;
  return {
    assignmentId, title, instructions, createdAt: createdAt.toDate().toISOString(),
    submission: submission ? {
      text: submission.text, submittedAt: submission.submittedAt.toDate().toISOString(),
      reviewedAt: submission.reviewedAt?.toDate().toISOString() ?? null,
    } : null,
  };
}

export const listClassAssignments = onCall(options, async request => {
  const actor = await classroomActor(request);
  const input = dataFields(request.data);
  const classId = identifier(input.classId);
  const cursor = input.cursor === undefined ? undefined : identifier(input.cursor);
  return getFirestore().runTransaction(async tx => {
    const { collection, writable, subject, grade } = await assignmentClass(tx, actor, classId);
    let query = collection.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc').limit(pageSize + 1);
    if (cursor) {
      const marker = await tx.get(collection.doc(cursor));
      if (!marker.exists) throw new HttpsError('invalid-argument', 'That assignment page is unavailable.');
      query = query.startAfter(marker);
    }
    const result = await tx.get(query);
    const docs = result.docs.slice(0, pageSize);
    return {
      subject, grade, writable: writable && actor.role !== 'PARENT',
      assignments: docs.map(doc => view(doc.id, doc.data() as Assignment)),
      nextCursor: result.size > pageSize ? docs.at(-1)!.id : null,
    };
  });
});

export const createClassAssignment = onCall(options, async request => {
  const tutor = await classroomActor(request, 'TUTOR');
  const input = dataFields(request.data);
  const classId = identifier(input.classId);
  const assignmentId = identifier(input.assignmentId);
  const title = textField(input.title, 'a title', 100);
  const instructions = textField(input.instructions, 'instructions', 4000);
  return getFirestore().runTransaction(async tx => {
    const { collection } = await assignmentClass(tx, tutor, classId, true);
    const ref = collection.doc(assignmentId);
    const existing = (await tx.get(ref)).data() as Assignment | undefined;
    if (existing) {
      if (existing.title === title && existing.instructions === instructions) return view(assignmentId, existing);
      throw new HttpsError('already-exists', 'This assignment ID is already in use.');
    }
    const assignment = { title, instructions, createdAt: Timestamp.now() };
    tx.create(ref, assignment);
    return view(assignmentId, assignment);
  });
});

export const submitClassAssignment = onCall(options, async request => {
  const student = await classroomActor(request, 'STUDENT');
  const input = dataFields(request.data);
  const classId = identifier(input.classId);
  const assignmentId = identifier(input.assignmentId);
  const text = textField(input.text, 'an answer', 8000);
  return getFirestore().runTransaction(async tx => {
    const { collection } = await assignmentClass(tx, student, classId, true);
    const ref = collection.doc(assignmentId);
    const assignment = (await tx.get(ref)).data() as Assignment | undefined;
    if (!assignment) deny();
    if (assignment.submission) {
      if (assignment.submission.text === text) return view(assignmentId, assignment);
      precondition('An answer has already been submitted.');
    }
    const submission = { text, submittedAt: Timestamp.now() };
    tx.update(ref, { submission });
    return view(assignmentId, { ...assignment, submission });
  });
});

export const reviewClassAssignment = onCall(options, async request => {
  const tutor = await classroomActor(request, 'TUTOR');
  const input = dataFields(request.data);
  const classId = identifier(input.classId);
  const assignmentId = identifier(input.assignmentId);
  return getFirestore().runTransaction(async tx => {
    const { collection } = await assignmentClass(tx, tutor, classId, true);
    const ref = collection.doc(assignmentId);
    const assignment = (await tx.get(ref)).data() as Assignment | undefined;
    if (!assignment) deny();
    if (!assignment.submission) precondition('The student must submit an answer first.');
    if (assignment.submission.reviewedAt) return view(assignmentId, assignment);
    const submission = { ...assignment.submission, reviewedAt: Timestamp.now() };
    tx.update(ref, { submission });
    return view(assignmentId, { ...assignment, submission });
  });
});
