const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { before, after, test } = require('node:test');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getStorage } = require('firebase-admin/storage');

const projectId = 'demo-learnify-test';
assert.equal(process.env.GCLOUD_PROJECT, projectId, 'Run tests in the isolated test project.');
const localHosts = [
  process.env.FIREBASE_AUTH_EMULATOR_HOST,
  process.env.FIRESTORE_EMULATOR_HOST,
  process.env.FIREBASE_STORAGE_EMULATOR_HOST,
];
assert.ok(localHosts.every(host => /^127\.0\.0\.1:\d+$/.test(host ?? '')), 'These tests require local Firebase emulators.');

const bucketName = `${projectId}.appspot.com`;
const app = initializeApp({ projectId, storageBucket: bucketName });
const auth = getAuth(app);
const firestore = getFirestore(app);
const password = 'Local-fixture-password-123';
const tokens = {};
const objectPath = 'recordings/private-sample.txt';

async function authRequest(path, data) {
  const response = await fetch(`http://${localHosts[0]}/${path}`, data === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body.error ?? {}));
  return body;
}

async function createAccount(id, { role, claim = role, verified = true, status = 'ACTIVE', phoneNumber, permissions } = {}) {
  const email = `${id}@example.test`;
  await auth.createUser({
    uid: id, email, password, emailVerified: verified,
    ...(phoneNumber && { multiFactor: { enrolledFactors: [{ factorId: 'phone', phoneNumber }] } }),
  });
  if (claim) await auth.setCustomUserClaims(id, { role: claim });
  if (role) await firestore.doc(`users/${id}`).set({ role, status, ...(permissions && { permissions }), createdAt: FieldValue.serverTimestamp() });
  const account = await authRequest('identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key', {
    email, password, returnSecureToken: true,
  });
  if (!phoneNumber) {
    tokens[id] = account.idToken;
    return;
  }
  const { mfaPendingCredential, mfaInfo } = account;
  const challenge = await authRequest('identitytoolkit.googleapis.com/v2/accounts/mfaSignIn:start?key=demo-key', {
    mfaPendingCredential, mfaEnrollmentId: mfaInfo[0].mfaEnrollmentId, phoneSignInInfo: {},
  });
  const { sessionInfo } = challenge.phoneResponseInfo;
  const { verificationCodes } = await authRequest(`emulator/v1/projects/${projectId}/verificationCodes`);
  const { code } = verificationCodes.find(entry => entry.phoneNumber === phoneNumber);
  const complete = await authRequest('identitytoolkit.googleapis.com/v2/accounts/mfaSignIn:finalize?key=demo-key', {
    mfaPendingCredential, phoneVerificationInfo: { sessionInfo, code },
  });
  assert.ok(complete.idToken);
  tokens[id] = complete.idToken;
}

function headers(token) {
  return { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };
}

let functionsHost;

async function call(name, token, data = {}) {
  const response = await fetch(`http://${functionsHost}/${projectId}/us-central1/${name}`, {
    method: 'POST', headers: headers(token), body: JSON.stringify({ data }),
  });
  return { status: response.status, body: await response.json() };
}

const getAccount = (token, data) => call('getCurrentAccount', token, data);

before(async () => {
  const hub = process.env.FIREBASE_EMULATOR_HUB;
  assert.match(hub ?? '', /^127\.0\.0\.1:\d+$/);
  const { functions } = await (await fetch(`http://${hub}/emulators`)).json();
  functionsHost = `${functions.host}:${functions.port}`;
  assert.match(functionsHost, /^127\.0\.0\.1:\d+$/);
  await createAccount('parent', { role: 'PARENT' });
  await createAccount('student', { role: 'STUDENT' });
  await createAccount('tutor', { role: 'TUTOR' });
  await createAccount('staff', { role: 'ADMIN' });
  await createAccount('unverified', { role: 'PARENT', verified: false });
  await createAccount('unprovisioned');
  await firestore.doc('studentProfiles/student').set({ grade: 10 });
  await getStorage(app).bucket().file(objectPath).save('Synthetic recording fixture');
});

after(async () => deleteApp(app));

test('verified, active accounts receive only their own trusted role', async () => {
  for (const [id, role] of [['parent', 'PARENT'], ['student', 'STUDENT'], ['tutor', 'TUTOR']]) {
    const { status, body } = await getAccount(tokens[id], { uid: 'staff', role: 'ADMIN' });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.result, { uid: id, role });
  }
});

test('guests, unverified and unprovisioned accounts, and staff without MFA are rejected', async () => {
  assert.equal((await getAccount()).status, 401);
  assert.equal((await getAccount('invalid-token')).status, 401);
  for (const id of ['unverified', 'unprovisioned', 'staff']) {
    assert.equal((await getAccount(tokens[id])).status, 403);
  }
});

test('an existing token cannot override a suspended account or role change', async () => {
  const account = firestore.doc('users/parent');
  try {
    await account.update({ status: 'SUSPENDED' });
    assert.equal((await getAccount(tokens.parent)).status, 403);
    await account.update({ status: 'ACTIVE', role: 'STUDENT' });
    assert.equal((await getAccount(tokens.parent)).status, 403);
  } finally {
    await account.update({ status: 'ACTIVE', role: 'PARENT' });
  }
});

test('disabling the Auth user invalidates an existing token', async () => {
  await auth.updateUser('tutor', { disabled: true });
  try {
    assert.equal((await getAccount(tokens.tutor)).status, 401);
  } finally {
    await auth.updateUser('tutor', { disabled: false });
  }
});

test('Firestore rejects direct private reads and client role changes', async () => {
  const root = `http://${localHosts[1]}/v1/projects/${projectId}/databases/(default)/documents`;
  for (const token of [undefined, tokens.parent, tokens.student, tokens.staff]) {
    const read = await fetch(`${root}/studentProfiles/student`, { headers: headers(token) });
    assert.equal(read.status, 403, await read.text());
  }
  const write = await fetch(`${root}/users/student`, {
    method: 'PATCH', headers: headers(tokens.student),
    body: JSON.stringify({ fields: { role: { stringValue: 'ADMIN' }, status: { stringValue: 'ACTIVE' } } }),
  });
  assert.equal(write.status, 403, await write.text());
  assert.equal((await firestore.doc('users/student').get()).data().role, 'STUDENT');
});

test('Storage rejects direct recording access and uploads', async () => {
  const root = `http://${localHosts[2]}/v0/b/${bucketName}/o`;
  const read = await fetch(`${root}/${encodeURIComponent(objectPath)}?alt=media`, { headers: headers(tokens.student) });
  assert.equal(read.status, 403, await read.text());
  const upload = await fetch(`${root}?name=${encodeURIComponent('recordings/unapproved.txt')}`, {
    method: 'POST', headers: { ...headers(tokens.parent), 'Content-Type': 'text/plain' }, body: 'mock recording',
  });
  assert.equal(upload.status, 403, await upload.text());
});

async function addApprovedFamily(studentUid) {
  await createAccount(studentUid, { role: 'STUDENT' });
  await firestore.doc(`guardianApprovals/${studentUid}`).set({ parentUid: 'parent', status: 'VERIFIED' });
}

function childDetails(studentUid, overrides = {}) {
  return { studentUid, displayName: 'Sample child', grade: 10, language: 'English', acceptsGuardianResponsibilities: true, ...overrides };
}

async function approvedCall(name, actorId, data) {
  const response = await call(name, tokens[actorId], data);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.result;
}

async function createInvitation(studentUid) {
  const result = await approvedCall('createChildInvitation', 'parent', { studentUid });
  const hash = createHash('sha256').update(result.token).digest('hex');
  return { ...result, hash };
}

test('guardian linking needs verified authority, acceptance, and the intended student', async () => {
  const studentUid = 'approved-child';
  await addApprovedFamily(studentUid);
  await createAccount('other-parent', { role: 'PARENT' });

  assert.equal((await call('createChildProfile', tokens['other-parent'], childDetails(studentUid))).status, 403);
  assert.equal((await call('createChildProfile', tokens.parent, childDetails('student'))).status, 403);
  assert.equal((await call('createChildProfile', tokens.parent, childDetails(studentUid, { acceptsGuardianResponsibilities: false }))).status, 400);
  assert.equal((await call('createChildProfile', tokens.parent, childDetails(studentUid, { grade: 12 }))).status, 400);
  assert.deepEqual(await approvedCall('createChildProfile', 'parent', childDetails(studentUid)), { studentUid, status: 'PENDING' });
  assert.equal((await call('createChildProfile', tokens.parent, childDetails(studentUid))).status, 409);
  assert.equal((await call('getLinkedStudentProfile', tokens[studentUid], { studentUid })).status, 403);

  const { token, expiresAt, hash } = await createInvitation(studentUid);
  assert.ok(Date.parse(expiresAt) > Date.now());
  assert.ok(Date.parse(expiresAt) <= Date.now() + 15 * 60 * 1000);
  const stored = (await firestore.doc(`guardianInvitations/${hash}`).get()).data();
  assert.equal(stored.studentUid, studentUid);
  assert.equal(stored.parentUid, 'parent');
  assert.ok(!JSON.stringify(stored).includes(token));
  assert.equal((await call('createChildInvitation', tokens.parent, { studentUid })).status, 409);
  assert.equal((await call('redeemChildInvitation', tokens.student, { token })).status, 403);
  assert.equal((await call('redeemChildInvitation', tokens.tutor, { token })).status, 403);

  const redemptions = await Promise.all([
    call('redeemChildInvitation', tokens[studentUid], { token }),
    call('redeemChildInvitation', tokens[studentUid], { token }),
  ]);
  assert.deepEqual(redemptions.map(response => response.status).sort(), [200, 403]);
  assert.equal((await call('redeemChildInvitation', tokens[studentUid], { token })).status, 403);
  assert.deepEqual(await approvedCall('listLinkedChildren', 'parent'), {
    children: [{ studentUid, status: 'ACTIVE', displayName: 'Sample child', grade: 10, language: 'English' }],
  });
  for (const actor of ['parent', studentUid]) {
    assert.deepEqual(await approvedCall('getLinkedStudentProfile', actor, { studentUid }), {
      studentUid, displayName: 'Sample child', grade: 10, language: 'English',
    });
  }
  for (const actor of ['other-parent', 'student', 'tutor']) {
    assert.equal((await call('getLinkedStudentProfile', tokens[actor], { studentUid })).status, 403);
  }
  const documentRoot = `http://${localHosts[1]}/v1/projects/${projectId}/databases/(default)/documents`;
  for (const path of [`guardianInvitations/${hash}`, `guardianApprovals/${studentUid}`, `guardianLinks/${studentUid}`]) {
    const denied = await fetch(`${documentRoot}/${path}`, { headers: headers(tokens.parent) });
    assert.equal(denied.status, 403);
  }

  await firestore.doc(`guardianApprovals/${studentUid}`).update({ status: 'WITHDRAWN' });
  assert.equal((await call('getLinkedStudentProfile', tokens.parent, { studentUid })).status, 403);
  assert.equal((await call('getLinkedStudentProfile', tokens[studentUid], { studentUid })).status, 403);
  await firestore.doc(`guardianApprovals/${studentUid}`).update({ status: 'VERIFIED' });
  assert.equal((await call('revokeGuardianLink', tokens['other-parent'], { studentUid })).status, 403);
  assert.deepEqual(await approvedCall('revokeGuardianLink', 'parent', { studentUid }), { studentUid, status: 'REVOKED' });
  assert.deepEqual(await approvedCall('revokeGuardianLink', 'parent', { studentUid }), { studentUid, status: 'REVOKED' });
  assert.equal((await call('getLinkedStudentProfile', tokens.parent, { studentUid })).status, 403);
  assert.equal((await call('getLinkedStudentProfile', tokens[studentUid], { studentUid })).status, 403);
  assert.deepEqual(await approvedCall('listLinkedChildren', 'parent'), { children: [] });
});

