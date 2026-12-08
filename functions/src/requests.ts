import { createHash } from 'node:crypto';
import { getFirestore, Timestamp, type DocumentSnapshot, type Query, type Transaction } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { validateTime, type Booking } from './bookings';
import { classroomActor, dataFields, deny, identifier, precondition, requireClassGuardian, type Actor } from './classroom/access';

const options = { maxInstances: 3 };
const topics = {
  Mathematics: ['Algebra', 'Geometry', 'Exam preparation', 'Homework support'],
  Science: ['Biology', 'Chemistry', 'Physics', 'Exam preparation'],
  English: ['Reading', 'Writing', 'Grammar', 'Exam preparation'],
  Sinhala: ['Reading', 'Writing', 'Grammar', 'Exam preparation'],
  Tamil: ['Reading', 'Writing', 'Grammar', 'Exam preparation'],
};
const languages = ['Sinhala', 'Tamil', 'English'];
const pageSize = 20;
type Status = 'OPEN' | 'MATCHED' | 'CLOSED' | 'CANCELLED';
type RequestRecord = {
  status: Status; subject: string; topic: string; language: string; startsAt: Timestamp; endsAt: Timestamp;
  budgetMinor: number | null; grade: number; version: number; selectedTutorUid?: string; bookingId?: string;
};
type PrivateRequest = { bookingParentUid: string; studentUid: string; createdAt: Timestamp };
type Proposal = {
  requestId: string; tutorUid: string; tutorName: string; startsAt: Timestamp; endsAt: Timestamp; hourlyRateMinor: number;
  intro: string; plan: string; version: number; updatedAt: Timestamp; status: 'PENDING' | 'ACCEPTED' | 'WITHDRAWN';
};
const getRefs = (id: string) => {
  const db = getFirestore();
  const request = db.doc(`requests/${id}`);
  return { request, private: db.doc(`requestPrivate/${id}`), applications: request.collection('applications') };
};

function parsedRequest(data: Record<string, unknown>) {
  const { subject, topic, language, budgetMinor } = data;
  if (typeof subject !== 'string' || !Object.hasOwn(topics, subject) || typeof topic !== 'string' ||
      !topics[subject as keyof typeof topics].includes(topic) ||
      typeof language !== 'string' || !languages.includes(language)) {
    throw new HttpsError('invalid-argument', 'Choose a listed subject, topic and teaching language.');
  }
  if (budgetMinor != null && (typeof budgetMinor !== 'number' || !Number.isSafeInteger(budgetMinor) || budgetMinor < 1)) {
    throw new HttpsError('invalid-argument', 'Provide a positive hourly budget in LKR minor units.');
  }
  return { subject, topic, language, budgetMinor: (budgetMinor ?? null) as number | null, ...validateTime(data.startsAt, data.durationMinutes) };
}

async function requireTutor(tx: Transaction, actor: Actor) {
  const db = getFirestore();
  const [user, review, profile] = await tx.getAll(
    db.doc(`users/${actor.uid}`), db.doc(`tutorVerification/${actor.uid}`), db.doc(`tutorProfiles/${actor.uid}`),
  );
  const name = profile.get('displayName');
  if (actor.role !== 'TUTOR' || user.get('role') !== 'TUTOR' || user.get('status') !== 'ACTIVE' ||
      review.get('status') !== 'APPROVED' || profile.get('verified') !== true || typeof name !== 'string' || !name.trim()) deny();
  return name;
}

async function readLinkedRequest(tx: Transaction, id: string, actor?: Actor) {
  const refs = getRefs(id);
  const [entry, privateEntry] = await tx.getAll(refs.request, refs.private);
  const record = entry.data() as RequestRecord | undefined;
  const family = privateEntry.data() as PrivateRequest | undefined;
  if (!record || !family) deny();
  const parent: Actor = actor ?? { uid: family.bookingParentUid, role: 'PARENT' };
  await requireClassGuardian(tx, parent, family);
  const student = await tx.get(getFirestore().doc(`studentProfiles/${family.studentUid}`));
  if (student.get('grade') !== record.grade) deny();
  return { refs, record, family };
}

function state(record: RequestRecord) {
  return record.status === 'OPEN' && record.startsAt.toMillis() <= Date.now() ? 'EXPIRED' : record.status;
}

function requestView(id: string, record: RequestRecord) {
  return { requestId: id, status: state(record), subject: record.subject, topic: record.topic,
    language: record.language, grade: record.grade, budgetMinor: record.budgetMinor,
    startsAt: record.startsAt.toDate().toISOString(), endsAt: record.endsAt.toDate().toISOString(),
    durationMinutes: (record.endsAt.toMillis() - record.startsAt.toMillis()) / 60_000, version: record.version };
}

