import { createHash, randomUUID } from 'node:crypto';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { getMessaging, type FidMessage } from 'firebase-admin/messaging';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { classroomActor, dataFields, deny, type Role } from './access';
import { eligibleClassNotice, type Notice } from './notifications';

const maxDevices = 5;
const maxAttempts = 4;
const dayMs = 86_400_000;
const demoAccounts = ['classroom-demo-parent', 'classroom-demo-student', 'classroom-demo-tutor'];
const options = { maxInstances: 2 };
const installations = () => getFirestore().collection('classroomPushInstallations');
const installationKey = (fid: string) => createHash('sha256').update(fid).digest('hex');

function readFid(input: unknown) {
  if (typeof input !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(input)) {
    throw new HttpsError('invalid-argument', 'Provide a valid Firebase installation ID.');
  }
  return input;
}

function registrationAllowed(uid: string) {
  if (process.env.GCLOUD_PROJECT !== 'demo-learnify-test' && !demoAccounts.includes(uid)) deny();
}

export const registerClassPushInstallation = onCall(options, async request => {
  const actor = await classroomActor(request);
  registrationAllowed(actor.uid);
  const { fid: input, platform } = dataFields(request.data);
  const fid = readFid(input);
  if (platform !== 'ios' && platform !== 'android') {
    throw new HttpsError('invalid-argument', 'Choose an iOS or Android installation.');
  }
  const db = getFirestore();
  const ref = installations().doc(installationKey(fid));
  await db.runTransaction(async tx => {
    const user = await tx.get(db.doc(`users/${actor.uid}`));
    if (user.get('status') !== 'ACTIVE' || user.get('role') !== actor.role) deny();
    const owned = await tx.get(installations().where('uid', '==', actor.uid).limit(maxDevices));
    if (owned.size >= maxDevices && !owned.docs.some(doc => doc.id === ref.id)) {
      throw new HttpsError('resource-exhausted', 'Remove a device before registering another one.');
    }
    tx.set(ref, { fid, uid: actor.uid, platform, revision: randomUUID(), updatedAt: Timestamp.now() });
  });
  return { registered: true };
});

export const unregisterClassPushInstallation = onCall(options, async request => {
  const actor = await classroomActor(request);
  registrationAllowed(actor.uid);
  const fid = readFid(dataFields(request.data).fid);
  const ref = installations().doc(installationKey(fid));
  await getFirestore().runTransaction(async tx => {
    if ((await tx.get(ref)).get('uid') === actor.uid) tx.delete(ref);
  });
  return { registered: false };
});

type PushJob = {
  uid: string; role: Role; classId: string; kind: Notice; createdAt: Timestamp;
  nextAttemptAt: Timestamp; attempts: number; sent?: string[]; lease?: string;
};
type Sender = (message: FidMessage) => Promise<unknown>;

function payload(fid: string): FidMessage {
  return {
    fid,
    notification: { title: 'Learnify', body: 'Open Learnify to view a classroom update.' },
    data: { destination: 'classroom-inbox' },
    android: { ttl: 15 * 60_000, notification: { tag: 'learnify-classroom' } },
    apns: { headers: { 'apns-collapse-id': 'learnify-classroom', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 15 * 60) } },
  };
}

async function activeFirebaseAccount(uid: string) {
  try {
    const user = await getAuth().getUser(uid);
    return user.emailVerified && !user.disabled;
  } catch (error) {
    if ((error as { code?: string }).code === 'auth/user-not-found') return false;
    throw error;
  }
}

