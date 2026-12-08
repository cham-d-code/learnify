import { queueClassNotice } from './notifications';
import { createHash, randomUUID } from 'node:crypto';
import { FieldValue, getFirestore, Timestamp, type DocumentData, type Transaction } from 'firebase-admin/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { EgressClient, EgressStatus, EncodedFileOutput, EncodedFileType, EncodingOptions, GCPUpload, WebhookReceiver, type EgressInfo } from 'livekit-server-sdk';
import { precondition, requireClassAccess, type Classroom } from './access';
import { cleanLiveKitRoom, ensureRoom, liveKitCredentials, queueLiveKitCleanup, requireLiveKit } from './livekit';
import { recordingDestination, recordingObject } from './recordingStorage';
import { applyAttendanceEvent } from './attendance';

const recordings = () => getFirestore().collection('recordings');
const bindings = () => getFirestore().collection('liveKitRecordingRooms');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function egressClient(config: ReturnType<typeof requireLiveKit>) {
  return new EgressClient(config.serverUrl.replace(/^wss:/, 'https:'), config.apiKey, config.apiSecret, { requestTimeout: 10 });
}

export function egressConfiguration() {
  if (process.env.CLASSROOM_EGRESS_DEV !== 'true') precondition('The synthetic recording diagnostic is disabled.');
  return { config: requireLiveKit(), destination: recordingDestination() };
}

export function reserveEgress(tx: Transaction, classId: string, classroom: Classroom, bucket: string) {
  const operationId = randomUUID();
  const objectPath = `recordings/${classId}/${operationId}.mp4`;
  tx.create(recordings().doc(classId), {
    operationId, objectPath, bucket, storage: 'livekit-gcs', synthetic: true,
    status: 'STARTING', createdAt: FieldValue.serverTimestamp(),
  });
  tx.create(bindings().doc(classroom.roomName), { classId, operationId });
  return { operationId, objectPath };
}

export async function requestEgress(classId: string, roomName: string, operation: { operationId: string; objectPath: string },
  setup: ReturnType<typeof egressConfiguration>) {
  const ref = recordings().doc(classId);
  try {
    await ensureRoom(setup.config, roomName);
    if ((await ref.get()).get('status') !== 'STARTING') {
      await cleanLiveKitRoom(classId);
      return;
    }
    const result = await egressClient(setup.config).startRoomCompositeEgress(roomName,
      new EncodedFileOutput({
        fileType: EncodedFileType.MP4, filepath: operation.objectPath, disableManifest: true,
        output: { case: 'gcp', value: new GCPUpload({ bucket: setup.destination.bucket, credentials: setup.destination.raw }) },
      }), { layout: 'grid', encodingOptions: new EncodingOptions({ width: 640, height: 360, framerate: 24, videoBitrate: 700 }) });
    if (!result.egressId) throw new Error('Missing provider receipt');
    const closed = await getFirestore().runTransaction(async tx => {
      const current = await tx.get(ref);
      if (current.get('operationId') !== operation.operationId) return;
      tx.update(ref, { egressId: result.egressId, startReceiptAt: FieldValue.serverTimestamp() });
      return !['STARTING', 'RECORDING'].includes(current.get('status'));
    });
    if (closed) {
      await stopRecordingTransport(classId);
      await cleanLiveKitRoom(classId);
    }
  } catch {
    // A timeout is ambiguous. Never issue a second Start request for this class.
    await ref.update({ lastStartError: 'START_RECEIPT_UNAVAILABLE' });
  }
}

export async function stopRecordingTransport(classId: string) {
  const config = liveKitCredentials();
  if (!config) return;
  const recording = await recordings().doc(classId).get();
  if (recording.get('storage') !== 'livekit-gcs' || recording.get('providerEnded') === true) return;
  try {
    const bound = recording.get('egressId');
    if (typeof bound === 'string') {
      await egressClient(config).stopEgress(bound);
    } else {
      const binding = await getFirestore().doc(`classes/${classId}`).get();
      const roomName = binding.get('roomName');
      if (typeof roomName !== 'string') return;
      const streams = await egressClient(config).listEgress({ roomName, active: true });
      await Promise.all(streams.map(stream => egressClient(config).stopEgress(stream.egressId)));
    }
  } catch { /* Room cleanup still proceeds. The watchdog can retry. */ }
}

function matchesOutput(info: EgressInfo, recording: DocumentData) {
  if (info.fileResults.length !== 1) return false;
  const file = info.fileResults[0];
  return file.filename === recording.objectPath ||
    file.location === `gs://${recording.bucket}/${recording.objectPath}` ||
    file.location === `https://storage.googleapis.com/${recording.bucket}/${recording.objectPath}`;
}

async function hasRecordingObject(classId: string, recording: DocumentData) {
  try {
    const [metadata] = await recordingObject(classId, recording).getMetadata();
    return metadata.contentType === 'video/mp4' && Number(metadata.size) > 0;
  } catch (error) {
    if ((error as { code?: number }).code === 404) return false;
    throw error;
  }
}