function proposalView(record: Proposal, request: RequestRecord) {
  const status = record.status === 'PENDING' &&
    (state(request) !== 'OPEN' || record.version !== request.version) ? 'REJECTED' : record.status;
  return { requestId: record.requestId, applicationId: record.tutorUid, tutorName: record.tutorName,
    startsAt: record.startsAt.toDate().toISOString(), endsAt: record.endsAt.toDate().toISOString(),
    hourlyRateMinor: record.hourlyRateMinor, intro: record.intro, plan: record.plan, status };
}

async function optionalPermission<T>(read: () => Promise<T>) {
  try { return await read(); } catch (error) {
    if (error instanceof HttpsError && error.code === 'permission-denied') return null;
    throw error;
  }
}

export const getRequestOptions = onCall(options, async request => {
  await classroomActor(request);
  return { topics, languages };
});

export const publishRequest = onCall(options, async request => {
  const parent = await classroomActor(request, 'PARENT');
  const input = dataFields(request.data);
  const id = identifier(input.requestId);
  const studentUid = identifier(input.studentUid);
  const fields = parsedRequest(input);
  const db = getFirestore();
  const refs = getRefs(id);
  return db.runTransaction(async tx => {
    const family = { bookingParentUid: parent.uid, studentUid };
    await requireClassGuardian(tx, parent, family);
    const [existing, privateEntry, student] = await tx.getAll(refs.request, refs.private, db.doc(`studentProfiles/${studentUid}`));
    if (existing.exists) {
      if (privateEntry.get('bookingParentUid') !== parent.uid) deny();
      const record = existing.data() as RequestRecord;
      if (privateEntry.get('studentUid') !== studentUid || JSON.stringify(parsedRequestInput(record)) !== JSON.stringify(parsedRequestInput(fields))) {
        throw new HttpsError('already-exists', 'This request ID is already in use.');
      }
      return requestView(id, record);
    }
    if (fields.startsAt.toMillis() <= Date.now()) precondition('Choose a future request time.');
    const grade = student.get('grade');
    if (!Number.isInteger(grade) || grade < 1 || grade > 11) precondition('The linked student grade is unavailable.');
    const record: RequestRecord = { ...fields, grade, status: 'OPEN', version: 1 };
    tx.create(refs.request, record);
    tx.create(refs.private, { ...family, createdAt: Timestamp.now() });
    return requestView(id, record);
  });
});

function parsedRequestInput(record: ReturnType<typeof parsedRequest>) {
  return [record.subject, record.topic, record.language, record.budgetMinor, record.startsAt.toMillis(), record.endsAt.toMillis()];
}

export const updateRequest = onCall(options, async request => {
  const parent = await classroomActor(request, 'PARENT');
  const input = dataFields(request.data);
  const id = identifier(input.requestId);
  const action = input.action;
  if (action !== 'EDIT' && action !== 'CLOSE' && action !== 'CANCEL') {
    throw new HttpsError('invalid-argument', 'Choose a request action.');
  }
  const fields = action === 'EDIT' ? parsedRequest(input) : undefined;
  return getFirestore().runTransaction(async tx => {
    const { refs, record } = await readLinkedRequest(tx, id, parent);
    const next = action === 'CLOSE' ? 'CLOSED' : action === 'CANCEL' ? 'CANCELLED' : 'OPEN';
    if (action !== 'EDIT' && record.status === next) return requestView(id, record);
    if (state(record) !== 'OPEN') precondition('Only open requests can be changed.');
    if (fields && fields.startsAt.toMillis() <= Date.now()) precondition('Choose a future request time.');
    if (fields && JSON.stringify(parsedRequestInput(record)) === JSON.stringify(parsedRequestInput(fields))) return requestView(id, record);
    if (fields && input.version !== record.version) precondition('Refresh the tutoring request before editing.');
    const updated = { ...record, ...fields, status: next as Status, version: record.version + 1 };
    tx.set(refs.request, updated);
    return requestView(id, updated);
  });
});

async function requestPage(tx: Transaction, query: Query, marker: DocumentSnapshot | undefined) {
  return tx.get((marker ? query.startAfter(marker) : query).limit(pageSize + 1));
}