test('a parent can manage multiple children and expired or revoked invitations cannot be redeemed', async () => {
  const studentUid = 'pending-child';
  await addApprovedFamily(studentUid);
  await approvedCall('createChildProfile', 'parent', childDetails(studentUid));
  await addApprovedFamily('sibling');
  await approvedCall('createChildProfile', 'parent', childDetails('sibling', { displayName: 'Sample sibling', grade: 8, language: 'Tamil' }));
  const siblingInvitation = await createInvitation('sibling');
  await approvedCall('redeemChildInvitation', 'sibling', { token: siblingInvitation.token });
  const family = await approvedCall('listLinkedChildren', 'parent');
  assert.deepEqual(family.children.map(child => [child.studentUid, child.status]), [[studentUid, 'PENDING'], ['sibling', 'ACTIVE']]);

  const expired = await createInvitation(studentUid);
  const past = Timestamp.fromMillis(Date.now() - 1000);
  await firestore.doc(`guardianInvitations/${expired.hash}`).update({ expiresAt: past });
  await firestore.doc(`guardianLinks/${studentUid}`).update({ invitationExpiresAt: past });

  assert.equal((await call('redeemChildInvitation', tokens[studentUid], { token: expired.token })).status, 403);
  const replacement = await createInvitation(studentUid);
  assert.notEqual(replacement.token, expired.token);
  assert.equal((await call('redeemChildInvitation', tokens[studentUid], { token: expired.token })).status, 403);

  await approvedCall('revokeGuardianLink', 'parent', { studentUid });
  assert.equal((await call('redeemChildInvitation', tokens[studentUid], { token: replacement.token })).status, 403);
  assert.equal((await firestore.doc(`guardianInvitations/${replacement.hash}`).get()).get('status'), 'REVOKED');
  const denied = await call('createChildInvitation', tokens.parent, { studentUid });
  assert.equal(denied.body.error.status, 'FAILED_PRECONDITION');
  assert.deepEqual((await approvedCall('listLinkedChildren', 'parent')).children.map(child => child.studentUid), ['sibling']);
});

test('tutor review requires MFA and explicit permission and publishes only approved fields', async () => {
  const tutorUid = 'tutor';
  const target = { tutorUid };
  const reviewer = 'identity-reviewer';
  await createAccount(reviewer, { role: 'ADMIN', phoneNumber: '+12025550101', permissions: { identityReview: true } });
  await createAccount('ordinary-staff', { role: 'ADMIN', phoneNumber: '+12025550102' });
  await firestore.doc('users/staff').update({ permissions: { identityReview: true } });

  const identity = { legalName: 'Synthetic Legal Name', nic: 'SAMPLE-NIC', mobile: 'SAMPLE-MOBILE', qualifications: ['Sample certificate'] };
  const candidate = {
    displayName: 'Sample Maths Tutor', bio: 'Sample mathematics tutor profile.',
    qualificationSummary: 'Sample mathematics degree', highestAcademicLevel: 'BACHELORS',
    subjects: ['Mathematics'], grades: [8, 9, 10], languages: ['English'],
  };
  await firestore.doc(`tutorIdentity/${tutorUid}`).set({ synthetic: true, ...identity });
  await firestore.doc(`tutorProfileCandidates/${tutorUid}`).set({ synthetic: true, ...candidate, mobile: identity.mobile });

  assert.deepEqual(await approvedCall('getTutorVerificationStatus', tutorUid), { status: 'DRAFT' });
  assert.equal((await call('submitTutorVerification', tokens.parent)).status, 403);
  assert.equal((await call('submitTutorVerification', tokens[tutorUid], { mobile: 'input' })).status, 400);
  assert.equal((await call('getApprovedTutorProfile', tokens.parent, target)).status, 404);
  assert.deepEqual(await approvedCall('submitTutorVerification', tutorUid), { status: 'SUBMITTED' });
  assert.deepEqual(await approvedCall('submitTutorVerification', tutorUid), { status: 'SUBMITTED' });

  for (const actor of ['parent', 'student', tutorUid, 'staff', 'ordinary-staff']) {
    assert.equal((await call('readTutorVerification', tokens[actor], target)).status, 403);
    assert.equal((await call('reviewTutor', tokens[actor], { ...target, decision: 'APPROVED' })).status, 403);
  }
  assert.equal((await call('reviewTutor', tokens[reviewer], { ...target, decision: 'APPROVED' })).body.error.status, 'FAILED_PRECONDITION');
  assert.deepEqual(await approvedCall('readTutorVerification', reviewer, target), { status: 'UNDER_REVIEW', identity, candidate });

  const rejection = { status: 'REJECTED', reason: 'QUALIFICATIONS_INCOMPLETE' };
  await approvedCall('reviewTutor', reviewer, { ...target, decision: rejection.status, reason: rejection.reason });
  assert.deepEqual(await approvedCall('getTutorVerificationStatus', tutorUid), rejection);
  assert.equal((await call('getApprovedTutorProfile', tokens.parent, target)).status, 404);
  await approvedCall('submitTutorVerification', tutorUid);
  await approvedCall('readTutorVerification', reviewer, target);

  await firestore.doc(`users/${reviewer}`).update({ 'permissions.identityReview': false });
  assert.equal((await call('reviewTutor', tokens[reviewer], { ...target, decision: 'APPROVED' })).status, 403);
  await firestore.doc(`users/${reviewer}`).update({ 'permissions.identityReview': true });
  await approvedCall('reviewTutor', reviewer, { ...target, decision: 'APPROVED' });

  assert.deepEqual(await approvedCall('getApprovedTutorProfile', 'parent', target), { ...candidate, verified: true });
  assert.deepEqual((await firestore.doc(`tutorProfiles/${tutorUid}`).get()).data(), { ...candidate, verified: true });
  const auditReads = await firestore.collection('auditLogs').where('action', '==', 'tutor-identity-read').get();
  assert.equal(auditReads.size, 2);
  for (const event of auditReads.docs) {
    assert.deepEqual(Object.keys(event.data()).sort(), ['action', 'actorUid', 'createdAt', 'tutorUid']);
  }
  const root = `http://${localHosts[1]}/v1/projects/${projectId}/databases/(default)/documents`;
  const directRead = await fetch(`${root}/tutorIdentity/${tutorUid}`, { headers: headers(tokens[reviewer]) });
  assert.equal(directRead.status, 403);

  await approvedCall('reviewTutor', reviewer, { ...target, decision: 'SUSPENDED' });
  assert.equal((await call('getApprovedTutorProfile', tokens.parent, target)).status, 404);
  assert.equal((await firestore.doc(`tutorProfiles/${tutorUid}`).get()).exists, false);
});

test('camera uploads are private, scoped, single-use, and reviewed before publication', async () => {
  const sharp = require('sharp');
  const tutorUid = 'photo-test-tutor';
  await createAccount(tutorUid, { role: 'TUTOR' });
  await firestore.doc(`tutorIdentity/${tutorUid}`).set({
    synthetic: true, legalName: 'Photo Test Tutor', nic: 'SAMPLE-NIC', mobile: 'SAMPLE-MOBILE', qualifications: ['Sample certificate'],
  });
  await firestore.doc(`tutorProfileCandidates/${tutorUid}`).set({
    synthetic: true, photoRequired: true, displayName: 'Sample photo tutor', bio: 'Test profile',
    qualificationSummary: 'Sample degree', highestAcademicLevel: 'BACHELORS',
    subjects: ['Mathematics'], grades: [10], languages: ['English'],
  });

  const source = sharp({ create: { width: 640, height: 640, channels: 3, background: '#cbeafa' } });
  const rawPhoto = await source.clone().jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const jpeg = rawPhoto.toString('base64');
  const png = (await source.clone().png().toBuffer()).toString('base64');
  assert.ok((await sharp(rawPhoto).metadata()).exif);
  assert.equal((await call('beginTutorPhotoCapture', tokens.parent)).status, 403);
  assert.equal((await call('submitTutorVerification', tokens[tutorUid])).body.error.status, 'FAILED_PRECONDITION');

  const expired = await approvedCall('beginTutorPhotoCapture', tutorUid);
  await firestore.doc(`tutorPhotoSessions/${tutorUid}`).update({ expiresAt: Timestamp.fromMillis(Date.now() - 1) });
  assert.equal((await call('uploadTutorPhoto', tokens[tutorUid], { sessionId: expired.sessionId, jpeg })).body.error.status, 'FAILED_PRECONDITION');

  const { sessionId, expiresAt } = await approvedCall('beginTutorPhotoCapture', tutorUid);
  assert.ok(Date.parse(expiresAt) <= Date.now() + 5 * 60 * 1000);
  assert.equal((await call('uploadTutorPhoto', tokens.tutor, { sessionId, jpeg })).body.error.status, 'FAILED_PRECONDITION');
  assert.equal((await call('uploadTutorPhoto', tokens[tutorUid], { sessionId, jpeg: png })).status, 400);
  const tooBig = Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64');
  assert.equal((await call('uploadTutorPhoto', tokens[tutorUid], { sessionId, jpeg: tooBig })).status, 400);

  const uploads = await Promise.all([0, 1].map(() => call('uploadTutorPhoto', tokens[tutorUid], { sessionId, jpeg })));
  assert.deepEqual(uploads.map(response => response.status).sort(), [200, 400]);
  assert.equal(uploads.find(response => response.status === 400).body.error.status, 'FAILED_PRECONDITION');
  assert.equal((await call('getApprovedTutorProfile', tokens.parent, { tutorUid })).status, 404);
  const root = `http://${localHosts[1]}/v1/projects/${projectId}/databases/(default)/documents`;
  const privateRead = await fetch(`${root}/tutorPendingPhotos/${tutorUid}`, { headers: headers(tokens[tutorUid]) });
  assert.equal(privateRead.status, 403);

  const reviewer = 'photo-reviewer';
  await createAccount(reviewer, { role: 'ADMIN', phoneNumber: '+12025550103', permissions: { identityReview: true } });
  const review = await approvedCall('readTutorVerification', reviewer, { tutorUid });
  const sanitized = await sharp(Buffer.from(review.photoJpeg, 'base64')).metadata();
  assert.equal(sanitized.format, 'jpeg');
  assert.equal(sanitized.width, 480);
  assert.equal(sanitized.exif, undefined);
  await approvedCall('reviewTutor', reviewer, { tutorUid, decision: 'APPROVED' });
  const approved = await approvedCall('getApprovedTutorProfile', 'parent', { tutorUid });
  assert.equal(approved.photoJpeg, review.photoJpeg);
  assert.equal((await firestore.doc(`tutorPendingPhotos/${tutorUid}`).get()).exists, false);

  const replacement = await approvedCall('beginTutorPhotoCapture', tutorUid);
  await approvedCall('uploadTutorPhoto', tutorUid, { sessionId: replacement.sessionId, jpeg });
  assert.equal((await call('getApprovedTutorProfile', tokens.parent, { tutorUid })).status, 404);
  await approvedCall('readTutorVerification', reviewer, { tutorUid });
  await approvedCall('reviewTutor', reviewer, { tutorUid, decision: 'REJECTED', reason: 'PROFILE_NEEDS_CORRECTION' });
  assert.equal((await firestore.doc(`tutorPendingPhotos/${tutorUid}`).get()).exists, false);
  assert.equal((await firestore.doc(`tutorApprovedPhotos/${tutorUid}`).get()).exists, false);
});

