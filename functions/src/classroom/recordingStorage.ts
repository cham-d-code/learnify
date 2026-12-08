import { Storage } from '@google-cloud/storage';
import { getStorage } from 'firebase-admin/storage';
import { type DocumentData } from 'firebase-admin/firestore';
import { requireDemoEmulator } from '../accounts';
import { identifier, precondition } from './access';

export function recordingDestination() {
  requireDemoEmulator();
  if (process.env.GCLOUD_PROJECT !== 'demo-learnify') precondition('Cloud recording requires the local development project.');
  const bucket = process.env.CLASSROOM_RECORDING_BUCKET;
  const raw = process.env.CLASSROOM_RECORDING_GCS_CREDENTIALS;
  if (!bucket || !/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket) || !raw) {
    return precondition('The private development recording bucket is not configured.');
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed.type !== 'service_account' || typeof parsed.client_email !== 'string' ||
        typeof parsed.private_key !== 'string' || typeof parsed.project_id !== 'string') throw new Error();
    return { bucket, raw, credentials: { client_email: parsed.client_email as string, private_key: parsed.private_key as string },
      projectId: parsed.project_id as string };
  } catch {
    return precondition('The recording bucket credential is not configured.');
  }
}

export function recordingObject(classId: string, recording: DocumentData) {
  const path = `recordings/${identifier(classId)}/${identifier(recording.operationId)}.mp4`;
  if (recording.objectPath !== path) precondition('The recording object is unavailable.');
  if (recording.storage !== 'livekit-gcs') {
    return getStorage().bucket(`${process.env.GCLOUD_PROJECT}.appspot.com`).file(path);
  }
  const config = recordingDestination();
  if (recording.bucket !== config.bucket) precondition('The recording bucket has changed.');
  // The SDK reads this override synchronously at construction. Keep all regular
  // Firebase Storage calls on the emulator and bind only this client to GCS.
  const emulator = process.env.STORAGE_EMULATOR_HOST;
  try {
    delete process.env.STORAGE_EMULATOR_HOST;
    return new Storage({ projectId: config.projectId, credentials: config.credentials }).bucket(config.bucket).file(path);
  } finally {
    if (emulator !== undefined) process.env.STORAGE_EMULATOR_HOST = emulator;
  }
}