export async function applyEgressEvent(eventId: string, info: EgressInfo, verifyObject = hasRecordingObject) {
  if (!info.roomName || !/^[A-Za-z0-9_-]{1,128}$/.test(info.roomName) || !info.egressId) return 'ignored';
  const db = getFirestore();
  const binding = await bindings().doc(info.roomName).get();
  const classId = binding.get('classId');
  if (typeof classId !== 'string') return 'ignored';
  const classRef = db.doc(`classes/${classId}`);
  const recordRef = recordings().doc(classId);
  const event = db.doc(`liveKitEgressEvents/${hash(eventId)}`);
  const terminal = [EgressStatus.EGRESS_COMPLETE, EgressStatus.EGRESS_ABORTED, EgressStatus.EGRESS_FAILED, EgressStatus.EGRESS_LIMIT_REACHED].includes(info.status);
  if (!terminal && info.status !== EgressStatus.EGRESS_ACTIVE) return 'ignored';
  const current = (await recordRef.get()).data();
  if (!current || current.operationId !== binding.get('operationId')) return 'ignored';
  if (!current.egressId && !['EXPIRED', 'DELETED', 'FAILED'].includes(current.status)) return 'retry';
  if (current.egressId !== info.egressId) return 'ignored';
  const outputMatches = info.status === EgressStatus.EGRESS_COMPLETE && current.status === 'PROCESSING' &&
    current.expiresAt instanceof Timestamp && current.expiresAt.toMillis() > Date.now() && matchesOutput(info, current);
  const verified = outputMatches && await verifyObject(classId, current);
  if (outputMatches && !verified) return 'retry';

  const outcome = await db.runTransaction(async tx => {
    const [prior, room, record] = await tx.getAll(event, classRef, recordRef);
    const data = record.data();
    if (prior.exists || !room.exists || !data || data.operationId !== current.operationId ||
        data.egressId !== info.egressId) return 'ignored';
    if (data.status === 'DELETED' && info.status === EgressStatus.EGRESS_COMPLETE) {
      // Expiry can run before a late provider write. Re-enqueue deletion only.
      tx.update(recordRef, { status: 'EXPIRED', objectPath: current.objectPath ??
        `recordings/${classId}/${data.operationId}.mp4`, retryAt: Timestamp.now() });
      tx.create(event, { receivedAt: FieldValue.serverTimestamp(), classId, expiresAt: Timestamp.fromMillis(Date.now() + 10 * 86400_000) });
      return 'applied';
    }
    if (data.providerEnded === true || ['EXPIRED', 'DELETED', 'FAILED', 'READY'].includes(data.status)) return 'ignored';
    const classroom = room.data() as Classroom;
    if (!classroom.recordingDiagnostic || classroom.roomName !== info.roomName) return 'ignored';
    if (!terminal && classroom.status === 'STARTING' && data.status === 'STARTING') {
      if (Date.now() >= classroom.endsAt.toMillis()) return 'ignored';
      await requireClassAccess(tx, { uid: classroom.tutorUid, role: 'TUTOR' }, classroom);
      tx.update(classRef, { status: 'LIVE', recordingStatus: 'RECORDING', actualStartAt: FieldValue.serverTimestamp() });
      queueClassNotice(tx, classId, classroom, 'STARTED');
      tx.update(recordRef, { status: 'RECORDING', startedAt: FieldValue.serverTimestamp() });
      tx.set(db.doc(`classOperations/${classId}_start`), { status: 'COMPLETE' }, { merge: true });
    } else if (terminal) {
      const canPublish = verified && data.status === 'PROCESSING' && classroom.status === 'COMPLETED' &&
        data.expiresAt instanceof Timestamp && data.expiresAt.toMillis() > Date.now();
      tx.update(recordRef, { status: canPublish ? 'READY' : 'FAILED', providerEnded: true, providerEndedAt: FieldValue.serverTimestamp() });
      tx.update(classRef, { recordingStatus: canPublish ? 'READY' : 'FAILED' });
      if (canPublish) queueClassNotice(tx, classId, classroom, 'RECORDING_READY');
      if (classroom.status === 'STARTING' || classroom.status === 'LIVE') queueLiveKitCleanup(tx, classId, info.roomName);
    } else return 'ignored';
    tx.create(event, { receivedAt: FieldValue.serverTimestamp(), classId, expiresAt: Timestamp.fromMillis(Date.now() + 10 * 86400_000) });
    return terminal && ['LIVE', 'STARTING'].includes(classroom.status) ? 'close' : 'applied';
  });
  if (outcome === 'close') await cleanLiveKitRoom(classId);
  return outcome;
}

export async function verifyEgressWebhook(body: string, authorization: string | undefined, key: string, secret: string) {
  return new WebhookReceiver(key, secret).receive(body, authorization);
}

export const livekitWebhook = onRequest({ maxInstances: 3 }, async (request, response) => {
  if (request.method !== 'POST') { response.sendStatus(405); return; }
  const config = liveKitCredentials();
  if (!config) { response.sendStatus(503); return; }
  let event;
  try {
    event = await verifyEgressWebhook(request.rawBody.toString('utf8'), request.get('authorization'), config.apiKey, config.apiSecret);
  } catch { response.sendStatus(401); return; }
  if (!event.id) { response.sendStatus(204); return; }
  try {
    if (event.egressInfo && ['egress_started', 'egress_updated', 'egress_ended'].includes(event.event)) {
      const outcome = await applyEgressEvent(event.id, event.egressInfo);
      response.sendStatus(outcome === 'retry' ? 503 : 204);
      return;
    }
    await applyAttendanceEvent(event);
    response.sendStatus(204);
  } catch {
    response.sendStatus(503);
  }
});