export const browseOpenRequests = onCall(options, async request => {
  const tutor = await classroomActor(request, 'TUTOR');
  const { cursor } = dataFields(request.data);
  const db = getFirestore();
  return db.runTransaction(async tx => {
    await requireTutor(tx, tutor);
    const marker = cursor === undefined ? undefined : await tx.get(getRefs(identifier(cursor)).request);
    if (marker && !marker.exists) throw new HttpsError('invalid-argument', 'Request page unavailable.');
    const page = await requestPage(tx, db.collection('requests').where('status', '==', 'OPEN')
      .where('startsAt', '>', Timestamp.now()).orderBy('startsAt'), marker);
    const docs = page.docs.slice(0, pageSize);
    const requests = await Promise.all(docs.map(doc => optionalPermission(async () => {
      const { record, refs } = await readLinkedRequest(tx, doc.id);
      const own = (await tx.get(refs.applications.doc(tutor.uid))).data() as Proposal | undefined;
      return { ...requestView(doc.id, record), ownApplication: own ? proposalView(own, record) : null };
    })));
    return { requests: requests.filter(item => item !== null), nextCursor: page.size > pageSize ? docs.at(-1)!.id : null };
  });
});

export const listOwnRequests = onCall(options, async request => {
  const parent = await classroomActor(request, 'PARENT');
  const { cursor } = dataFields(request.data);
  const db = getFirestore();
  return db.runTransaction(async tx => {
    const marker = cursor === undefined ? undefined : await tx.get(getRefs(identifier(cursor)).private);
    if (marker && marker.get('bookingParentUid') !== parent.uid) deny();
    const page = await requestPage(tx, db.collection('requestPrivate').where('bookingParentUid', '==', parent.uid)
      .orderBy('createdAt', 'desc'), marker);
    const docs = page.docs.slice(0, pageSize);
    const requests = await Promise.all(docs.map(doc => optionalPermission(async () => {
      const { record, family } = await readLinkedRequest(tx, doc.id, parent);
      return { ...requestView(doc.id, record), studentUid: family.studentUid, bookingId: record.bookingId ?? null };
    })));
    return { requests: requests.filter(item => item !== null), nextCursor: page.size > pageSize ? docs.at(-1)!.id : null };
  });
});

function note(value: unknown) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (value !== undefined && typeof value !== 'string' || text.length > 400 ||
      /@|https?:\/\/|www\.|(?:\d[\s()+.-]*){7,}/i.test(text)) {
    throw new HttpsError('invalid-argument', 'Use up to 400 characters without contact details.');
  }
  return text;
}

export const applyToRequest = onCall(options, async request => {
  const tutor = await classroomActor(request, 'TUTOR');
  const input = dataFields(request.data);
  const id = identifier(input.requestId);
  const { hourlyRateMinor } = input;
  const intro = note(input.intro);
  const plan = note(input.plan);
  if (typeof hourlyRateMinor !== 'number' || !Number.isSafeInteger(hourlyRateMinor) || hourlyRateMinor < 1) {
    throw new HttpsError('invalid-argument', 'Provide a positive hourly rate in LKR minor units.');
  }
  return getFirestore().runTransaction(async tx => {
    const tutorName = await requireTutor(tx, tutor);
    const { refs, record } = await readLinkedRequest(tx, id);
    if (state(record) !== 'OPEN' || input.version !== record.version) precondition('Refresh the tutoring request before applying.');
    const { startsAt, endsAt } = validateTime(input.startsAt, requestView(id, record).durationMinutes);
    if (startsAt.toMillis() <= Date.now() || (record.budgetMinor !== null && hourlyRateMinor > record.budgetMinor)) {
      precondition('Choose a future time and a rate within the posted budget.');
    }
    const ref = refs.applications.doc(tutor.uid);
    const current = (await tx.get(ref)).data() as Proposal | undefined;
    const proposal: Proposal = { requestId: id, tutorUid: tutor.uid, tutorName, startsAt, endsAt, hourlyRateMinor, intro, plan,
      version: record.version, status: 'PENDING', updatedAt: Timestamp.now() };
    if (current?.status === 'PENDING' && current.version === record.version) {
      if (current.hourlyRateMinor === proposal.hourlyRateMinor && current.startsAt.toMillis() === startsAt.toMillis() &&
          current.intro === intro && current.plan === plan) return proposalView(current, record);
      throw new HttpsError('already-exists', 'Withdraw your proposal before submitting changes.');
    }
    tx.set(ref, proposal);
    return proposalView(proposal, record);
  });
});

export const withdrawRequestApplication = onCall(options, async request => {
  const tutor = await classroomActor(request, 'TUTOR');
  const id = identifier(dataFields(request.data).requestId);
  return getFirestore().runTransaction(async tx => {
    await requireTutor(tx, tutor);
    const { refs, record } = await readLinkedRequest(tx, id);
    const ref = refs.applications.doc(tutor.uid);
    const current = (await tx.get(ref)).data() as Proposal | undefined;
    if (!current) deny();
    if (current.status === 'WITHDRAWN') return proposalView(current, record);
    if (proposalView(current, record).status !== 'PENDING') precondition('This proposal is no longer pending.');
    tx.update(ref, { status: 'WITHDRAWN', updatedAt: Timestamp.now() });
    return proposalView({ ...current, status: 'WITHDRAWN' }, record);
  });
});

