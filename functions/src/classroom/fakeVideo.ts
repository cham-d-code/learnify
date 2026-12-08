import { getFirestore, type Transaction } from 'firebase-admin/firestore';
import type { Classroom, Role } from './access';

// The fake adapter uses the same transaction as class state. A real adapter must
// use durable operations and reconcile external side effects outside transactions.
export const fakeVideo = {
  start(tx: Transaction, classroom: Classroom) {
    tx.create(getFirestore().doc(`fakeClassrooms/${classroom.roomName}`), {
      status: 'ACTIVE', recording: 'SIMULATED', classTutorUid: classroom.tutorUid,
    });
  },
  end(tx: Transaction, classroom: Classroom) {
    tx.update(getFirestore().doc(`fakeClassrooms/${classroom.roomName}`), { status: 'CLOSED' });
  },
  admission(role: Role) {
    return {
      provider: 'fake', serverUrl: null, participantToken: null, expiresAt: null,
      canSubscribe: true, canPublish: role !== 'PARENT', canPublishData: false,
    };
  },
};
