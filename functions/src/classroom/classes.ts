import { queueClassNotice } from './notifications';
import { randomUUID } from 'node:crypto';
import { FieldValue, getFirestore, Timestamp, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { requireDemoEmulator } from '../accounts';
import { classroomActor, dataFields, deny, identifier, precondition, requireClassAccess, requireClassGuardian, participantRole, type Classroom, type Role } from './access';
import { fakeVideo } from './fakeVideo';
import { canUseLiveKit, cleanLiveKitRoom, ensureRoom, queueLiveKitCleanup, requireLiveKit, signAdmission } from './livekit';
import { releaseSchedule, reserveSchedule } from './schedule';
import { egressConfiguration, requestEgress, reserveEgress, stopRecordingTransport } from './egress';
import { retentionMs } from './recordings';

const options = { maxInstances: 3 };
const minute = 60_000;
const joinWindowMs = 5 * minute;
const graceMs = 5 * minute;
function consentPolicy(classroom: Classroom) {
  if (classroom.recordingDiagnostic) return { version: 'demo-livekit-recording-v1', field: 'recordingAccepted' };
  return classroom.mediaDiagnostic
    ? { version: 'demo-livekit-media-v1', field: 'mediaAccepted' }
    : { version: 'demo-classroom-v1', field: 'recordingAccepted' };
}
const classRef = (id: string) => getFirestore().doc(`classes/${id}`);
const presenceRef = (uid: string) => getFirestore().doc(`classPresence/${uid}`);
const capacityRef = () => getFirestore().doc('classroomRuntime/capacity');

function existingClass(snapshot: DocumentSnapshot): Classroom {
  if (!snapshot.exists) deny();
  return snapshot.data() as Classroom;
}

function view(classId: string, classroom: Classroom) {
  return {
    classId, subject: classroom.subject, grade: classroom.grade, status: classroom.status,
    startsAt: classroom.startsAt.toDate().toISOString(), endsAt: classroom.endsAt.toDate().toISOString(),
    actualStartAt: classroom.actualStartAt?.toDate().toISOString() ?? null,
    actualEndAt: classroom.actualEndAt?.toDate().toISOString() ?? null,
    recordingStatus: classroom.recordingStatus, policyVersion: consentPolicy(classroom).version, recordingRequired: classroom.recordingDiagnostic === true, provider: classroom.mediaDiagnostic ? 'livekit' : 'fake',
  };
}

function version() {
  return { updatedAt: FieldValue.serverTimestamp(), version: FieldValue.increment(1) };
}

function validatedBooking(doc: DocumentSnapshot, parentUid: string): Classroom {
  const booking = doc.data();
  if (!booking || booking.bookingParentUid !== parentUid) deny();
  if (booking.status !== 'ACCEPTED' || booking.parentApproved !== true || booking.paymentRequired !== false) {
    precondition('An accepted, guardian-approved demo booking is required.');
  }
  const { startsAt, endsAt, grade, subject } = booking;
  const duration = startsAt instanceof Timestamp && endsAt instanceof Timestamp
    ? endsAt.toMillis() - startsAt.toMillis() : 0;
  if (duration < 15 * minute || duration > 120 * minute || endsAt.toMillis() <= Date.now() ||
      !Number.isInteger(grade) || grade < 1 || grade > 11 ||
      typeof subject !== 'string' || subject.length === 0 || subject.length > 60) {
    precondition('The booking schedule or subject is invalid.');
  }
  const classroom: Classroom = { tutorUid: identifier(booking.tutorUid), studentUid: identifier(booking.studentUid), bookingParentUid: parentUid,
    startsAt, endsAt, grade, subject, status: 'REQUESTED', recordingStatus: 'NOT_STARTED', roomName: randomUUID(), mediaDiagnostic: booking.mediaDiagnostic === true, recordingDiagnostic: booking.recordingDiagnostic === true };
  if ((classroom.mediaDiagnostic || classroom.recordingDiagnostic) && !canUseLiveKit(classroom)) deny();
  return classroom;
}

async function resetPresence(tx: Transaction, classroom: Classroom, classId: string) {
  const snapshots = await tx.getAll(...[classroom.tutorUid, classroom.studentUid, classroom.bookingParentUid].map(presenceRef));
  return snapshots.filter(doc => doc.get('classId') === classId);
}

async function endLiveClass(tx: Transaction, classId: string, classroom: Classroom, participants: DocumentSnapshot[], next: 'COMPLETED' | 'FAILED') {
  const schedule = await releaseSchedule(tx, classId, classroom);
  const db = getFirestore();
  const recording = classroom.recordingDiagnostic ? await tx.get(db.doc(`recordings/${classId}`)) : undefined;
  const endedAt = Timestamp.now();
  const recordingStatus: Classroom['recordingStatus'] = classroom.recordingDiagnostic
    ? (next === 'COMPLETED' && recording?.get('status') === 'RECORDING' ? 'PROCESSING' : 'FAILED')
    : classroom.mediaDiagnostic ? 'NOT_STARTED' : 'FAILED';
  for (const slot of schedule) tx.update(slot.ref, { intervals: slot.intervals });
  if (classroom.mediaDiagnostic) queueLiveKitCleanup(tx, classId, classroom.roomName);
  else fakeVideo.end(tx, classroom);
  for (const participant of participants) tx.delete(participant.ref);
  tx.set(capacityRef(), { active: FieldValue.increment(-1) }, { merge: true });
  tx.update(classRef(classId), {
    status: next, recordingStatus, actualEndAt: endedAt, ...version(),
  });
  // Simulated recording state never becomes playable footage.
  if (recording?.exists) {
    tx.update(recording.ref, { status: recordingStatus, endedAt, expiresAt: Timestamp.fromMillis(endedAt.toMillis() + retentionMs) });
  }
  if (!classroom.mediaDiagnostic) tx.set(db.doc(`recordings/${classId}`), { status: 'FAILED', errorCode: 'DEMO_NO_MEDIA', endedAt: FieldValue.serverTimestamp() });
  return { recordingStatus, actualEndAt: endedAt };
}

async function finishTransport(classId: string) {
  await stopRecordingTransport(classId);
  await cleanLiveKitRoom(classId);
}

export const createClass = onCall(options, async request => {
  const parent = await classroomActor(request, 'PARENT');
  const bookingId = identifier(dataFields(request.data).bookingId);
  const db = getFirestore();
  return db.runTransaction(async tx => {
    const [booking, prior] = await tx.getAll(db.doc(`bookings/${bookingId}`), classRef(bookingId));
    if (prior.exists) {
      const classroom = existingClass(prior);
      await requireClassAccess(tx, parent, classroom);
      return view(bookingId, classroom);
    }
    const classroom = validatedBooking(booking, parent.uid);
    if (!(await requireClassAccess(tx, parent, classroom))) deny();
    const profile = await tx.get(db.doc(`studentProfiles/${classroom.studentUid}`));
    if (profile.get('grade') !== classroom.grade) precondition('The booking grade must match the linked student.');
    await reserveSchedule(tx, bookingId, classroom);
    tx.create(classRef(bookingId), { ...classroom, createdAt: FieldValue.serverTimestamp(), version: 1 });
    return view(bookingId, classroom);
  });
});

export const getClassDetails = onCall(options, async request => {
  const actor = await classroomActor(request);
  const classId = identifier(dataFields(request.data).classId);
  const ref = classRef(classId);
  return getFirestore().runTransaction(async tx => {
    const classroom = existingClass(await tx.get(ref));
    if (actor.role === 'PARENT' && ['COMPLETED', 'FAILED'].includes(classroom.status)) {
      await requireClassGuardian(tx, actor, classroom);
    } else {
      await requireClassAccess(tx, actor, classroom);
    }
    const roles = [['TUTOR', classroom.tutorUid], ['STUDENT', classroom.studentUid], ['PARENT', classroom.bookingParentUid]] as const;
    const policy = consentPolicy(classroom);
    const consents = await tx.getAll(...roles.map(([, uid]) => ref.collection('consents').doc(uid)));
    return { ...view(classId, classroom), viewerRole: actor.role,
      consents: roles.map(([role], index) => ({ role, accepted: consents[index].get('policyVersion') === policy.version &&
        consents[index].get(policy.field) === true })) };
  });
});

export const confirmClass = onCall(options, async request => {
  const tutor = await classroomActor(request, 'TUTOR');
  const classId = identifier(dataFields(request.data).classId);
  const ref = classRef(classId);
  return getFirestore().runTransaction(async tx => {
    const classroom = existingClass(await tx.get(ref));
    await requireClassAccess(tx, tutor, classroom);
    if (classroom.status === 'CONFIRMED') return view(classId, classroom);
    if (classroom.status !== 'REQUESTED' || classroom.endsAt.toMillis() <= Date.now()) {
      precondition('This class cannot be confirmed.');
    }
    tx.update(ref, { status: 'CONFIRMED', ...version() });
    queueClassNotice(tx, classId, classroom, 'CONFIRMED');
    return view(classId, { ...classroom, status: 'CONFIRMED' });
  });
});

export const acceptClassConsent = onCall(options, async request => {
  const actor = await classroomActor(request);
  const input = dataFields(request.data);
  const classId = identifier(input.classId);
  if (typeof input.accepted !== 'boolean') {
    throw new HttpsError('invalid-argument', 'Choose whether to accept the current classroom policy.');
  }
  const accepted = input.accepted;
  const ref = classRef(classId);
  const result = await getFirestore().runTransaction(async tx => {
    const classroom = existingClass(await tx.get(ref));
    await requireClassAccess(tx, actor, classroom);
    const policy = consentPolicy(classroom);
    if (input.policyVersion !== policy.version) {
      throw new HttpsError('invalid-argument', 'Choose whether to accept the current classroom policy.');
    }
    if (!['REQUESTED', 'CONFIRMED', 'STARTING', 'LIVE'].includes(classroom.status)) precondition('Consent is closed for this class.');
    const underway = classroom.status === 'LIVE' || classroom.status === 'STARTING';
    if (underway && accepted) precondition('This class is already live.');
    const participants = underway ? await resetPresence(tx, classroom, classId) : [];
    if (underway) await endLiveClass(tx, classId, classroom, participants, 'FAILED');
    tx.set(ref.collection('consents').doc(actor.uid), {
      role: actor.role, policyVersion: policy.version, [policy.field]: accepted, updatedAt: FieldValue.serverTimestamp(),
      ...(accepted && { acceptedAt: FieldValue.serverTimestamp() }),
    });
    return { accepted };
  });
  if (!accepted) await finishTransport(classId);
  return result;
});

export const startClass = onCall(options, async request => {
  const tutor = await classroomActor(request, 'TUTOR');
  const input = dataFields(request.data);
  const classId = identifier(input.classId);
  const requestId = identifier(input.requestId);
  const ref = classRef(classId);
  const db = getFirestore();
  const result = await db.runTransaction(async tx => {
    const classroom = existingClass(await tx.get(ref));
    await requireClassAccess(tx, tutor, classroom);
    if (classroom.status === 'LIVE' || classroom.status === 'STARTING') return { response: view(classId, classroom) };
    const now = Timestamp.now();
    if (classroom.status !== 'CONFIRMED' || now.toMillis() < classroom.startsAt.toMillis() - joinWindowMs ||
        now.toMillis() >= classroom.endsAt.toMillis()) precondition('This class cannot start now.');
    const consents = ref.collection('consents');
    const utcDay = now.toDate().toISOString().slice(0, 10);
    const dailyRef = db.doc(`classroomDailyUsage/${utcDay}`);
    const [policy, capacity, daily, ...decisions] = await tx.getAll(db.doc('classroomConfig/default'), capacityRef(), dailyRef,
      ...[classroom.tutorUid, classroom.studentUid, classroom.bookingParentUid].map(uid => consents.doc(uid)));
    if (policy.get('enabled') !== true) precondition('The demo classroom is disabled.');
    const requiredConsent = consentPolicy(classroom);
    if (decisions.some(decision => decision.get('policyVersion') !== requiredConsent.version || decision.get(requiredConsent.field) !== true)) {
      precondition(classroom.mediaDiagnostic && !classroom.recordingDiagnostic
        ? 'All three sample participants must accept the media diagnostic policy.'
        : 'All three participants must accept the recording policy.');
    }
    const active = capacity.get('active') ?? 0;
    const started = daily.get('started') ?? 0;
    if (active >= 3 || started >= 12) throw new HttpsError('resource-exhausted', 'The classroom quota has been reached.');
    if (classroom.mediaDiagnostic) {
      if (!canUseLiveKit(classroom)) deny();
      requireLiveKit();
    } else fakeVideo.start(tx, classroom);
    const setup = classroom.recordingDiagnostic ? egressConfiguration() : undefined;
    const egress = setup ? reserveEgress(tx, classId, classroom, setup.destination.bucket) : undefined;
    const status = egress ? 'STARTING' : 'LIVE';
    const recordingStatus = egress ? 'STARTING' : classroom.mediaDiagnostic ? 'NOT_STARTED' : 'RECORDING';
    tx.set(capacityRef(), { active: active + 1 });
    tx.set(dailyRef, { started: started + 1 });
    tx.create(db.doc(`classOperations/${classId}_start`), { classId, requestId, status: egress ? 'PENDING_PROVIDER' : 'COMPLETE', createdAt: now });
    tx.update(ref, { status, recordingStatus, ...(!egress && { actualStartAt: now }), ...version() });
    if (!egress) queueClassNotice(tx, classId, classroom, 'STARTED');
    return { response: view(classId, { ...classroom, status, recordingStatus, ...(!egress && { actualStartAt: now }) }),
      egress, setup, roomName: classroom.roomName };
  });
  if (result.egress && result.setup) await requestEgress(classId, result.roomName, result.egress, result.setup);
  return result.response;
});

export const joinClass = onCall(options, async request => {
  const actor = await classroomActor(request);
  const classId = identifier(dataFields(request.data).classId);
  const db = getFirestore();
  async function check(tx: Transaction) {
    const classroom = existingClass(await tx.get(classRef(classId)));
    await requireClassAccess(tx, actor, classroom);
    const deadline = classroom.endsAt.toMillis() + graceMs;
    if (classroom.status !== 'LIVE' || ((!classroom.mediaDiagnostic || classroom.recordingDiagnostic) && classroom.recordingStatus !== 'RECORDING') ||
        Date.now() >= deadline) precondition('This class is not accepting participants.');
    if (classroom.mediaDiagnostic && !canUseLiveKit(classroom)) deny();
    const presence = presenceRef(actor.uid);
    const active = await tx.get(presence);
    const otherClass = active.get('classId');
    if (otherClass && otherClass !== classId && active.get('expiresAt').toMillis() > Date.now()) {
      precondition('Leave your other classroom first.');
    }
    return { classroom, deadline, presence };
  }
  function admit(tx: Transaction, checked: Awaited<ReturnType<typeof check>>) {
    tx.set(checked.presence, { classId, studentUid: checked.classroom.studentUid, role: actor.role,
      expiresAt: Timestamp.fromMillis(checked.deadline) });
  }
  const initial = await db.runTransaction(async tx => {
    const checked = await check(tx);
    if (!checked.classroom.mediaDiagnostic) admit(tx, checked);
    return checked.classroom;
  });
  if (!initial.mediaDiagnostic) return { ...fakeVideo.admission(actor.role), classId, viewerRole: actor.role };
  const config = requireLiveKit();
  await ensureRoom(config, initial.roomName);
  return db.runTransaction(async tx => {
    const checked = await check(tx);
    const admission = await signAdmission(config, actor, checked.classroom.roomName, checked.deadline);
    admit(tx, checked);
    return { ...admission, classId, viewerRole: actor.role };
  });
});

export const endClass = onCall(options, async request => {
  const tutor = await classroomActor(request, 'TUTOR');
  const input = dataFields(request.data);
  const classId = identifier(input.classId);
  const requestId = identifier(input.requestId);
  const db = getFirestore();
  const result = await db.runTransaction(async tx => {
    const classroom = existingClass(await tx.get(classRef(classId)));
    participantRole(tutor, classroom);
    const owner = await tx.get(db.doc(`users/${tutor.uid}`));
    if (owner.get('role') !== 'TUTOR' || owner.get('status') !== 'ACTIVE') deny();
    if (classroom.status === 'COMPLETED') return view(classId, classroom);
    if (!['LIVE', 'STARTING'].includes(classroom.status)) precondition('Only an active class can be ended.');
    const participants = await resetPresence(tx, classroom, classId);
    const now = Timestamp.now();
    const outcome = await endLiveClass(tx, classId, classroom, participants, 'COMPLETED');
    tx.create(db.doc(`classOperations/${classId}_end`), { classId, requestId, status: 'COMPLETE', createdAt: now });
    return view(classId, { ...classroom, status: 'COMPLETED', ...outcome });
  });
  await finishTransport(classId);
  return result;
});

export const submitClassFeedback = onCall(options, async request => {
  const tutor = await classroomActor(request, 'TUTOR');
  const input = dataFields(request.data);
  const classId = identifier(input.classId);
  const values = Object.fromEntries(['progress', 'strengths', 'improvementAreas', 'homework'].map(key => {
    const value = input[key];
    if (typeof value !== 'string' || value.trim().length > 1000 || (key === 'progress' && !value.trim())) {
      throw new HttpsError('invalid-argument', 'Enter progress and keep each feedback field within 1,000 characters.');
    }
    return [key, value.trim()];
  }));
  return getFirestore().runTransaction(async tx => {
    const ref = classRef(classId);
    const classroom = existingClass(await tx.get(ref));
    await requireClassAccess(tx, tutor, classroom);
    if (classroom.status !== 'COMPLETED') precondition('Feedback is available after the class ends.');
    const feedback = ref.collection('feedback').doc(tutor.uid);
    const previous = await tx.get(feedback);
    tx.set(feedback, { ...values, updatedAt: FieldValue.serverTimestamp() });
    if (!previous.exists) queueClassNotice(tx, classId, classroom, 'FEEDBACK_AVAILABLE');
    return { saved: true };
  });
});

export const getClassFeedback = onCall(options, async request => {
  const actor = await classroomActor(request);
  if (actor.role === 'STUDENT') deny();
  const classId = identifier(dataFields(request.data).classId);
  return getFirestore().runTransaction(async tx => {
    const ref = classRef(classId);
    const classroom = existingClass(await tx.get(ref));
    if (actor.role === 'PARENT') await requireClassGuardian(tx, actor, classroom);
    else await requireClassAccess(tx, actor, classroom);
    const feedback = (await tx.get(ref.collection('feedback').doc(classroom.tutorUid))).data();
    if (!feedback) return { feedback: null };
    const { progress, strengths, improvementAreas, homework } = feedback;
    return { feedback: { progress, strengths, improvementAreas, homework } };
  });
});


export const cancelClass = onCall(options, async request => {
  const parent = await classroomActor(request, 'PARENT');
  const classId = identifier(dataFields(request.data).classId);
  const ref = classRef(classId);
  return getFirestore().runTransaction(async tx => {
    const classroom = existingClass(await tx.get(ref));
    await requireClassAccess(tx, parent, classroom);
    if (classroom.status === 'CANCELLED') return view(classId, classroom);
    if (classroom.status !== 'REQUESTED' && classroom.status !== 'CONFIRMED') {
      precondition('Only a pending class can be cancelled.');
    }
    const booking = await tx.get(getFirestore().doc(`bookings/${classId}`));
    const schedule = await releaseSchedule(tx, classId, classroom);
    for (const slot of schedule) tx.update(slot.ref, { intervals: slot.intervals });
    tx.update(ref, { status: 'CANCELLED', ...version() });
    if (booking.get('status') === 'CONFIRMED' && (booking.get('listingId') || booking.get('requestId'))) {
      tx.update(booking.ref, { status: 'CANCELLED', cancelledAt: FieldValue.serverTimestamp() });
    }
    queueClassNotice(tx, classId, classroom, 'CANCELLED');
    return view(classId, { ...classroom, status: 'CANCELLED' });
  });
});

export const reconcileClasses = onSchedule('every 15 minutes', async () => {
  if (process.env.FUNCTIONS_EMULATOR !== 'true') return;
  requireDemoEmulator();
  const db = getFirestore();
  const overdue = await db.collection('classes').where('status', 'in', ['LIVE', 'CONFIRMED', 'REQUESTED'])
    .where('endsAt', '<=', Timestamp.fromMillis(Date.now() - graceMs)).orderBy('endsAt').limit(30).get();
  for (const doc of overdue.docs) {
    await db.runTransaction(async tx => {
      const current = await tx.get(doc.ref);
      if (!current.exists) return;
      const classroom = existingClass(current);
      if (classroom.endsAt.toMillis() + graceMs > Date.now()) return;
      if (classroom.status === 'LIVE') {
        const participants = await resetPresence(tx, classroom, doc.id);
        await endLiveClass(tx, doc.id, classroom, participants, 'COMPLETED');
      }
      if (classroom.status === 'REQUESTED' || classroom.status === 'CONFIRMED') {
        tx.update(doc.ref, { status: 'NO_SHOW', ...version() });
      }
    });
  }
  const live = await db.collection('classes').where('status', 'in', ['STARTING', 'LIVE']).limit(3).get();
  for (const doc of live.docs) {
    await db.runTransaction(async tx => {
      const current = await tx.get(doc.ref);
      if (!current.exists) return;
      const classroom = existingClass(current);
      if (!['LIVE', 'STARTING'].includes(classroom.status)) return;
      const startTimedOut = classroom.status === 'STARTING' && classroom.updatedAt &&
        Date.now() - classroom.updatedAt.toMillis() > 2 * minute;
      if (classroom.recordingStatus === 'FAILED' || startTimedOut) {
        const participants = await resetPresence(tx, classroom, doc.id);
        await endLiveClass(tx, doc.id, classroom, participants, 'FAILED');
        return;
      }
      try {
        await requireClassAccess(tx, { uid: classroom.tutorUid, role: 'TUTOR' }, classroom);
      } catch (error) {
        if (!(error instanceof HttpsError) || error.code !== 'permission-denied') throw error;
        const participants = await resetPresence(tx, classroom, doc.id);
        await endLiveClass(tx, doc.id, classroom, participants, 'FAILED');
      }
    });
  }
  const cleanup = await db.collection('liveKitCleanup').orderBy('createdAt').limit(10).get();
  await Promise.all(cleanup.docs.map(job => typeof job.get('participantUid') === 'string'
    ? cleanLiveKitRoom(job.id) : finishTransport(job.id)));
});

export const leaveClass = onCall(options, async request => {
  const actor = await classroomActor(request);
  const classId = identifier(dataFields(request.data).classId);
  const db = getFirestore();
  return db.runTransaction(async tx => {
    const [room, presence] = await tx.getAll(classRef(classId), presenceRef(actor.uid));
    participantRole(actor, existingClass(room));
    if (presence.get('classId') === classId) tx.delete(presence.ref);
    return { left: true };
  });
});

export const listUpcomingClasses = onCall(options, async request => {
  const actor = await classroomActor(request);
  const db = getFirestore();
  const membership = { PARENT: 'bookingParentUid', STUDENT: 'studentUid', TUTOR: 'tutorUid' }[actor.role];
  return db.runTransaction(async tx => {
    const results = await tx.get(db.collection('classes').where(membership, '==', actor.uid)
      .where('endsAt', '>=', Timestamp.now()).orderBy('endsAt').limit(20));
    const upcoming = await Promise.all(results.docs.map(async doc => {
      const classroom = existingClass(doc);
      if (!['REQUESTED', 'CONFIRMED', 'STARTING', 'LIVE'].includes(classroom.status)) return undefined;
      try {
        await requireClassAccess(tx, actor, classroom);
      } catch (error) {
        if (error instanceof HttpsError && error.code === 'permission-denied') return undefined;
        throw error;
      }
      return view(doc.id, classroom);
    }));
    return { classes: upcoming.filter(item => item !== undefined) };
  });
});
