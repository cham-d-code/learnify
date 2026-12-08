import { FieldValue, getFirestore, type Transaction } from 'firebase-admin/firestore';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https';
import { requireActiveAccount, requireDemoEmulator } from './accounts';

const options = { maxInstances: 3 };
type Actor = Awaited<ReturnType<typeof requireActiveAccount>>;
const reasons = ['IDENTITY_INCOMPLETE', 'QUALIFICATIONS_INCOMPLETE', 'PROFILE_NEEDS_CORRECTION'] as const;

async function account(request: CallableRequest<unknown>, role?: Actor['role']) {
  requireDemoEmulator();
  const actor = await requireActiveAccount(request);
  if (role && actor.role !== role) {
    throw new HttpsError('permission-denied', 'This account cannot perform this action.');
  }
  return actor;
}

function readTutorUid(data: unknown) {
  const tutorUid = (data as { tutorUid?: unknown } | null)?.tutorUid;
  if (typeof tutorUid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(tutorUid)) {
    throw new HttpsError('invalid-argument', 'Provide a valid tutor account ID.');
  }
  return tutorUid;
}

function refs(tutorUid: string) {
  const db = getFirestore();
  return {
    account: db.doc(`users/${tutorUid}`),
    identity: db.doc(`tutorIdentity/${tutorUid}`),
    candidate: db.doc(`tutorProfileCandidates/${tutorUid}`),
    verification: db.doc(`tutorVerification/${tutorUid}`),
    profile: db.doc(`tutorProfiles/${tutorUid}`),
    pendingPhoto: db.doc(`tutorPendingPhotos/${tutorUid}`),
    approvedPhoto: db.doc(`tutorApprovedPhotos/${tutorUid}`),
  };
}

async function requireCurrent(tx: Transaction, actor: Actor, reviewer = false) {
  const user = (await tx.get(refs(actor.uid).account)).data();
  if (!user || user.status !== 'ACTIVE' || user.role !== actor.role ||
      (reviewer && user.permissions?.identityReview !== true)) {
    throw new HttpsError('permission-denied', 'This account cannot perform this action.');
  }
}

function audit(tx: Transaction, action: string, actorUid: string, tutorUid: string) {
  tx.create(getFirestore().collection('auditLogs').doc(), {
    action, actorUid, tutorUid, createdAt: FieldValue.serverTimestamp(),
  });
}

function publicFields(candidate: FirebaseFirestore.DocumentData) {
  return {
    displayName: candidate.displayName,
    bio: candidate.bio,
    qualificationSummary: candidate.qualificationSummary,
    highestAcademicLevel: candidate.highestAcademicLevel,
    subjects: candidate.subjects,
    grades: candidate.grades,
    languages: candidate.languages,
  };
}

export const getTutorVerificationStatus = onCall(options, async request => {
  const tutor = await account(request, 'TUTOR');
  return getFirestore().runTransaction(async tx => {
    await requireCurrent(tx, tutor);
    const verification = await tx.get(refs(tutor.uid).verification);
    const status = verification.get('status') ?? 'DRAFT';
    return status === 'REJECTED' ? { status, reason: verification.get('reason') } : { status };
  });
});

export const submitTutorVerification = onCall(options, async request => {
  const tutor = await account(request, 'TUTOR');
  if (!request.data || typeof request.data !== 'object' || Array.isArray(request.data) ||
      Object.keys(request.data).length !== 0) {
    throw new HttpsError('invalid-argument', 'Only a pre-seeded sample application can be submitted.');
  }
  const documents = refs(tutor.uid);
  return getFirestore().runTransaction(async tx => {
    await requireCurrent(tx, tutor);
    const [verification, identity, candidate] = await tx.getAll(documents.verification, documents.identity, documents.candidate);
    const status = verification.get('status') ?? 'DRAFT';
    if (status === 'SUBMITTED') return { status };
    if (status !== 'DRAFT' && status !== 'REJECTED') {
      throw new HttpsError('failed-precondition', 'This application cannot be submitted in its current state.');
    }
    if (identity.get('synthetic') !== true || candidate.get('synthetic') !== true) {
      throw new HttpsError('failed-precondition', 'A synthetic tutor application is required.');
    }
    if (candidate.get('photoRequired') === true) {
      throw new HttpsError('failed-precondition', 'Submit the application using the camera flow.');
    }
    tx.set(documents.verification, { status: 'SUBMITTED', submittedAt: FieldValue.serverTimestamp() });
    audit(tx, 'tutor-verification-submitted', tutor.uid, tutor.uid);
    return { status: 'SUBMITTED' };
  });
});

