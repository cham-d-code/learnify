const { randomUUID } = require('node:crypto');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore, Timestamp } = require('firebase-admin/firestore');

const projectId = 'demo-learnify';
const password = 'Learnify-local-classroom-123';
const marketplace = process.argv.includes('--marketplace');
const recordingDiagnostic = process.argv.includes('--egress');
const mediaDiagnostic = recordingDiagnostic || process.argv.includes('--livekit');
const classroomRoles = ['PARENT', 'STUDENT', 'TUTOR'];
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';

async function main() {
  const response = await fetch('http://127.0.0.1:4400/emulators');
  const emulators = await response.json();
  if (emulators.auth?.port !== 9099 || emulators.firestore?.host !== '127.0.0.1' || !Number.isInteger(emulators.firestore.port)) {
    throw new Error('Start the Learnify demo emulators first.');
  }
  process.env.FIRESTORE_EMULATOR_HOST = `127.0.0.1:${emulators.firestore.port}`;
  const app = initializeApp({ projectId });
  try {
    const auth = getAuth(app);
    const db = getFirestore(app);
    const uid = role => `classroom-demo-${role.toLowerCase()}`;
    const identities = db.batch();
    for (const role of classroomRoles) {
      const id = uid(role);
      const email = `${id}@example.test`;
      try {
        const account = await auth.getUser(id);
        if (account.email !== email) throw new Error('Classroom sample UID is already in use.');
      } catch (error) {
        if (error.code !== 'auth/user-not-found') throw error;
        await auth.createUser({ uid: id, email, password, emailVerified: true });
      }
      await auth.setCustomUserClaims(id, { role });
      identities.set(db.doc(`users/${id}`), { role, status: 'ACTIVE' }, { merge: true });
    }
    const parentUid = uid('PARENT');
    const tutorUid = uid('TUTOR');
    const studentUid = uid('STUDENT');
    identities.set(db.doc(`guardianApprovals/${studentUid}`), { parentUid, status: 'VERIFIED' });
    identities.set(db.doc(`guardianLinks/${studentUid}`), {
      parentUid, studentUid, status: 'ACTIVE', permissions: { approveBookings: true }, verifiedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    identities.set(db.doc(`studentProfiles/${studentUid}`), { displayName: 'Sample student', grade: 10, language: 'English' });
    identities.set(db.doc(`tutorVerification/${tutorUid}`), { status: 'APPROVED' });
    identities.set(db.doc(`tutorProfiles/${tutorUid}`), { displayName: 'Sample classroom tutor', verified: true });
    identities.set(db.doc('classroomConfig/default'), { enabled: true });
    await identities.commit();

    if (marketplace) {
      const listingId = 'd884da1c-2e68-431e-88a8-7c589cf09101';
      if (!(await db.doc(`listings/${listingId}`).get()).exists) {
        const authResponse = await fetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: `${tutorUid}@example.test`, password, returnSecureToken: true }),
        });
        const { idToken } = await authResponse.json();
        if (!authResponse.ok || !idToken) throw new Error('Could not authenticate the sample tutor.');
        const response = await fetch('http://127.0.0.1:5001/demo-learnify/us-central1/publishListing', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
          body: JSON.stringify({ data: {
            listingId, subject: 'Mathematics', grades: [10], syllabus: 'Sri Lankan national', language: 'English',
            remark: 'Past-paper practice available.', hourlyRateMinor: 180000,
            availability: Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, start: '09:00', end: '20:00' })),
          } }),
        });
        if (!response.ok) throw new Error((await response.json()).error?.message ?? 'Could not publish the sample listing.');
      }
      console.log('Sample marketplace listing ready. Open Class bookings as Parent.');
      return;
    }

    const bookingId = await db.runTransaction(async tx => {
      const pointer = db.doc(recordingDiagnostic ? 'classroomDemo/egress' : mediaDiagnostic ? 'classroomDemo/livekit' : 'classroomDemo/current');
      const prior = await tx.get(pointer);
      const existingId = prior.get('bookingId');
      if (typeof existingId === 'string') {
        const [room, booking] = await tx.getAll(db.doc(`classes/${existingId}`), db.doc(`bookings/${existingId}`));
        const endsAt = booking.get('endsAt');
        const reusable = !room.exists || ['REQUESTED', 'CONFIRMED', 'STARTING', 'LIVE'].includes(room.get('status'));
        if (reusable && endsAt instanceof Timestamp && endsAt.toMillis() > Date.now()) {
          return existingId;
        }
      }
      const id = randomUUID();
      const startsAt = Date.now() + 2 * 60_000;
      tx.create(db.doc(`bookings/${id}`), {
        tutorUid, studentUid, bookingParentUid: parentUid, startsAt: Timestamp.fromMillis(startsAt),
        endsAt: Timestamp.fromMillis(startsAt + 30 * 60_000), status: 'ACCEPTED', parentApproved: true,
        paymentRequired: false, mediaDiagnostic, recordingDiagnostic, grade: 10, subject: 'Mathematics',
      });
      tx.set(pointer, { bookingId: id });
      return id;
    });
    console.log(`Sample booking ID: ${bookingId}`);
  } finally {
    await deleteApp(app);
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
