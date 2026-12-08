import { createHash, randomBytes } from 'node:crypto';
import { FieldValue, getFirestore, Timestamp, type Transaction } from 'firebase-admin/firestore';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https';
import { requireActiveAccount, requireDemoEmulator } from './accounts';
import { cleanLiveKitRoom, queueLiveKitCleanup } from './classroom/livekit';

const invitationLifetimeMs = 15 * 60 * 1000;
const options = { maxInstances: 3 };
type Actor = Awaited<ReturnType<typeof requireActiveAccount>>;
type FamilyRole = 'PARENT' | 'STUDENT';

async function familyAccount(request: CallableRequest<unknown>, ...roles: FamilyRole[]) {
  requireDemoEmulator();
  const actor = await requireActiveAccount(request);
  if (!roles.some(role => role === actor.role)) {
    throw new HttpsError('permission-denied', 'This account cannot perform this action.');
  }
  return actor;
}

function input(data: unknown) {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new HttpsError('invalid-argument', 'Provide valid input.');
  }
  return data as Record<string, unknown>;
}

function studentId(data: Record<string, unknown>) {
  const { studentUid } = data;
  if (typeof studentUid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(studentUid)) {
    throw new HttpsError('invalid-argument', 'Provide a valid student account ID.');
  }
  return studentUid;
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function familyRefs(studentUid: string) {
  const db = getFirestore();
  return {
    approval: db.doc(`guardianApprovals/${studentUid}`),
    link: db.doc(`guardianLinks/${studentUid}`),
    profile: db.doc(`studentProfiles/${studentUid}`),
    student: db.doc(`users/${studentUid}`),
  };
}

function inviteRef(hash: string) {
  return getFirestore().doc(`guardianInvitations/${hash}`);
}

async function requireCurrentActor(tx: Transaction, actor: Actor) {
  const account = (await tx.get(getFirestore().doc(`users/${actor.uid}`))).data();
  if (account?.role !== actor.role || account.status !== 'ACTIVE') {
    throw new HttpsError('permission-denied', 'This account cannot access Learnify.');
  }
}

async function requireApprovedFamily(tx: Transaction, parentUid: string, studentUid: string) {
  const refs = familyRefs(studentUid);
  const [approval, student] = await tx.getAll(refs.approval, refs.student);
  if (approval.get('status') !== 'VERIFIED' || approval.get('parentUid') !== parentUid ||
      student.get('role') !== 'STUDENT' || student.get('status') !== 'ACTIVE') {
    throw new HttpsError('permission-denied', 'This guardian relationship is unavailable.');
  }
}

function audit(tx: Transaction, action: string, actorUid: string, studentUid: string) {
  tx.create(getFirestore().collection('auditLogs').doc(), {
    action, actorUid, studentUid, createdAt: FieldValue.serverTimestamp(),
  });
}

export const createChildProfile = onCall(options, async request => {
  const parent = await familyAccount(request, 'PARENT');
  const data = input(request.data);
  const studentUid = studentId(data);
  const displayName = typeof data.displayName === 'string' ? data.displayName.trim() : '';
  const { grade, language } = data;
  if (!displayName || displayName.length > 60 || typeof grade !== 'number' || !Number.isInteger(grade) ||
      grade < 1 || grade > 11 || (language !== 'Sinhala' && language !== 'Tamil' && language !== 'English') ||
      data.acceptsGuardianResponsibilities !== true) {
    throw new HttpsError('invalid-argument', 'Provide a display name, grade, language and guardian acceptance.');
  }

  const refs = familyRefs(studentUid);
  return getFirestore().runTransaction(async tx => {
    await requireCurrentActor(tx, parent);
    await requireApprovedFamily(tx, parent.uid, studentUid);
    const [profile, link] = await tx.getAll(refs.profile, refs.link);
    if (profile.exists || link.exists) throw new HttpsError('already-exists', 'A child profile already exists.');
    tx.create(refs.profile, { displayName, grade, language, createdAt: FieldValue.serverTimestamp() });
    tx.create(refs.link, {
      parentUid: parent.uid, studentUid, status: 'PENDING',
      permissions: { approveBookings: true },
      responsibilitiesAcceptedAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
    });
    audit(tx, 'child-profile-created', parent.uid, studentUid);
    return { studentUid, status: 'PENDING' };
  });
});

export const createChildInvitation = onCall(options, async request => {
  const parent = await familyAccount(request, 'PARENT');
  const studentUid = studentId(input(request.data));
  const refs = familyRefs(studentUid);
  const token = randomBytes(32).toString('base64url');
  const hash = digest(token);

  return getFirestore().runTransaction(async tx => {
    await requireCurrentActor(tx, parent);
    await requireApprovedFamily(tx, parent.uid, studentUid);
    const link = (await tx.get(refs.link)).data();
    if (!link || link.parentUid !== parent.uid || link.status !== 'PENDING') {
      throw new HttpsError('failed-precondition', 'A pending child profile is required.');
    }
    const now = Timestamp.now();
    if (link.invitationExpiresAt instanceof Timestamp && link.invitationExpiresAt.toMillis() > now.toMillis()) {
      throw new HttpsError('already-exists', 'An invitation is already outstanding.');
    }
    const expiresAt = Timestamp.fromMillis(now.toMillis() + invitationLifetimeMs);
    tx.create(inviteRef(hash), { parentUid: parent.uid, studentUid, expiresAt, status: 'PENDING' });
    tx.update(refs.link, { invitationHash: hash, invitationExpiresAt: expiresAt });
    audit(tx, 'guardian-invitation-created', parent.uid, studentUid);
    return { token, expiresAt: expiresAt.toDate().toISOString() };
  });
});

export const redeemChildInvitation = onCall(options, async request => {
  const student = await familyAccount(request, 'STUDENT');
  const { token } = input(request.data);
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new HttpsError('invalid-argument', 'Provide a valid invitation token.');
  }

  const hash = digest(token);
  const invitationRef = inviteRef(hash);
  const refs = familyRefs(student.uid);
  return getFirestore().runTransaction(async tx => {
    await requireCurrentActor(tx, student);
    const [invitationDoc, linkDoc] = await tx.getAll(invitationRef, refs.link);
    const invitation = invitationDoc.data();
    const link = linkDoc.data();
    if (!invitation || !link || invitation.studentUid !== student.uid || invitation.parentUid !== link.parentUid ||
        invitation.status !== 'PENDING' || link.status !== 'PENDING' || link.invitationHash !== hash ||
        !(invitation.expiresAt instanceof Timestamp) || invitation.expiresAt.toMillis() <= Timestamp.now().toMillis()) {
      throw new HttpsError('permission-denied', 'This invitation is unavailable.');
    }
    await requireApprovedFamily(tx, link.parentUid, student.uid);
    const parent = await tx.get(getFirestore().doc(`users/${link.parentUid}`));
    if (parent.get('role') !== 'PARENT' || parent.get('status') !== 'ACTIVE') {
      throw new HttpsError('permission-denied', 'This invitation is unavailable.');
    }
    tx.update(invitationRef, { status: 'REDEEMED', redeemedAt: FieldValue.serverTimestamp() });
    tx.update(refs.link, {
      status: 'ACTIVE', verifiedAt: FieldValue.serverTimestamp(),
      invitationHash: FieldValue.delete(), invitationExpiresAt: FieldValue.delete(),
    });
    audit(tx, 'guardian-link-activated', student.uid, student.uid);
    return { studentUid: student.uid, status: 'ACTIVE' };
  });
});