export const readTutorVerification = onCall(options, async request => {
  const reviewer = await account(request, 'ADMIN');
  const tutorUid = readTutorUid(request.data);
  const documents = refs(tutorUid);
  return getFirestore().runTransaction(async tx => {
    await requireCurrent(tx, reviewer, true);
    const [verification, identity, candidate, photo] = await tx.getAll(documents.verification, documents.identity, documents.candidate, documents.pendingPhoto);
    const status = verification.get('status');
    if ((status !== 'SUBMITTED' && status !== 'UNDER_REVIEW') ||
        identity.get('synthetic') !== true || candidate.get('synthetic') !== true) {
      throw new HttpsError('not-found', 'This application is unavailable for review.');
    }
    if (status === 'SUBMITTED') {
      tx.update(documents.verification, { status: 'UNDER_REVIEW', reviewStartedAt: FieldValue.serverTimestamp() });
    }
    audit(tx, 'tutor-identity-read', reviewer.uid, tutorUid);
    return {
      status: 'UNDER_REVIEW',
      identity: {
        legalName: identity.get('legalName'),
        nic: identity.get('nic'),
        mobile: identity.get('mobile'),
        qualifications: identity.get('qualifications'),
      },
      candidate: publicFields(candidate.data()!),
      ...(photo.exists && { photoJpeg: Buffer.from(photo.get('jpeg')).toString('base64') }),
    };
  });
});

export const reviewTutor = onCall(options, async request => {
  const reviewer = await account(request, 'ADMIN');
  const tutorUid = readTutorUid(request.data);
  const { decision, reason } = request.data as { decision?: unknown; reason?: unknown };
  if (decision !== 'APPROVED' && decision !== 'REJECTED' && decision !== 'SUSPENDED') {
    throw new HttpsError('invalid-argument', 'Choose a review decision.');
  }
  if (decision === 'REJECTED' && !reasons.some(value => value === reason)) {
    throw new HttpsError('invalid-argument', 'Choose a rejection reason.');
  }
  const documents = refs(tutorUid);
  return getFirestore().runTransaction(async tx => {
    await requireCurrent(tx, reviewer, true);
    const [verification, identity, candidate, tutor, photo] = await tx.getAll(
      documents.verification, documents.identity, documents.candidate, documents.account, documents.pendingPhoto,
    );
    const status = verification.get('status');
    if (status === decision && verification.get('reviewedBy') === reviewer.uid) return { status };
    if (status !== (decision === 'SUSPENDED' ? 'APPROVED' : 'UNDER_REVIEW') ||
        identity.get('synthetic') !== true || candidate.get('synthetic') !== true ||
        tutor.get('role') !== 'TUTOR' || tutor.get('status') !== 'ACTIVE') {
      throw new HttpsError('failed-precondition', 'This application cannot receive that decision.');
    }
    if (decision === 'APPROVED' && (verification.get('photoPending') === true || candidate.get('photoRequired') === true) && !photo.exists) {
      throw new HttpsError('failed-precondition', 'The submitted photo is unavailable.');
    }
    tx.update(documents.verification, {
      photoPending: FieldValue.delete(),
      status: decision, reviewedBy: reviewer.uid, reviewedAt: FieldValue.serverTimestamp(),
      ...(decision === 'REJECTED' && { reason }),
    });
    if (decision === 'APPROVED') {
      tx.set(documents.profile, { ...publicFields(candidate.data()!), verified: true });
      if (photo.exists) tx.set(documents.approvedPhoto, { jpeg: photo.get('jpeg') });
    } else {
      tx.delete(documents.profile);
      tx.delete(documents.approvedPhoto);
    }
    if (photo.exists) tx.delete(documents.pendingPhoto);
    audit(tx, `tutor-verification-${decision.toLowerCase()}`, reviewer.uid, tutorUid);
    return { status: decision };
  });
});

export const getApprovedTutorProfile = onCall(options, async request => {
  const viewer = await account(request);
  const tutorUid = readTutorUid(request.data);
  const documents = refs(tutorUid);
  return getFirestore().runTransaction(async tx => {
    await requireCurrent(tx, viewer);
    const [verification, profile, tutor, photo] = await tx.getAll(documents.verification, documents.profile, documents.account, documents.approvedPhoto);
    if (verification.get('status') !== 'APPROVED' || !profile.exists ||
        tutor.get('role') !== 'TUTOR' || tutor.get('status') !== 'ACTIVE') {
      throw new HttpsError('not-found', 'This tutor profile is unavailable.');
    }
    return {
      ...publicFields(profile.data()!), verified: true,
      ...(photo.exists && { photoJpeg: Buffer.from(photo.get('jpeg')).toString('base64') }),
    };
  });
});