export async function dispatchClassPush(jobId: string, send: Sender) {
  const db = getFirestore();
  const ref = db.doc(`classroomPushJobs/${jobId}`);
  const lease = randomUUID();
  const job = await db.runTransaction(async tx => {
    const data = (await tx.get(ref)).data() as PushJob | undefined;
    if (!(data?.nextAttemptAt instanceof Timestamp) || data.nextAttemptAt.toMillis() > Date.now()) return;
    if (Date.now() - data.createdAt.toMillis() >= dayMs || data.attempts >= maxAttempts) {
      tx.update(ref, { status: 'EXPIRED', nextAttemptAt: FieldValue.delete(), lease: FieldValue.delete() });
      return;
    }
    const actor = { uid: data.uid, role: data.role };
    if (!(await eligibleClassNotice(tx, actor, data.classId, data.kind))) {
      tx.update(ref, { status: 'SKIPPED', nextAttemptAt: FieldValue.delete(), lease: FieldValue.delete() });
      return;
    }
    tx.update(ref, { lease, nextAttemptAt: Timestamp.fromMillis(Date.now() + 2 * 60_000), attempts: data.attempts + 1 });
    return data;
  });
  if (!job) return;

  const sent = new Set(job.sent ?? []);
  let retry = false;
  try {
    if (await activeFirebaseAccount(job.uid)) {
      const devices = await installations().where('uid', '==', job.uid).limit(maxDevices).get();
      for (const prior of devices.docs) {
        if (sent.has(prior.id)) continue;
        const target = await db.runTransaction(async tx => {
          const [current, activeJob] = await tx.getAll(prior.ref, ref);
          if (activeJob.get('lease') !== lease || current.get('uid') !== job.uid ||
              !(await eligibleClassNotice(tx, { uid: job.uid, role: job.role }, job.classId, job.kind))) return;
          return { fid: current.get('fid') as string, revision: current.get('revision') };
        });
        if (!target) continue;
        try {
          await send(payload(target.fid));
          sent.add(prior.id);
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
            await db.runTransaction(async tx => {
              if ((await tx.get(prior.ref)).get('revision') === target.revision) tx.delete(prior.ref);
            });
          } else {
            retry = true;
          }
        }
      }
    }
  } catch {
    retry = true;
  }

  await db.runTransaction(async tx => {
    if ((await tx.get(ref)).get('lease') !== lease) return;
    const retryAt = Timestamp.fromMillis(Date.now() + Math.min(30, 2 ** job.attempts) * 60_000);
    tx.update(ref, {
      status: retry ? 'PENDING' : sent.size ? 'SENT' : 'SKIPPED',
      sent: [...sent], lease: FieldValue.delete(),
      nextAttemptAt: retry ? retryAt : FieldValue.delete(),
    });
  });
}

function configuredSender(): Sender | undefined {
  if (process.env.FUNCTIONS_EMULATOR !== 'true' || process.env.GCLOUD_PROJECT !== 'demo-learnify' ||
      process.env.CLASSROOM_FCM_DEV !== 'true') return;
  const { CLASSROOM_FCM_PROJECT_ID: projectId, CLASSROOM_FCM_SERVICE_ACCOUNT: raw } = process.env;
  if (!projectId || projectId.startsWith('demo-') || !raw) return;
  try {
    const account = JSON.parse(raw);
    if (account.type !== 'service_account' || account.project_id !== projectId ||
        typeof account.client_email !== 'string' || typeof account.private_key !== 'string') return;
    const name = 'learnify-development-push';
    const app = getApps().find(item => item.name === name) ?? initializeApp({
      projectId, credential: cert({ projectId, clientEmail: account.client_email, privateKey: account.private_key }),
    }, name);
    return message => getMessaging(app).send(message);
  } catch {
    return;
  }
}

export const deliverClassPushNotifications = onSchedule('every 5 minutes', async () => {
  const send = configuredSender();
  if (!send) return;
  const page = await getFirestore().collection('classroomPushJobs')
    .where('nextAttemptAt', '<=', Timestamp.now()).orderBy('nextAttemptAt').limit(20).get();
  for (const doc of page.docs) {
    if (demoAccounts.includes(doc.get('uid'))) await dispatchClassPush(doc.id, send);
    else await doc.ref.update({ status: 'SKIPPED', nextAttemptAt: FieldValue.delete() });
  }
});