test('approved tutors can publish, edit and close only their listings, and buyers can filter them', async () => {
  const { randomUUID } = require('node:crypto');
  const seller = 'listing-tutor';
  const other = 'other-listing-tutor';
  await createAccount(seller, { role: 'TUTOR' });
  await createAccount(other, { role: 'TUTOR' });
  async function approve(uid, displayName) {
    await firestore.doc(`tutorVerification/${uid}`).set({ status: 'APPROVED' });
    await firestore.doc(`tutorProfiles/${uid}`).set({ displayName, verified: true });
  }

  const listingId = randomUUID();
  const data = {
    listingId, remark: 'Past-paper practice available.',
    subject: 'Mathematics', syllabus: 'Sri Lankan national', grades: [11, 10, 10], language: 'Sinhala',
    hourlyRateMinor: 180000, availability: [{ weekday: 6, start: '15:00', end: '17:00' }],
  };
  assert.equal((await call('publishListing', tokens[seller], data)).status, 403);
  assert.equal((await call('publishListing', tokens.parent, data)).status, 403);
  await approve(seller, 'Sample Marketplace Tutor');
  await approve(other, 'Another Sample Tutor');

  assert.equal((await call('publishListing', tokens[seller], { ...data, grades: [12] })).status, 400);
  assert.equal((await call('publishListing', tokens[seller], { ...data, hourlyRateMinor: 1800.50 })).status, 400);
  assert.equal((await call('publishListing', tokens[seller], { ...data, availability: [...data.availability, { weekday: 6, start: '16:00', end: '18:00' }] })).status, 400);
  assert.equal((await call('publishListing', tokens[seller], { ...data, remark: 'x'.repeat(161) })).status, 400);
  const publishes = await Promise.all([0, 1].map(() => call('publishListing', tokens[seller], { ...data, currency: 'USD', tutorUid: other })));
  assert.deepEqual(publishes.map(response => response.status), [200, 200]);
  const audits = await firestore.collection('auditLogs').where('listingId', '==', listingId).get();
  assert.equal(audits.size, 1);
  assert.equal((await call('publishListing', tokens[seller], { ...data, remark: 'Changed public remark' })).status, 409);
  assert.equal((await call('updateListing', tokens[other], data)).status, 404);
  assert.equal((await call('closeListing', tokens[other], { listingId })).status, 404);

  const filters = { subject: ' mathematics ', grade: 10, syllabus: 'SRI LANKAN NATIONAL', language: 'Sinhala' };
  const result = await approvedCall('browseTutorListings', 'parent', filters);
  assert.deepEqual(result, {
    listings: [{ ...data, grades: [10, 11], tutorUid: seller, tutorName: 'Sample Marketplace Tutor', currency: 'LKR', status: 'PUBLISHED' }],
    nextCursor: null,
  });
  assert.equal((await approvedCall('browseTutorListings', 'student', { grade: 11 })).listings.length, 1);
  assert.equal((await approvedCall('browseTutorListings', 'student', { ...filters, language: 'Tamil' })).listings.length, 0);
  assert.deepEqual((await approvedCall('listOwnTutorListings', other)).listings, []);

  await firestore.doc(`listings/${listingId}`).update({ title: 'Legacy title', description: 'Legacy description' });
  await approvedCall('updateListing', seller, { ...data, remark: '   ', language: 'English', hourlyRateMinor: 200000 });
  const updated = (await firestore.doc(`listings/${listingId}`).get()).data();
  assert.equal(updated.remark, '');
  assert.equal(updated.title, undefined);
  assert.equal(updated.description, undefined);
  assert.equal((await approvedCall('browseTutorListings', 'parent', filters)).listings.length, 0);
  assert.equal((await approvedCall('browseTutorListings', 'parent', { ...filters, language: 'English' })).listings[0].hourlyRateMinor, 200000);

  await firestore.doc(`tutorVerification/${seller}`).update({ status: 'SUSPENDED' });
  assert.deepEqual((await approvedCall('browseTutorListings', 'parent')).listings, []);
  assert.equal((await call('updateListing', tokens[seller], data)).status, 403);
  assert.deepEqual(await approvedCall('closeListing', seller, { listingId }), { listingId, status: 'CLOSED' });
  await approvedCall('closeListing', seller, { listingId });
  assert.equal((await approvedCall('listOwnTutorListings', seller)).listings[0].status, 'CLOSED');
  const direct = await fetch(`http://${localHosts[1]}/v1/projects/${projectId}/databases/(default)/documents/listings/${listingId}`, { headers: headers(tokens.parent) });
  assert.equal(direct.status, 403);
});