export const listRequestApplications = onCall(options, async request => {
  const parent = await classroomActor(request, 'PARENT');
  const input = dataFields(request.data);
  const id = identifier(input.requestId);
  return getFirestore().runTransaction(async tx => {
    const { refs, record } = await readLinkedRequest(tx, id, parent);
    const marker = input.cursor === undefined ? undefined : await tx.get(refs.applications.doc(identifier(input.cursor)));
    if (marker && !marker.exists) throw new HttpsError('invalid-argument', 'Application page unavailable.');
    const page = await requestPage(tx, refs.applications.orderBy('updatedAt', 'desc'), marker);
    const docs = page.docs.slice(0, pageSize);
    return { applications: docs.map(doc => proposalView(doc.data() as Proposal, record)),
      nextCursor: page.size > pageSize ? docs.at(-1)!.id : null };
  });
});

export const listOwnRequestApplications = onCall(options, async request => {
  const tutor = await classroomActor(request, 'TUTOR');
  const { cursor } = dataFields(request.data);
  const db = getFirestore();
  return db.runTransaction(async tx => {
    await requireTutor(tx, tutor);
    const marker = cursor === undefined ? undefined : await tx.get(getRefs(identifier(cursor)).applications.doc(tutor.uid));
    if (marker && !marker.exists) throw new HttpsError('invalid-argument', 'Application page unavailable.');
    const page = await requestPage(tx, db.collectionGroup('applications').where('tutorUid', '==', tutor.uid)
      .orderBy('updatedAt', 'desc'), marker);
    const docs = page.docs.slice(0, pageSize);
    const applications = await Promise.all(docs.map(doc => optionalPermission(async () => {
      const proposal = doc.data() as Proposal;
      const { record } = await readLinkedRequest(tx, proposal.requestId);
      return { ...proposalView(proposal, record), subject: record.subject, topic: record.topic };
    })));
    return { applications: applications.filter(item => item !== null), nextCursor: page.size > pageSize
      ? (docs.at(-1)!.data() as Proposal).requestId : null };
  });
});

export const acceptRequestApplication = onCall(options, async request => {
  const parent = await classroomActor(request, 'PARENT');
  const input = dataFields(request.data);
  const id = identifier(input.requestId);
  const tutorUid = identifier(input.applicationId);
  const bookingId = createHash('sha256').update(`request:${id}`).digest('hex');
  const db = getFirestore();
  return db.runTransaction(async tx => {
    const { refs, record, family } = await readLinkedRequest(tx, id, parent);
    if (record.status === 'MATCHED' && record.selectedTutorUid === tutorUid && record.bookingId === bookingId) {
      return { requestId: id, bookingId };
    }
    if (state(record) !== 'OPEN' || input.version !== record.version) precondition('This request is no longer open for selection.');
    const tutorName = await requireTutor(tx, { uid: tutorUid, role: 'TUTOR' });
    const application = refs.applications.doc(tutorUid);
    const proposal = (await tx.get(application)).data() as Proposal | undefined;
    if (!proposal || proposal.version !== record.version || proposal.status !== 'PENDING' ||
        proposal.startsAt.toMillis() <= Date.now()) precondition('This application is no longer available.');
    if (input.hourlyRateMinor !== proposal.hourlyRateMinor || input.startsAt !== proposal.startsAt.toDate().toISOString() ||
        input.endsAt !== proposal.endsAt.toDate().toISOString()) precondition('Review the proposed time and rate again.');
    const link = await tx.get(db.doc(`guardianLinks/${family.studentUid}`));
    if (link.get('permissions.approveBookings') !== true) deny();
    const booking: Booking = {
      studentUid: family.studentUid, bookingParentUid: parent.uid, tutorUid, tutorName, requestId: id,
      subject: record.subject, grade: record.grade, hourlyRateMinor: proposal.hourlyRateMinor, currency: 'LKR',
      startsAt: proposal.startsAt, endsAt: proposal.endsAt, status: 'ACCEPTED', createdAt: Timestamp.now(),
    };
    tx.create(db.doc(`bookings/${bookingId}`), { ...booking, parentApproved: false, paymentRequired: false });
    tx.update(refs.request, { status: 'MATCHED', selectedTutorUid: tutorUid, bookingId });
    tx.update(application, { status: 'ACCEPTED', updatedAt: Timestamp.now() });
    return { requestId: id, bookingId };
  });
});
