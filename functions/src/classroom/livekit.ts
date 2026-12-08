import { AccessToken, RoomServiceClient, TrackSource } from 'livekit-server-sdk';
import { FieldValue, getFirestore, type Transaction } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import type { Actor, Classroom } from './access';

type Credentials = { serverUrl: string; apiKey: string; apiSecret: string };
const tokenLifetimeSeconds = 45;

export function canUseLiveKit(classroom: Classroom) {
  return classroom.mediaDiagnostic === true &&
    classroom.tutorUid === 'classroom-demo-tutor' &&
    classroom.studentUid === 'classroom-demo-student' &&
    classroom.bookingParentUid === 'classroom-demo-parent';
}

export function liveKitCredentials(): Credentials | undefined {
  if (process.env.FUNCTIONS_EMULATOR !== 'true' || process.env.GCLOUD_PROJECT !== 'demo-learnify') return;
  const { LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET } = process.env;
  if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) return;
  try {
    const endpoint = new URL(LIVEKIT_URL);
    if (endpoint.protocol !== 'wss:' || endpoint.username || endpoint.password ||
        endpoint.pathname !== '/' || endpoint.search || endpoint.hash) return;
    return { serverUrl: endpoint.origin, apiKey: LIVEKIT_API_KEY, apiSecret: LIVEKIT_API_SECRET };
  } catch {
    return;
  }
}

export function requireLiveKit() {
  const config = liveKitCredentials();
  if (process.env.CLASSROOM_LIVEKIT_DEV !== 'true' || !config) {
    throw new HttpsError('failed-precondition', 'The synthetic LiveKit diagnostic is disabled or missing its server configuration.');
  }
  return config;
}

function rooms(config: Credentials) {
  return new RoomServiceClient(config.serverUrl.replace(/^wss:/, 'https:'), config.apiKey, config.apiSecret, { requestTimeout: 8 });
}

export async function ensureRoom(config: Credentials, roomName: string) {
  try {
    await rooms(config).createRoom({ name: roomName, maxParticipants: 3, emptyTimeout: 30, departureTimeout: 15 });
  } catch {
    throw new HttpsError('unavailable', 'LiveKit could not prepare the development room.');
  }
}

export async function signAdmission(config: Credentials, actor: Actor, roomName: string, deadline: number) {
  const now = Date.now();
  const ttl = Math.min(tokenLifetimeSeconds, Math.floor((deadline - now) / 1000));
  if (ttl <= 0) throw new HttpsError('failed-precondition', 'The classroom join window has closed.');
  const canPublish = actor.role !== 'PARENT';
  const token = new AccessToken(config.apiKey, config.apiSecret, {
    identity: actor.uid, name: actor.role === 'PARENT' ? 'Observer' : actor.role === 'TUTOR' ? 'Tutor' : 'Student', ttl,
  });
  token.addGrant({
    room: roomName, roomJoin: true, canSubscribe: true, canPublish, canPublishData: false,
    ...(canPublish && { canPublishSources: [TrackSource.CAMERA, TrackSource.MICROPHONE] }),
  });
  return { provider: 'livekit', serverUrl: config.serverUrl, participantToken: await token.toJwt(),
    expiresAt: new Date(now + ttl * 1000).toISOString(), canSubscribe: true, canPublish, canPublishData: false } as const;
}

export function queueLiveKitCleanup(tx: Transaction, key: string, roomName: string, participantUid?: string) {
  tx.set(getFirestore().doc(`liveKitCleanup/${key}`), {
    roomName, participantUid: participantUid ?? null, createdAt: FieldValue.serverTimestamp(),
  });
}

export async function cleanLiveKitRoom(key: string) {
  const config = liveKitCredentials();
  if (!config) return;
  const ref = getFirestore().doc(`liveKitCleanup/${key}`);
  const job = await ref.get();
  if (!job.exists) return;
  const service = rooms(config);
  try {
    const participantUid = job.get('participantUid');
    if (typeof participantUid === 'string') {
      // Cloud's default cutoff allows clock skew. Explicitly invalidate existing tokens.
      const revokeTokenTs = BigInt(Math.floor(Date.now() / 1000) + 1);
      await service.removeParticipant(job.get('roomName'), participantUid, { revokeTokenTs });
    } else await service.deleteRoom(job.get('roomName'));
  } catch (error) {
    if ((error as { status?: number }).status !== 404) {
      await getFirestore().runTransaction(async tx => {
        if ((await tx.get(ref)).exists) tx.update(ref, { attempts: FieldValue.increment(1), lastAttemptAt: FieldValue.serverTimestamp() });
      });
      return;
    }
  }
  await ref.delete();
}