test('listing pagination advances past hidden matches without skipping visible listings', async () => {
  const approvedUid = 'paged-listing-tutor';
  const hiddenUid = 'hidden-listing-tutor';
  await createAccount(approvedUid, { role: 'TUTOR' });
  await createAccount(hiddenUid, { role: 'TUTOR' });
  const filters = { subject: 'Physics', grade: 9, syllabus: 'Cambridge', language: 'English' };
  const searchKeys = [JSON.stringify(['physics', 9, 'cambridge', 'english'])];
  const batch = firestore.batch();
  batch.set(firestore.doc(`tutorVerification/${approvedUid}`), { status: 'APPROVED' });
  batch.set(firestore.doc(`tutorProfiles/${approvedUid}`), { displayName: 'Sample Physics Tutor', verified: true });
  batch.set(firestore.doc(`tutorVerification/${hiddenUid}`), { status: 'SUSPENDED' });
  const listingIds = Array.from({ length: 22 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  listingIds.forEach((listingId, index) => {
    batch.set(firestore.doc(`listings/${listingId}`), {
      tutorUid: index === 19 ? hiddenUid : approvedUid,
      title: 'Sample Physics', description: 'Sample lesson', subject: 'Physics',
      grades: [9], syllabus: 'Cambridge', language: 'English', hourlyRateMinor: 180000,
      currency: 'LKR', availability: [{ weekday: 6, start: '15:00', end: '17:00' }], status: 'PUBLISHED', searchKeys,
    });
  });
  await batch.commit();

  const first = await approvedCall('browseTutorListings', 'parent', filters);
  assert.deepEqual(first.listings.map(listing => listing.listingId), listingIds.slice(0, 19));
  assert.equal(first.nextCursor, listingIds[19]);
  assert.equal(first.listings[0].remark, '');
  assert.equal(first.listings[0].title, undefined);
  assert.equal(first.listings[0].description, undefined);
  const second = await approvedCall('browseTutorListings', 'parent', { ...filters, cursor: first.nextCursor });
  assert.deepEqual(second.listings.map(listing => listing.listingId), listingIds.slice(20));
  assert.equal(second.nextCursor, null);

  const own = await approvedCall('listOwnTutorListings', approvedUid);
  assert.equal(own.listings.length, 20);
  const remaining = await approvedCall('listOwnTutorListings', approvedUid, { cursor: own.nextCursor });
  assert.deepEqual(remaining.listings.map(listing => listing.listingId), [listingIds[21]]);
});

async function classroomFixture(key, startsInMinutes = 1) {
  const users = { parent: `${key}-parent`, tutor: `${key}-tutor`, student: `${key}-student` };
  for (const [role, uid] of Object.entries(users)) await createAccount(uid, { role: role.toUpperCase() });
  const batch = firestore.batch();
  batch.set(firestore.doc(`guardianLinks/${users.student}`), {
    parentUid: users.parent, studentUid: users.student, verifiedAt: Timestamp.now(), status: 'ACTIVE', permissions: { approveBookings: true },
  });
  batch.set(firestore.doc(`guardianApprovals/${users.student}`), { parentUid: users.parent, status: 'VERIFIED' });
  batch.set(firestore.doc(`studentProfiles/${users.student}`), { grade: 10 });
  batch.set(firestore.doc(`tutorVerification/${users.tutor}`), { status: 'APPROVED' });
  batch.set(firestore.doc(`tutorProfiles/${users.tutor}`), { verified: true });
  const start = Date.now() + startsInMinutes * 60_000;
  const booking = {
    tutorUid: users.tutor, studentUid: users.student, bookingParentUid: users.parent,
    startsAt: Timestamp.fromMillis(start), endsAt: Timestamp.fromMillis(start + 30 * 60_000),
    subject: 'Mathematics', grade: 10, status: 'ACCEPTED', parentApproved: true, paymentRequired: false,
  };
  batch.set(firestore.doc(`bookings/${key}`), booking);
  await batch.commit();
  return { ...users, classId: key, booking };
}

async function consentToClass(family) {
  for (const actor of [family.tutor, family.student, family.parent]) {
    await approvedCall('acceptClassConsent', actor, { classId: family.classId, policyVersion: 'demo-classroom-v1', accepted: true });
  }
}

test('classroom admission is guarded by booking, time, consent, role and current links', async () => {
  const f = await classroomFixture('classroom-basic', -1);
  const body = { classId: f.classId };
  const start = { ...body, requestId: 'first-start' };
  assert.equal((await call('createClass', tokens.parent, { bookingId: f.classId })).status, 403);
  assert.equal((await call('createClass', tokens[f.student], { bookingId: f.classId })).status, 403);
  await approvedCall('createClass', f.parent, { bookingId: f.classId });
  await firestore.doc('bookings/conflicting-class').set(f.booking);
  assert.equal((await call('createClass', tokens[f.parent], { bookingId: 'conflicting-class' })).status, 409);
  assert.equal((await call('getClassDetails', tokens.student, body)).status, 403);
  assert.equal((await call('confirmClass', tokens[f.parent], body)).status, 403);
  await approvedCall('confirmClass', f.tutor, body);
  assert.equal((await approvedCall('listUpcomingClasses', f.parent)).classes[0].classId, f.classId);
  assert.deepEqual(await approvedCall('listUpcomingClasses', 'parent'), { classes: [] });
  assert.equal((await call('joinClass', tokens[f.student], body)).status, 400);
  assert.equal((await call('startClass', tokens[f.student], start)).status, 403);
  await firestore.doc('classroomConfig/default').set({ enabled: true });
  assert.match((await call('startClass', tokens[f.tutor], start)).body.error.message, /recording policy/);
  await consentToClass(f);

  const starts = await Promise.all([start, { ...start, requestId: 'double-tap' }].map(value => call('startClass', tokens[f.tutor], value)));
  assert.deepEqual(starts.map(item => item.status), [200, 200]);
  assert.equal((await firestore.collection('fakeClassrooms').get()).size, 1);
  assert.equal((await firestore.doc('classroomRuntime/capacity').get()).get('active'), 1);
  assert.equal((await call('joinClass', tokens.student, body)).status, 403);
  const parent = await approvedCall('joinClass', f.parent, { ...body, role: 'TUTOR', roomName: 'spoofed' });
  assert.deepEqual(parent, {
    classId: f.classId, viewerRole: 'PARENT', provider: 'fake', serverUrl: null, participantToken: null,
    expiresAt: null, canSubscribe: true, canPublish: false, canPublishData: false,
  });
  for (const actor of [f.student, f.tutor]) assert.equal((await approvedCall('joinClass', actor, body)).canPublish, true);
  await approvedCall('leaveClass', f.student, body);
  assert.equal((await firestore.doc(`classPresence/${f.student}`).get()).exists, false);
  await approvedCall('joinClass', f.student, body);
  assert.equal((await call('endClass', tokens[f.student], { ...body, requestId: 'denied' })).status, 403);

  await approvedCall('revokeGuardianLink', f.parent, { studentUid: f.student });
  assert.equal((await firestore.doc(`classPresence/${f.parent}`).get()).exists, false);
  assert.equal((await call('joinClass', tokens[f.parent], body)).status, 403);
  assert.equal((await call('joinClass', tokens[f.student], body)).status, 403);
  const ends = await Promise.all(['end-a', 'end-b'].map(requestId => call('endClass', tokens[f.tutor], { ...body, requestId })));
  assert.deepEqual(ends.map(item => item.body.result.status), ['COMPLETED', 'COMPLETED']);
  assert.equal((await firestore.doc('classroomRuntime/capacity').get()).get('active'), 0);
  assert.equal((await firestore.doc(`classPresence/${f.student}`).get()).exists, false);
  assert.equal((await firestore.doc(`recordings/${f.classId}`).get()).get('status'), 'FAILED');
});

test('classroom quotas, timing, consent withdrawal and confidential feedback fail closed', async () => {
  const early = await classroomFixture('classroom-early', 20);
  await approvedCall('createClass', early.parent, { bookingId: early.classId });
  await approvedCall('confirmClass', early.tutor, { classId: early.classId });
  await consentToClass(early);
  assert.equal((await call('startClass', tokens[early.tutor], { classId: early.classId, requestId: 'early' })).status, 400);

  const f = await classroomFixture('classroom-summary');
  const body = { classId: f.classId };
  await approvedCall('createClass', f.parent, { bookingId: f.classId });
  await approvedCall('confirmClass', f.tutor, body);
  await consentToClass(f);
  const start = { ...body, requestId: 'start' };
  await firestore.doc('classroomConfig/default').set({ enabled: false });
  assert.match((await call('startClass', tokens[f.tutor], start)).body.error.message, /disabled/);
  await firestore.doc('classroomConfig/default').set({ enabled: true });
  await firestore.doc('classroomRuntime/capacity').set({ active: 3 });
  assert.equal((await call('startClass', tokens[f.tutor], start)).status, 429);
  await firestore.doc('classroomRuntime/capacity').set({ active: 0 });
  await firestore.doc(`tutorVerification/${f.tutor}`).update({ status: 'SUSPENDED' });
  assert.equal((await call('startClass', tokens[f.tutor], start)).status, 403);
  await firestore.doc(`tutorVerification/${f.tutor}`).update({ status: 'APPROVED' });
  await approvedCall('startClass', f.tutor, start);
  assert.equal((await call('submitClassFeedback', tokens[f.tutor], {
    ...body, progress: 'Before completion', strengths: '', improvementAreas: '', homework: '',
  })).status, 400);
  await approvedCall('endClass', f.tutor, { ...body, requestId: 'end' });
  const feedback = { progress: 'Solved equations independently.', strengths: '', improvementAreas: '', homework: '' };
  assert.equal((await call('submitClassFeedback', tokens[f.student], { ...body, ...feedback })).status, 403);
  await approvedCall('submitClassFeedback', f.tutor, { ...body, ...feedback });
  assert.deepEqual(await approvedCall('getClassFeedback', f.parent, body), { feedback });
  assert.deepEqual(await approvedCall('getClassFeedback', f.tutor, body), { feedback });
  assert.equal((await call('getClassFeedback', tokens[f.student], body)).status, 403);
  for (const role of ['parent', 'tutor']) {
    assert.equal((await call('getClassFeedback', tokens[role], body)).status, 403);
    assert.equal((await call('submitClassFeedback', tokens[role], { ...body, ...feedback })).status, 403);
  }
  const direct = await fetch(`http://${localHosts[1]}/v1/projects/${projectId}/databases/(default)/documents/classes/${f.classId}/feedback/${f.tutor}`, { headers: headers(tokens[f.student]) });
  assert.equal(direct.status, 403);

  const withdrawal = await classroomFixture('classroom-withdrawal');
  const target = { classId: withdrawal.classId };
  await approvedCall('createClass', withdrawal.parent, { bookingId: withdrawal.classId });
  await approvedCall('confirmClass', withdrawal.tutor, target);
  await consentToClass(withdrawal);
  await approvedCall('startClass', withdrawal.tutor, { ...target, requestId: 'start' });
  await approvedCall('joinClass', withdrawal.student, target);
  await approvedCall('acceptClassConsent', withdrawal.student, { ...target, policyVersion: 'demo-classroom-v1', accepted: false });
  const failed = await approvedCall('getClassDetails', withdrawal.parent, target);
  assert.equal(failed.status, 'FAILED');
  assert.equal((await call('joinClass', tokens[withdrawal.student], target)).status, 400);
  assert.equal((await firestore.doc(`classPresence/${withdrawal.student}`).get()).exists, false);
});

test('cancelling a classroom releases its booking slot and the watchdog closes overdue simulated rooms', async () => {
  const f = await classroomFixture('classroom-watchdog');
  const original = { classId: f.classId };
  await approvedCall('createClass', f.parent, { bookingId: f.classId });
  assert.equal((await call('cancelClass', tokens[f.student], original)).status, 403);
  await approvedCall('cancelClass', f.parent, original);
  assert.equal((await approvedCall('cancelClass', f.parent, original)).status, 'CANCELLED');

  const replacement = { ...f, classId: 'classroom-watchdog-replacement' };
  const target = { classId: replacement.classId };
  await firestore.doc(`bookings/${replacement.classId}`).set(f.booking);
  await approvedCall('createClass', f.parent, { bookingId: replacement.classId });
  await approvedCall('confirmClass', f.tutor, target);
  await consentToClass(replacement);
  await approvedCall('startClass', f.tutor, { ...target, requestId: 'watchdog-start' });
  await approvedCall('joinClass', f.student, target);
  const now = Date.now();
  await firestore.doc(`classes/${replacement.classId}`).update({
    startsAt: Timestamp.fromMillis(now - 40 * 60_000), endsAt: Timestamp.fromMillis(now - 10 * 60_000),
  });
  for (let count = 0; count < 2; count += 1) {
    const result = await fetch(`http://${functionsHost}/${projectId}/us-central1/reconcileClasses-0`, {
      method: 'POST', headers: { 'X-CloudScheduler-JobName': 'local-watchdog', 'X-CloudScheduler-ScheduleTime': new Date().toISOString() },
    });
    assert.equal(result.status, 200, await result.text());
  }
  assert.equal((await approvedCall('getClassDetails', f.parent, target)).status, 'COMPLETED');
  assert.equal((await firestore.doc(`classPresence/${f.student}`).get()).exists, false);
  assert.equal((await firestore.doc('classroomRuntime/capacity').get()).get('active'), 0);
});

test('LiveKit JWTs are short-lived, scoped to the assigned room, and enforce observer permissions', async () => {
  const { TokenVerifier } = require('livekit-server-sdk');
  const { signAdmission, canUseLiveKit } = require('../functions/lib/classroom/livekit');
  const config = { serverUrl: 'wss://sample.invalid', apiKey: 'test-key', apiSecret: 'in-memory-livekit-test-key-only' };
  const verifier = new TokenVerifier(config.apiKey, config.apiSecret);
  const roomName = 'opaque-test-room';
  const deadline = Date.now() + 20_000;
  for (const role of ['PARENT', 'STUDENT', 'TUTOR']) {
    const actor = { uid: `test-${role.toLowerCase()}`, role };
    const result = await signAdmission(config, actor, roomName, deadline);
    const claims = await verifier.verify(result.participantToken);
    assert.equal(claims.sub, actor.uid);
    assert.equal(claims.video.room, roomName);
    assert.equal(claims.video.roomJoin, true);
    assert.equal(claims.video.canSubscribe, true);
    assert.equal(claims.video.canPublishData, false);
    assert.equal(claims.video.canPublish, role !== 'PARENT');
    if (role !== 'PARENT') assert.deepEqual(claims.video.canPublishSources, ['camera', 'microphone']);
    else assert.equal(claims.video.canPublishSources, undefined);
    assert.equal(claims.video.roomAdmin, undefined);
    assert.equal(claims.video.roomRecord, undefined);
    assert.ok(Date.parse(result.expiresAt) <= deadline);
    assert.ok(claims.exp * 1000 <= deadline);
    assert.ok(claims.exp * 1000 > Date.now());
  }
  await assert.rejects(() => signAdmission(config, { uid: 'late', role: 'STUDENT' }, roomName, Date.now() - 1),
    error => error.code === 'failed-precondition');
  const fixture = {
    tutorUid: 'classroom-demo-tutor', studentUid: 'classroom-demo-student', bookingParentUid: 'classroom-demo-parent',
  };
  assert.equal(canUseLiveKit({ ...fixture, mediaDiagnostic: true }), true);
  assert.equal(canUseLiveKit(fixture), false);
  assert.equal(canUseLiveKit({ ...fixture, mediaDiagnostic: true, studentUid: 'real-student' }), false);
});

test('classroom provider mode cannot be selected by the caller or enabled for unrelated fixtures', async () => {
  const f = await classroomFixture('provider-spoof');
  await firestore.doc(`bookings/${f.classId}`).update({ mediaDiagnostic: true });
  assert.equal((await call('createClass', tokens[f.parent], { bookingId: f.classId })).status, 403);
  await firestore.doc(`bookings/${f.classId}`).update({ mediaDiagnostic: false });
  const result = await approvedCall('createClass', f.parent, { bookingId: f.classId, mediaDiagnostic: true, provider: 'livekit' });
  assert.equal(result.provider, 'fake');
});

test('a synthetic LiveKit booking requires its own media consent and stays disabled without configuration', async () => {
  const f = await classroomFixture('classroom-demo');
  const target = { classId: f.classId };
  await firestore.doc(`bookings/${f.classId}`).update({ mediaDiagnostic: true });
  const room = await approvedCall('createClass', f.parent, { bookingId: f.classId });
  assert.equal(room.provider, 'livekit');
  assert.equal(room.policyVersion, 'demo-livekit-media-v1');
  await approvedCall('confirmClass', f.tutor, target);
  assert.equal((await call('acceptClassConsent', tokens[f.parent], { ...target, policyVersion: 'demo-classroom-v1', accepted: true })).status, 400);
  for (const uid of [f.parent, f.student, f.tutor]) {
    await approvedCall('acceptClassConsent', uid, { ...target, policyVersion: room.policyVersion, accepted: true });
    const consent = await firestore.doc(`classes/${f.classId}/consents/${uid}`).get();
    assert.equal(consent.get('mediaAccepted'), true);
    assert.equal(consent.get('recordingAccepted'), undefined);
  }
  await firestore.doc('classroomConfig/default').set({ enabled: true });
  const refused = await call('startClass', tokens[f.tutor], { ...target, requestId: 'livekit-disabled' });
  assert.equal(refused.body.error.status, 'FAILED_PRECONDITION');
  assert.match(refused.body.error.message, /LiveKit diagnostic is disabled/);
  assert.equal((await approvedCall('getClassDetails', f.parent, target)).status, 'CONFIRMED');
});

test('recording access is parent-only, range-bounded, revocable and expires independently of deletion', async () => {
  const f = await classroomFixture('recording-access');
  const bucket = getStorage(app).bucket();
  const id = f.classId;
  const classRef = firestore.doc(`classes/${id}`);
  const recording = firestore.doc(`recordings/${id}`);
  const path = `recordings/${id}/synthetic.mp4`;
  const object = bucket.file(path);
  await object.save(Buffer.from('synthetic-recording-bytes'), { contentType: 'video/mp4' });
  const retention = 10 * 86400_000;
  const end = Date.now() - 1000;
  await classRef.set({ ...f.booking, status: 'COMPLETED', actualEndAt: Timestamp.fromMillis(end) });
  await recording.set({ synthetic: true, status: 'READY', operationId: 'synthetic', objectPath: path, expiresAt: Timestamp.fromMillis(end + retention) });
  const data = { classId: id };
  const grant = await approvedCall('getRecordingPlayback', f.parent, data);
  assert.deepEqual(grant, { path: `/streamClassRecording?classId=${id}`, requiresAuthorization: true, expiresAt: new Date(end + retention).toISOString() });
  const target = `http://${functionsHost}/${projectId}/us-central1${grant.path}`;
  async function stream(actor, range) {
    return fetch(target, { headers: { ...headers(actor && tokens[actor]), ...(range && { Range: range }) } });
  }
  assert.equal((await stream()).status, 401);
  for (const actor of [f.student, f.tutor, 'parent']) {
    assert.equal((await call('getRecordingPlayback', tokens[actor], data)).status, 403);
    assert.equal((await stream(actor)).status, 403);
  }
  const head = await fetch(target, { method: 'HEAD', headers: headers(tokens[f.parent]) });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '25');
  assert.equal(await head.text(), '');
  const chunk = await stream(f.parent, 'bytes=0-8');
  assert.equal(chunk.status, 206);
  assert.equal(chunk.headers.get('content-range'), 'bytes 0-8/25');
  assert.equal(await chunk.text(), 'synthetic');
  assert.match(chunk.headers.get('cache-control'), /no-store/);
  assert.equal((await stream(f.parent, 'bytes=999-1000')).status, 416);

  const expiredEnd = Date.now() - retention - 1000;
  await classRef.update({ actualEndAt: Timestamp.fromMillis(expiredEnd) });
  await recording.update({ expiresAt: Timestamp.fromMillis(expiredEnd + retention) });
  assert.equal((await stream(f.parent)).status, 404);
  assert.equal((await object.exists())[0], true);
  const invoke = await fetch(`http://${functionsHost}/${projectId}/us-central1/expireRecordings-0`, {
    method: 'POST', headers: { 'X-CloudScheduler-JobName': 'recording-expiry', 'X-CloudScheduler-ScheduleTime': new Date().toISOString() },
  });
  assert.equal(invoke.status, 200, await invoke.text());
  assert.equal((await object.exists())[0], false);
  assert.equal((await recording.get()).get('status'), 'DELETED');
  assert.equal((await recording.get()).get('objectPath'), undefined);

  await approvedCall('revokeGuardianLink', f.parent, { studentUid: f.student });
  assert.equal((await stream(f.parent)).status, 403);
});

test('an expired recording remains denied after a delete error and can be retried', async () => {
  const { deleteDueRecording } = require('../functions/lib/classroom/recordings');
  const id = 'retry-recording';
  const ref = firestore.doc(`recordings/${id}`);
  const path = `recordings/${id}/retry.mp4`;
  const object = getStorage(app).bucket().file(path);
  await object.save('sample', { contentType: 'video/mp4' });
  await ref.set({ synthetic: true, status: 'FAILED', operationId: 'retry', objectPath: path, expiresAt: Timestamp.fromMillis(Date.now() - 1) });
  await deleteDueRecording(id, async () => { throw new Error('Synthetic transient failure'); });
  assert.equal((await ref.get()).get('status'), 'EXPIRED');
  assert.equal((await ref.get()).get('deletionAttempts'), 1);
  assert.equal((await object.exists())[0], true);
  await deleteDueRecording(id);
  assert.equal((await object.exists())[0], true);
  await ref.update({ retryAt: Timestamp.fromMillis(Date.now() - 1) });
  await deleteDueRecording(id);
  assert.equal((await ref.get()).get('status'), 'DELETED');
  assert.equal((await object.exists())[0], false);
});

test('LiveKit Egress verifies signed raw events and rejects tampered payloads', async () => {
  const { AccessToken } = require('livekit-server-sdk');
  const { verifyEgressWebhook } = require('../functions/lib/classroom/egress');
  const apiKey = 'egress-fixture-key';
  const secret = 'synthetic-egress-secret-only';
  const body = JSON.stringify({ id: 'signed-fixture', event: 'egress_started' });
  const token = new AccessToken(apiKey, secret, { ttl: 60 });
  token.sha256 = createHash('sha256').update(body).digest('base64');
  const signature = await token.toJwt();
  assert.equal((await verifyEgressWebhook(body, signature, apiKey, secret)).id, 'signed-fixture');
  await assert.rejects(() => verifyEgressWebhook(body + ' ', signature, apiKey, secret));
  await assert.rejects(() => verifyEgressWebhook(body, undefined, apiKey, secret));
});

test('Egress events are bound to one operation and fail closed on premature or late completion', async () => {
  const { EgressInfo, EgressStatus } = require('livekit-server-sdk');
  const { applyEgressEvent } = require('../functions/lib/classroom/egress');
  const family = await classroomFixture('egress-webhook');
  const id = family.classId;
  const roomName = 'egress-test-room';
  const operationId = 'fixture-operation';
  const egressId = 'fixture-egress';
  const objectPath = `recordings/${id}/${operationId}.mp4`;
  const classRef = firestore.doc(`classes/${id}`);
  const recordRef = firestore.doc(`recordings/${id}`);
  const record = { egressId, operationId, objectPath, bucket: 'sample-egress', status: 'STARTING', synthetic: true, storage: 'livekit-gcs' };
  await classRef.set({ ...family.booking, roomName, mediaDiagnostic: true, recordingDiagnostic: true, status: 'STARTING', recordingStatus: 'STARTING' });
  await recordRef.set(record);
  await firestore.doc(`liveKitRecordingRooms/${roomName}`).set({ classId: id, operationId });
  const event = (status, extra = {}) => new EgressInfo({ roomName, egressId, status, ...extra });
  await recordRef.update({ egressId: FieldValue.delete() });
  assert.equal(await applyEgressEvent('racing-receipt', event(EgressStatus.EGRESS_ACTIVE)), 'retry');
  await recordRef.update({ egressId });
  assert.equal(await applyEgressEvent('unbound', event(EgressStatus.EGRESS_ACTIVE, { egressId: 'another-egress' })), 'ignored');
  assert.equal((await call('joinClass', tokens[family.student], { classId: id })).status, 400);
  assert.equal(await applyEgressEvent('active', event(EgressStatus.EGRESS_ACTIVE)), 'applied');
  assert.equal(await applyEgressEvent('active', event(EgressStatus.EGRESS_ACTIVE)), 'ignored');
  assert.equal((await classRef.get()).get('recordingStatus'), 'RECORDING');

  const complete = event(EgressStatus.EGRESS_COMPLETE, { fileResults: [{ filename: objectPath }] });
  assert.equal(await applyEgressEvent('premature', complete, async () => true), 'close');
  assert.equal((await recordRef.get()).get('status'), 'FAILED');
  assert.equal((await call('joinClass', tokens[family.student], { classId: id })).status, 400);
  assert.equal(await applyEgressEvent('late-active', event(EgressStatus.EGRESS_ACTIVE)), 'ignored');

  const end = Date.now() - 1000;
  await classRef.update({ status: 'COMPLETED', actualEndAt: Timestamp.fromMillis(end), recordingStatus: 'PROCESSING' });
  await recordRef.set({ ...record, status: 'PROCESSING', expiresAt: Timestamp.fromMillis(end + 10 * 86400_000) });
  assert.equal(await applyEgressEvent('missing-object', complete, async () => false), 'retry');
  assert.equal((await recordRef.get()).get('status'), 'PROCESSING');
  assert.equal(await applyEgressEvent('verified-object', complete, async () => true), 'applied');
  assert.equal(await applyEgressEvent('verified-object', complete, async () => true), 'ignored');
  assert.equal((await recordRef.get()).get('status'), 'READY');
  assert.equal((await classRef.get()).get('recordingStatus'), 'READY');
  const readyNotices = (await approvedCall('listClassNotifications', family.parent)).notices;
  assert.equal(readyNotices.filter(item => item.kind === 'RECORDING_READY').length, 1);
  assert.equal((await approvedCall('listClassNotifications', family.student)).notices.some(item => item.kind === 'RECORDING_READY'), false);


  await recordRef.update({ status: 'DELETED', expiresAt: Timestamp.fromMillis(Date.now() - 1), objectPath: FieldValue.delete() });
  assert.equal(await applyEgressEvent('late-object', complete, async () => true), 'applied');
  assert.equal((await recordRef.get()).get('status'), 'EXPIRED');
  assert.equal((await recordRef.get()).get('objectPath'), objectPath);
});

test('class chat persists tombstones and keeps deleted text exclusive to the linked guardian', async () => {
  const family = await classroomFixture('chat-privacy');
  const classId = family.classId;
  const details = { classId };
  const messageId = 'sample-message';
  const text = 'Please bring your equations worksheet.';
  await approvedCall('createClass', family.parent, { bookingId: classId });
  assert.equal((await call('listClassMessages', tokens[family.student], details)).status, 400);
  await approvedCall('confirmClass', family.tutor, details);
  assert.equal((await call('sendMessage', tokens[family.parent], { classId, messageId, text })).status, 403);
  assert.equal((await call('sendMessage', tokens[family.student], { classId, messageId, text: 'x'.repeat(1001) })).status, 400);

  const results = await Promise.all([0, 1].map(() => call('sendMessage', tokens[family.tutor], {
    classId, messageId, text: `  ${text}  `, senderRole: 'PARENT',
  })));
  assert.deepEqual(results.map(result => result.status), [200, 200]);
  assert.equal((await firestore.doc(`chatRateLimits/${family.tutor}`).get()).get('count'), 1);
  assert.equal((await call('sendMessage', tokens[family.student], { classId, messageId, text })).status, 409);
  assert.equal((await call('listClassMessages', tokens.parent, details)).status, 403);
  assert.equal((await call('listClassMessages', tokens.staff, details)).status, 403);

  for (const actor of [family.tutor, family.student, family.parent]) {
    const page = await approvedCall('listClassMessages', actor, details);
    assert.equal(page.messages.length, 1);
    const item = page.messages[0];
    assert.equal(item.senderRole, 'TUTOR');
    assert.equal(item.text, text);
    assert.equal(item.canDelete, actor === family.tutor);
    assert.equal(item.senderUid, undefined);
  }

  assert.equal((await call('deleteMessage', tokens[family.student], { classId, messageId })).status, 403);
  await approvedCall('deleteMessage', family.tutor, { classId, messageId });
  await approvedCall('deleteMessage', family.tutor, { classId, messageId });
  const audits = await firestore.collection('auditLogs').where('action', '==', 'class-message-deleted').get();
  assert.equal(audits.size, 1);
  assert.equal(audits.docs[0].get('text'), undefined);

  for (const actor of [family.tutor, family.student]) {
    const [item] = (await approvedCall('listClassMessages', actor, { ...details, includeDeleted: true, role: 'PARENT' })).messages;
    assert.equal(item.text, null);
    assert.equal(item.canDelete, false);
    assert.ok(item.deletedAt);
  }

  const [history] = (await approvedCall('listClassMessages', family.parent, details)).messages;
  assert.equal(history.text, text);
  assert.ok(history.deletedAt);
  const projection = await firestore.doc(`conversations/${classId}/messages/${messageId}`).get();
  assert.equal(projection.get('text'), undefined);

  const collection = `conversationHistory/${classId}/messages`;
  const url = `http://${localHosts[1]}/v1/projects/${projectId}/databases/(default)/documents/${collection}`;
  assert.equal((await fetch(url, { headers: headers(tokens[family.student]) })).status, 403);
  assert.equal((await fetch(`${url}/${messageId}`, { headers: headers(tokens[family.parent]) })).status, 403);

  await approvedCall('revokeGuardianLink', family.parent, { studentUid: family.student });
  for (const actor of [family.parent, family.student, family.tutor]) {
    assert.equal((await call('listClassMessages', tokens[actor], details)).status, 403);
  }
  assert.equal((await call('sendMessage', tokens[family.student], { classId, messageId: 'late-message', text })).status, 403);
});

test('class chat pages across equal timestamps and enforces the sender rate limit', async () => {
  const family = await classroomFixture('chat-paging');
  const classId = family.classId;
  await approvedCall('createClass', family.parent, { bookingId: classId });
  await approvedCall('confirmClass', family.tutor, { classId });
  const ids = Array.from({ length: 28 }, (_, i) => `message-${String(i).padStart(2, '0')}`);
  const batch = firestore.batch();
  const createdAt = Timestamp.now();
  for (const id of ids) batch.set(firestore.doc(`conversations/${classId}/messages/${id}`), {
    senderUid: family.student, senderRole: 'STUDENT', createdAt, text: id, deletedAt: null,
  });
  await batch.commit();
  const first = await approvedCall('listClassMessages', family.student, { classId });
  const rest = await approvedCall('listClassMessages', family.student, { classId, cursor: first.nextCursor });
  assert.equal(first.messages.length, 25);
  assert.equal(rest.nextCursor, null);
  assert.deepEqual([...first.messages, ...rest.messages].map(message => message.messageId), [...ids].reverse());
  assert.equal((await call('listClassMessages', tokens[family.student], { classId, cursor: 'missing' })).status, 400);
  await firestore.doc(`chatRateLimits/${family.student}`).set({ windowStart: Timestamp.now(), count: 12 });
  assert.equal((await call('sendMessage', tokens[family.student], { classId, messageId: 'throttled', text: 'Sample' })).status, 429);
});

test('signed attendance facts deduplicate reconnects and reconcile out-of-order room events', async () => {
  const { AccessToken, WebhookEvent } = require('livekit-server-sdk');
  const { verifyEgressWebhook } = require('../functions/lib/classroom/egress');
  const { applyAttendanceEvent } = require('../functions/lib/classroom/attendance');
  const family = await classroomFixture('attendance-parent-summary');
  const classId = family.classId;
  const roomName = 'attendance-sample-room';
  const start = Math.floor(Date.now() / 1000) - 180;
  const classroom = firestore.doc(`classes/${classId}`);
  await classroom.set({
    ...family.booking, status: 'LIVE', roomName, recordingStatus: 'RECORDING',
    mediaDiagnostic: true, actualStartAt: Timestamp.fromMillis(start * 1000),
  });
  const target = { classId };
  assert.equal((await call('getClassAttendance', tokens[family.parent], target)).status, 400);
  const event = (kind, seconds, sid, identity, roomSid = 'RM_attendance') => WebhookEvent.fromJson({
    id: `${kind}-${sid}-${seconds}`, event: kind, createdAt: String(start + seconds),
    room: { name: roomName, sid: roomSid },
    ...(kind !== 'room_finished' && { participant: { sid, identity } }),
  });
  const signedJoin = event('participant_joined', 0, 'PA_tutor1', family.tutor).toJsonString();
  const webhookKey = 'attendance-fixture-key';
  const webhookSecret = 'synthetic-attendance-secret-only';
  const signature = new AccessToken(webhookKey, webhookSecret, { ttl: 60 });
  signature.sha256 = createHash('sha256').update(signedJoin).digest('base64');
  await applyAttendanceEvent(await verifyEgressWebhook(signedJoin, await signature.toJwt(), webhookKey, webhookSecret));
  for (const entry of [
    event('participant_left', 45, 'PA_tutor1', family.tutor),
    event('participant_joined', 0, 'PA_tutor1', family.tutor),
    event('participant_joined', 0, 'PA_tutor1', family.tutor),
    event('participant_joined', 40, 'PA_tutor2', family.tutor),
    event('participant_left', 60, 'PA_tutor2', family.tutor),
    event('participant_left', 40, 'PA_student1', family.student),
    event('participant_joined', 10, 'PA_student1', family.student),
    event('participant_joined', 60, 'PA_student2', family.student),
    event('room_finished', 90, 'unused', 'unused'),
    event('participant_joined', 95, 'PA_student3', family.student, 'RM_recreated'),
    event('participant_left', 130, 'PA_orphan', family.student),
    event('participant_joined', 5, 'PA_parent', family.parent),
    event('participant_joined', 5, 'PA_egressbot', 'unrecognized-identity'),
    event('participant_joined', -30, 'PA_old', family.tutor),
  ]) await applyAttendanceEvent(entry);
  assert.equal((await classroom.collection('attendance').get()).size, 6);

  await classroom.update({ status: 'COMPLETED', actualEndAt: Timestamp.fromMillis((start + 120) * 1000) });
  const result = {
    state: 'AVAILABLE', durationSeconds: 120,
    attendance: [
      { role: 'TUTOR', connectedSeconds: 60, estimated: false, observedConnection: true },
      { role: 'STUDENT', connectedSeconds: 85, estimated: true, observedConnection: true },
    ],
  };
  assert.deepEqual(await approvedCall('getClassAttendance', family.parent, target), result);
  for (const actor of [family.student, family.tutor, 'parent', 'staff']) {
    assert.equal((await call('getClassAttendance', tokens[actor], target)).status, 403);
  }
  const direct = await fetch(`http://${localHosts[1]}/v1/projects/${projectId}/databases/(default)/documents/classes/${classId}/attendance`,
    { headers: headers(tokens[family.parent]) });
  assert.equal(direct.status, 403);

  const feedback = { progress: 'Completed the worksheet.', strengths: '', improvementAreas: '', homework: '' };
  await approvedCall('submitClassFeedback', family.tutor, { classId, ...feedback });
  await firestore.doc(`tutorVerification/${family.tutor}`).update({ status: 'SUSPENDED' });
  assert.deepEqual(await approvedCall('getClassAttendance', family.parent, target), result);
  assert.deepEqual(await approvedCall('getClassFeedback', family.parent, target), { feedback });
  assert.equal((await approvedCall('getClassDetails', family.parent, target)).status, 'COMPLETED');
  await approvedCall('revokeGuardianLink', family.parent, { studentUid: family.student });
  assert.equal((await call('getClassAttendance', tokens[family.parent], target)).status, 403);
});

test('simulated classes do not fabricate attendance from simulator presence', async () => {
  const f = await classroomFixture('attendance-simulator');
  const classId = f.classId;
  const now = Date.now();
  await firestore.doc(`classes/${classId}`).set({
    ...f.booking, status: 'COMPLETED', mediaDiagnostic: false, recordingStatus: 'FAILED',
    actualStartAt: Timestamp.fromMillis(now - 90_000), actualEndAt: Timestamp.fromMillis(now),
  });
  assert.deepEqual(await approvedCall('getClassAttendance', f.parent, { classId }), {
    state: 'UNAVAILABLE', durationSeconds: 90, attendance: [],
  });
});

test('class notifications are idempotent, scoped, generic and recheck the guardian link', async () => {
  const f = await classroomFixture('notice-flow', 2);
  const classId = f.classId;
  const sample = { classId };
  const list = async uid => (await approvedCall('listClassNotifications', uid)).notices.filter(item => item.classId === classId);
  await approvedCall('createClass', f.parent, { bookingId: classId });
  await approvedCall('confirmClass', f.tutor, sample);
  await approvedCall('confirmClass', f.tutor, sample);
  for (let i = 0; i < 2; i += 1) {
    const response = await fetch(`http://${functionsHost}/${projectId}/us-central1/enqueueClassReminders-0`, {
      method: 'POST', headers: { 'X-CloudScheduler-JobName': 'local-notices', 'X-CloudScheduler-ScheduleTime': new Date().toISOString() },
    });
    assert.equal(response.status, 200, await response.text());
  }
  for (const uid of [f.parent, f.student, f.tutor]) {
    assert.deepEqual((await list(uid)).map(item => item.kind).sort(), ['CONFIRMED', 'REMINDER']);
  }
  assert.deepEqual(await list('parent'), []);
  await firestore.doc('classroomConfig/default').set({ enabled: true });
  await consentToClass(f);
  await approvedCall('startClass', f.tutor, { classId, requestId: 'notice-start' });
  await approvedCall('endClass', f.tutor, { classId, requestId: 'notice-end' });
  const feedback = { progress: 'Confidential synthetic feedback text', strengths: '', improvementAreas: '', homework: '' };
  await approvedCall('submitClassFeedback', f.tutor, { ...sample, ...feedback });
  await approvedCall('submitClassFeedback', f.tutor, { ...sample, ...feedback, progress: 'Private update' });
  const parent = await list(f.parent);
  assert.deepEqual(parent.map(item => item.kind).sort(), ['CONFIRMED', 'FEEDBACK_AVAILABLE', 'STARTED']);
  assert.equal(parent.find(item => item.kind === 'FEEDBACK_AVAILABLE').message, 'New class feedback is available.');
  assert.ok(!JSON.stringify(parent).includes(feedback.progress));
  assert.ok(!JSON.stringify(parent).includes(f.student));
  assert.deepEqual((await list(f.student)).map(item => item.kind).sort(), ['CONFIRMED', 'STARTED']);
  const direct = await fetch(`http://${localHosts[1]}/v1/projects/${projectId}/databases/(default)/documents/classroomInboxes/${f.parent}/notices`,
    { headers: headers(tokens[f.parent]) });
  assert.equal(direct.status, 403);
  await approvedCall('revokeGuardianLink', f.parent, { studentUid: f.student });
  assert.deepEqual(await list(f.parent), []);
});

test('class cancellation creates just one notice for each participant', async () => {
  const f = await classroomFixture('notice-cancellation');
  const classId = f.classId;
  await approvedCall('createClass', f.parent, { bookingId: classId });
  await approvedCall('cancelClass', f.parent, { classId });
  await approvedCall('cancelClass', f.parent, { classId });
  for (const uid of [f.parent, f.student, f.tutor]) {
    const page = await approvedCall('listClassNotifications', uid);
    assert.deepEqual(page.notices.map(item => item.message), ['A class has been cancelled.']);
  }
});

test('FCM installation ownership, privacy and delivery retries use current authorization', async () => {
  const { dispatchClassPush } = require('../functions/lib/classroom/push');
  const f = await classroomFixture('push-delivery');
  const classId = f.classId;
  const fid = suffix => 'd'.repeat(21) + suffix;
  const register = (uid, id) => approvedCall('registerClassPushInstallation', uid, { fid: id, platform: 'ios' });
  assert.equal((await call('registerClassPushInstallation', tokens[f.parent], { fid: 'invalid', platform: 'ios' })).status, 400);
  await register(f.parent, fid('p'));
  await register(f.parent, fid('r'));
  await register(f.student, fid('s'));
  await register(f.student, fid('t'));
  await register(f.tutor, fid('t'));
  await approvedCall('unregisterClassPushInstallation', f.student, { fid: fid('t') });
  const registry = `http://${localHosts[1]}/v1/projects/${projectId}/databases/(default)/documents/classroomPushInstallations`;
  assert.equal((await fetch(registry, { headers: headers(tokens[f.parent]) })).status, 403);

  await approvedCall('createClass', f.parent, { bookingId: classId });
  await approvedCall('confirmClass', f.tutor, { classId });
  const jobs = await firestore.collection('classroomPushJobs').where('classId', '==', classId).get();
  assert.equal(jobs.size, 3);
  const perRole = Object.fromEntries(jobs.docs.map(doc => [doc.get('role'), doc]));
  const requests = [];
  let failed = false;
  const send = async message => {
    requests.push(message);
    if (message.fid === fid('r') && !failed) {
      failed = true;
      throw Object.assign(new Error('Synthetic transient error'), { code: 'messaging/server-unavailable' });
    }
  };
  await dispatchClassPush(perRole.PARENT.id, send);
  assert.equal((await perRole.PARENT.ref.get()).get('status'), 'PENDING');
  assert.equal(requests.length, 2);
  await dispatchClassPush(perRole.PARENT.id, send);
  assert.equal(requests.length, 2);
  await perRole.PARENT.ref.update({ nextAttemptAt: Timestamp.fromMillis(Date.now() - 100) });
  await dispatchClassPush(perRole.PARENT.id, send);
  assert.equal(requests.length, 3);
  assert.equal(requests.filter(message => message.fid === fid('p')).length, 1);
  assert.equal((await perRole.PARENT.ref.get()).get('status'), 'SENT');
  for (const message of requests) {
    assert.deepEqual(message.notification, { title: 'Learnify', body: 'Open Learnify to view a classroom update.' });
    assert.deepEqual(message.data, { destination: 'classroom-inbox' });
    assert.ok(!JSON.stringify(message).includes(classId));
  }
  const tutorTargets = [];
  await dispatchClassPush(perRole.TUTOR.id, async message => { tutorTargets.push(message.fid); });
  assert.deepEqual(tutorTargets, [fid('t')]);

  await approvedCall('revokeGuardianLink', f.parent, { studentUid: f.student });
  await dispatchClassPush(perRole.STUDENT.id, async () => assert.fail('Revoked class should not send'));
  assert.equal((await perRole.STUDENT.ref.get()).get('status'), 'SKIPPED');
});

test('FCM registration bounds device count and invalid installs are retired', async () => {
  const { dispatchClassPush } = require('../functions/lib/classroom/push');
  const f = await classroomFixture('push-device-cap');
  const classId = f.classId;
  const idFor = n => 'd'.repeat(20) + String(n).padStart(2, '0');
  for (let i = 0; i < 5; i += 1) {
    await approvedCall('registerClassPushInstallation', f.parent, { fid: idFor(i), platform: 'android' });
  }
  assert.equal((await call('registerClassPushInstallation', tokens[f.parent], { fid: idFor(5), platform: 'android' })).status, 429);
  await approvedCall('unregisterClassPushInstallation', f.parent, { fid: idFor(4) });
  await approvedCall('registerClassPushInstallation', f.parent, { fid: idFor(5), platform: 'android' });
  await approvedCall('createClass', f.parent, { bookingId: classId });
  await approvedCall('cancelClass', f.parent, { classId });
  const jobs = await firestore.collection('classroomPushJobs').where('classId', '==', classId).get();
  const parentJob = jobs.docs.find(doc => doc.get('role') === 'PARENT');
  await dispatchClassPush(parentJob.id, async message => {
    if (message.fid === idFor(0)) throw Object.assign(new Error('Synthetic unregistered install'), { code: 'messaging/registration-token-not-registered' });
  });
  assert.equal((await parentJob.ref.get()).get('status'), 'SENT');
  const installations = await firestore.collection('classroomPushInstallations').where('uid', '==', f.parent).get();
  assert.equal(installations.size, 4);
  assert.ok(!installations.docs.some(doc => doc.get('fid') === idFor(0)));
});

test('listing booking requires guardian approval, snapshots the rate and opens the confirmed classroom', async () => {
  const { randomUUID } = require('node:crypto');
  const f = await classroomFixture('listing-booking');
  const listingId = randomUUID();
  await firestore.doc(`tutorProfiles/${f.tutor}`).update({ displayName: 'Sample booking tutor' });
  const listing = {
    listingId, subject: 'Mathematics', grades: [10], syllabus: 'National', language: 'English',
    hourlyRateMinor: 160000, availability: Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, start: '09:00', end: '18:00' })),
  };
  await approvedCall('publishListing', f.tutor, listing);
  const day = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);
  const startsAt = `${day}T05:30:00.000Z`;
  const bookingId = randomUUID();
  const request = { bookingId, studentUid: f.student, listingId, startsAt, durationMinutes: 45 };
  assert.equal((await call('requestListingBooking', tokens[f.student], request)).status, 403);
  assert.equal((await call('requestListingBooking', tokens.parent, request)).status, 403);
  assert.equal((await call('requestListingBooking', tokens[f.parent], { ...request, startsAt: `${day}T15:30:00.000Z` })).status, 400);
  const first = await approvedCall('requestListingBooking', f.parent, { ...request, hourlyRateMinor: 1 });
  assert.equal(first.status, 'REQUESTED');
  assert.equal(first.hourlyRateMinor, 160000);
  assert.equal(first.classId, null);
  assert.deepEqual(await approvedCall('requestListingBooking', f.parent, request), first);
  assert.deepEqual((await approvedCall('listClassBookings', f.student)).bookings, []);
  assert.equal((await call('respondToListingBooking', tokens.tutor, { bookingId, accept: true })).status, 403);
  const approval = { bookingId, startsAt, endsAt: first.endsAt, hourlyRateMinor: first.hourlyRateMinor };
  assert.equal((await call('approveListingBooking', tokens[f.parent], approval)).status, 400);
  await approvedCall('updateListing', f.tutor, { ...listing, hourlyRateMinor: 200000 });
  assert.equal((await approvedCall('respondToListingBooking', f.tutor, { bookingId, accept: true })).hourlyRateMinor, 160000);
  assert.equal((await call('getClassDetails', tokens[f.student], { classId: bookingId })).status, 403);
  assert.equal((await call('approveListingBooking', tokens[f.parent], { ...approval, hourlyRateMinor: 200000 })).status, 400);
  assert.equal((await call('approveListingBooking', tokens[f.parent], { ...approval, startsAt: first.endsAt })).status, 400);
  const approvals = await Promise.all([0, 1].map(() => call('approveListingBooking', tokens[f.parent], approval)));
  assert.deepEqual(approvals.map(response => response.status), [200, 200]);
  assert.ok(approvals.every(response => response.body.result.classId === bookingId));
  assert.equal((await approvedCall('listClassBookings', f.student)).bookings[0].hourlyRateMinor, 160000);
  assert.equal((await approvedCall('getClassDetails', f.student, { classId: bookingId })).status, 'CONFIRMED');

  const overlap = await approvedCall('requestListingBooking', f.parent, { ...request, bookingId: randomUUID() });
  await approvedCall('respondToListingBooking', f.tutor, { bookingId: overlap.bookingId, accept: true });
  const conflict = { bookingId: overlap.bookingId, startsAt, endsAt: overlap.endsAt, hourlyRateMinor: overlap.hourlyRateMinor };
  assert.equal((await call('approveListingBooking', tokens[f.parent], conflict)).status, 409);
  await approvedCall('cancelClass', f.parent, { classId: bookingId });
  const cancelled = (await approvedCall('listClassBookings', f.parent)).bookings.find(item => item.bookingId === bookingId);
  assert.equal(cancelled.status, 'CANCELLED');
  await approvedCall('approveListingBooking', f.parent, conflict);
  assert.equal((await approvedCall('getClassDetails', f.student, { classId: overlap.bookingId })).status, 'CONFIRMED');

  const declined = await approvedCall('requestListingBooking', f.parent, { ...request, bookingId: randomUUID() });
  assert.equal((await approvedCall('respondToListingBooking', f.tutor, { bookingId: declined.bookingId, accept: false })).status, 'DECLINED');
  assert.equal((await call('approveListingBooking', tokens[f.parent], { ...conflict, bookingId: declined.bookingId })).status, 400);
  await approvedCall('revokeGuardianLink', f.parent, { studentUid: f.student });
  assert.deepEqual((await approvedCall('listClassBookings', f.student)).bookings, []);
  assert.equal((await call('getClassDetails', tokens[f.student], { classId: overlap.bookingId })).status, 403);
});

