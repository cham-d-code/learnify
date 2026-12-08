const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore } = require('firebase-admin/firestore');

const projectId = 'demo-learnify';
const uid = 'demo-camera-tutor';
const email = 'camera-tutor@example.test';
const password = 'Learnify-local-camera-123';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8085';

async function main() {
  const hub = await fetch('http://127.0.0.1:4400/emulators');
  const emulators = hub.ok ? await hub.json() : {};
  if (emulators.auth?.port !== 9099 || emulators.firestore?.port !== 8085) {
    throw new Error('Start the demo-learnify emulators before seeding the sample tutor.');
  }
  const app = initializeApp({ projectId });
  try {
    const auth = getAuth(app);
    try {
      const account = await auth.getUser(uid);
      if (account.email !== email) throw new Error('Sample account UID is already in use.');
    } catch (error) {
      if (error.code !== 'auth/user-not-found') throw error;
      await auth.createUser({ uid, email, password, emailVerified: true });
    }
    await auth.setCustomUserClaims(uid, { role: 'TUTOR' });
    const db = getFirestore(app);
    const batch = db.batch();
    batch.set(db.doc(`users/${uid}`), { role: 'TUTOR', status: 'ACTIVE' }, { merge: true });
    batch.set(db.doc(`tutorIdentity/${uid}`), {
      synthetic: true, legalName: 'Sample Camera Tutor', nic: 'SAMPLE-NIC',
      mobile: 'SAMPLE-MOBILE', qualifications: ['Sample certificate'],
    });
    batch.set(db.doc(`tutorProfileCandidates/${uid}`), {
      synthetic: true, photoRequired: true, displayName: 'Sample Maths Tutor',
      bio: 'Sample tutor for the Learnify camera preview.', qualificationSummary: 'Sample mathematics degree',
      highestAcademicLevel: 'BACHELORS', subjects: ['Mathematics'], grades: [8, 9, 10], languages: ['English'],
    });
    await batch.commit();
    console.log('Sample tutor ready. Open Tutor → Profile photo in the Expo app.');
  } finally {
    await deleteApp(app);
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