export const revokeGuardianLink = onCall(options, async request => {
  const parent = await familyAccount(request, 'PARENT');
  const studentUid = studentId(input(request.data));
  const refs = familyRefs(studentUid);
  const cleanupId = `guardian_${studentUid}_${parent.uid}`;
  const result = await getFirestore().runTransaction(async tx => {
    await requireCurrentActor(tx, parent);
    const link = (await tx.get(refs.link)).data();
    if (!link || link.parentUid !== parent.uid) {
      throw new HttpsError('permission-denied', 'This guardian relationship is unavailable.');
    }
    if (link.status !== 'REVOKED') {
      const presence = await tx.get(getFirestore().doc(`classPresence/${parent.uid}`));
      if (presence.get('role') === 'PARENT' && presence.get('studentUid') === studentUid) {
        const classroom = await tx.get(getFirestore().doc(`classes/${presence.get('classId')}`));
        if (classroom.get('mediaDiagnostic') === true && classroom.get('status') === 'LIVE') {
          queueLiveKitCleanup(tx, cleanupId, classroom.get('roomName'), parent.uid);
        }
        tx.delete(presence.ref);
      }
      if (typeof link.invitationHash === 'string') {
        tx.update(inviteRef(link.invitationHash), { status: 'REVOKED', revokedAt: FieldValue.serverTimestamp() });
      }
      tx.update(refs.link, {
        status: 'REVOKED', revokedAt: FieldValue.serverTimestamp(),
        invitationHash: FieldValue.delete(), invitationExpiresAt: FieldValue.delete(),
      });
      audit(tx, 'guardian-link-revoked', parent.uid, studentUid);
    }
    return { studentUid, status: 'REVOKED' };
  });
  await cleanLiveKitRoom(cleanupId);
  return result;
});