test('parent requests hide family data and accept only one tutor proposal into classroom bookings', async () => {
  const { randomUUID } = require('node:crypto');
  const f = await classroomFixture('parent-request');
  const otherTutor = 'parent-request-other-tutor';
  await createAccount(otherTutor, { role: 'TUTOR' });
  await firestore.doc(`tutorProfiles/${f.tutor}`).update({ displayName: 'First tutor' });
  await firestore.doc(`tutorProfiles/${otherTutor}`).set({ displayName: 'Other tutor', verified: true });
  await firestore.doc(`tutorVerification/${otherTutor}`).set({ status: 'APPROVED' });
  const day = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);
  const requestId = randomUUID();
  const input = {
    requestId, studentUid: f.student, subject: 'Mathematics', topic: 'Algebra',
    language: 'English', startsAt: `${day}T05:30:00.000Z`, durationMinutes: 45, budgetMinor: 180000,
  };
  assert.equal((await call('publishRequest', tokens.parent, input)).status, 403);
  assert.equal((await call('publishRequest', tokens[f.parent], { ...input, topic: 'Private School' })).status, 400);
  const published = await approvedCall('publishRequest', f.parent, input);
  assert.deepEqual(await approvedCall('publishRequest', f.parent, input), published);
  assert.equal((await call('browseOpenRequests', tokens[f.student])).status, 403);
  const browse = async tutor => (await approvedCall('browseOpenRequests', tutor)).requests.find(item => item.requestId === requestId);
  assert.deepEqual(await browse(f.tutor), { ...published, ownApplication: null });
  assert.equal((await call('listRequestApplications', tokens.parent, { requestId })).status, 403);
  const proposal = { requestId, version: 1, startsAt: input.startsAt, hourlyRateMinor: 150000, intro: 'I teach algebra.', plan: 'Practise equations.' };
  assert.equal((await call('applyToRequest', tokens[f.tutor], { ...proposal, hourlyRateMinor: 190000 })).status, 400);
  await approvedCall('applyToRequest', f.tutor, proposal);
  assert.equal((await browse(otherTutor)).ownApplication, null);
  assert.equal((await approvedCall('listOwnRequestApplications', f.tutor)).applications[0].status, 'PENDING');
  assert.equal((await approvedCall('withdrawRequestApplication', f.tutor, { requestId })).status, 'WITHDRAWN');
  await approvedCall('applyToRequest', f.tutor, proposal);
  const edited = await approvedCall('updateRequest', f.parent, { ...input, action: 'EDIT', version: 1, topic: 'Geometry' });
  assert.equal(edited.version, 2);
  assert.equal((await browse(f.tutor)).ownApplication.status, 'REJECTED');
  assert.equal((await call('applyToRequest', tokens[otherTutor], proposal)).status, 400);
  for (const tutor of [f.tutor, otherTutor]) {
    await approvedCall('applyToRequest', tutor, { ...proposal, version: 2, hourlyRateMinor: tutor === f.tutor ? 150000 : 160000 });
  }
  const { applications } = await approvedCall('listRequestApplications', f.parent, { requestId });
  assert.equal(applications.length, 2);
  const selection = applications.map(entry => ({ ...entry, version: 2 }));
  assert.equal((await call('acceptRequestApplication', tokens[f.parent], { ...selection[0], hourlyRateMinor: 1 })).status, 400);
  const results = await Promise.all(selection.map(entry => call('acceptRequestApplication', tokens[f.parent], entry)));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 400]);
  const winner = results.findIndex(result => result.status === 200);
  const { bookingId } = results[winner].body.result;
  assert.deepEqual(await approvedCall('acceptRequestApplication', f.parent, selection[winner]), { bookingId, requestId });
  assert.equal((await firestore.collection('bookings').where('requestId', '==', requestId).get()).size, 1);
  const statuses = (await approvedCall('listRequestApplications', f.parent, { requestId })).applications.map(entry => entry.status).sort();
  assert.deepEqual(statuses, ['ACCEPTED', 'REJECTED']);
  assert.equal(await browse(f.tutor), undefined);
  const booking = (await approvedCall('listClassBookings', f.parent)).bookings.find(item => item.bookingId === bookingId);
  assert.equal(booking.hourlyRateMinor, selection[winner].hourlyRateMinor);
  assert.equal(booking.status, 'ACCEPTED');
  assert.equal((await call('getClassDetails', tokens[f.student], { classId: bookingId })).status, 403);
  await approvedCall('approveListingBooking', f.parent, { ...selection[winner], bookingId });
  assert.equal((await approvedCall('getClassDetails', f.student, { classId: bookingId })).status, 'CONFIRMED');

  const later = { ...input, requestId: randomUUID() };
  await approvedCall('publishRequest', f.parent, later);
  await approvedCall('updateRequest', f.parent, { requestId: later.requestId, action: 'CLOSE' });
  assert.equal((await approvedCall('listOwnRequests', f.parent)).requests.find(item => item.requestId === later.requestId).status, 'CLOSED');
});