export const listLinkedChildren = onCall(options, async request => {
  const parent = await familyAccount(request, 'PARENT');
  const db = getFirestore();
  return db.runTransaction(async tx => {
    await requireCurrentActor(tx, parent);
    const links = await tx.get(db.collection('guardianLinks').where('parentUid', '==', parent.uid));
    const children = await Promise.all(links.docs.filter(doc => doc.get('status') === 'ACTIVE' || doc.get('status') === 'PENDING').map(async doc => {
      const refs = familyRefs(doc.id);
      const [approval, account, profile] = await tx.getAll(refs.approval, refs.student, refs.profile);
      if (approval.get('status') !== 'VERIFIED' || approval.get('parentUid') !== parent.uid ||
          account.get('status') !== 'ACTIVE' || account.get('role') !== 'STUDENT' || !profile.exists) return null;
      return { studentUid: doc.id, status: doc.get('status'), ...profileView(profile.data()) };
    }));
    return { children: children.filter(child => child !== null) };
  });
});

function profileView(profile: FirebaseFirestore.DocumentData | undefined) {
  return { displayName: profile?.displayName, grade: profile?.grade, language: profile?.language };
}

export const getLinkedStudentProfile = onCall(options, async request => {
  const actor = await familyAccount(request, 'PARENT', 'STUDENT');
  const studentUid = studentId(input(request.data));
  const refs = familyRefs(studentUid);
  return getFirestore().runTransaction(async tx => {
    await requireCurrentActor(tx, actor);
    const [linkDoc, profile] = await tx.getAll(refs.link, refs.profile);
    const link = linkDoc.data();
    if (!link || link.status !== 'ACTIVE' || !profile.exists ||
        (actor.role === 'PARENT' ? actor.uid !== link.parentUid : actor.uid !== studentUid)) {
      throw new HttpsError('permission-denied', 'This guardian relationship is unavailable.');
    }
    await requireApprovedFamily(tx, link.parentUid, studentUid);
    const parent = await tx.get(getFirestore().doc(`users/${link.parentUid}`));
    if (parent.get('role') !== 'PARENT' || parent.get('status') !== 'ACTIVE') {
      throw new HttpsError('permission-denied', 'This guardian relationship is unavailable.');
    }
    return { studentUid, ...profileView(profile.data()) };
  });
});