test('class assignments support a tutor, student and guardian workflow with private, retry-safe submission', async () => {
  const family = await classroomFixture('assignment-flow');
  const outsider = await classroomFixture('assignment-outsider');
  const classId = family.classId;
  const assignmentId = 'explain-equations';
  const target = { classId, assignmentId };
  const task = { ...target, title: 'Two-step equations', instructions: 'Solve 2x + 3 = 9 and explain each step.' };
  const answer = { ...target, text: 'Subtract 3, then divide by 2. x = 3.' };
  const room = firestore.doc(`classes/${classId}`);
  assert.equal((await call('createClassAssignment', tokens[family.tutor], task)).status, 403);
  await room.set({ ...family.booking, status: 'COMPLETED' });
  for (const role of ['student', 'parent']) {
    assert.equal((await call('createClassAssignment', tokens[family[role]], task)).status, 403);
  }
  for (const role of ['student', 'parent', 'tutor']) {
    assert.equal((await call('listClassAssignments', tokens[outsider[role]], { classId })).status, 403);
  }
  assert.equal((await call('createClassAssignment', tokens[outsider.tutor], task)).status, 403);
  const created = await approvedCall('createClassAssignment', family.tutor, task);
  assert.equal(created.submission, null);
  assert.deepEqual(await approvedCall('createClassAssignment', family.tutor, task), created);
  assert.equal((await call('reviewClassAssignment', tokens[family.tutor], target)).status, 400);
  assert.equal((await call('submitClassAssignment', tokens[family.parent], answer)).status, 403);
  assert.equal((await call('submitClassAssignment', tokens[outsider.student], answer)).status, 403);
  const submits = await Promise.all([0, 1].map(() => approvedCall('submitClassAssignment', family.student, answer)));
  assert.deepEqual(submits[0], submits[1]);
  assert.equal(submits[0].submission.text, answer.text);
  assert.equal((await call('submitClassAssignment', tokens[family.student], { ...answer, text: 'A different answer' })).status, 400);
  assert.equal((await call('reviewClassAssignment', tokens[outsider.tutor], target)).status, 403);
  const reviewed = await approvedCall('reviewClassAssignment', family.tutor, target);
  assert.ok(reviewed.submission.reviewedAt);
  assert.deepEqual(await approvedCall('reviewClassAssignment', family.tutor, target), reviewed);
  for (const role of ['student', 'parent', 'tutor']) {
    const page = await approvedCall('listClassAssignments', family[role], { classId });
    assert.deepEqual(page.assignments, [reviewed]);
    assert.equal(page.writable, role !== 'parent');
  }
  const direct = await fetch(`http://${localHosts[1]}/v1/projects/${projectId}/databases/(default)/documents/classes/${classId}/assignments/${assignmentId}`,
    { headers: headers(tokens[family.student]) });
  assert.equal(direct.status, 403);
  await room.update({ status: 'CANCELLED' });
  assert.equal((await call('createClassAssignment', tokens[family.tutor], { ...task, assignmentId: 'second-task' })).status, 400);
  assert.equal((await approvedCall('listClassAssignments', family.parent, { classId })).assignments.length, 1);
  await approvedCall('revokeGuardianLink', family.parent, { studentUid: family.student });
  for (const role of ['student', 'parent', 'tutor']) {
    assert.equal((await call('listClassAssignments', tokens[family[role]], { classId })).status, 403);
  }
});
