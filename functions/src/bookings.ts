import { randomUUID } from 'node:crypto';
import { FieldPath, FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { classroomActor, dataFields, deny, identifier, precondition, requireClassAccess, type Classroom, type ClassParticipants } from './classroom/access';
import { queueClassNotice } from './classroom/notifications';
import { reserveSchedule } from './classroom/schedule';

const options = { maxInstances: 3 };
const minuteMs = 60_000;
const pageSize = 20;
const uidFields = { PARENT: 'bookingParentUid', STUDENT: 'studentUid', TUTOR: 'tutorUid' } as const;
export type Booking = ClassParticipants & {
  listingId?: string; requestId?: string; subject: string; tutorName: string; grade: number; currency: 'LKR';
  hourlyRateMinor: number; startsAt: Timestamp; endsAt: Timestamp; createdAt: Timestamp;
  status: 'REQUESTED' | 'ACCEPTED' | 'DECLINED' | 'CONFIRMED' | 'CANCELLED';
};

function view(bookingId: string, data: Booking) {
  const { status, subject, tutorName, grade, currency, hourlyRateMinor, startsAt, endsAt } = data;
  return { bookingId, classId: status === 'CONFIRMED' ? bookingId : null, status, subject, tutorName, grade, currency,
    hourlyRateMinor, startsAt: startsAt.toDate().toISOString(), endsAt: endsAt.toDate().toISOString() };
}

export function validateTime(raw: unknown, duration: unknown) {
  if (typeof raw !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/.test(raw) ||
      typeof duration !== 'number' || !Number.isInteger(duration) || duration < 15 || duration > 120) {
    throw new HttpsError('invalid-argument', 'Choose a start time and a duration between 15 and 120 minutes.');
  }
  const start = Date.parse(raw);
  if (!Number.isFinite(start) || new Date(start).toISOString() !== raw) {
    throw new HttpsError('invalid-argument', 'Choose a valid future start time.');
  }
  return { startsAt: Timestamp.fromMillis(start), endsAt: Timestamp.fromMillis(start + duration * minuteMs) };
}

function available(start: Timestamp, end: Timestamp, availability: unknown) {
  if (!Array.isArray(availability)) return false;
  // Sri Lanka has a fixed UTC+05:30 offset. Match against the seller’s weekly Sri Lanka times.
  const localStart = new Date(start.toMillis() + 330 * minuteMs);
  const weekday = localStart.getUTCDay() || 7;
  const beginning = localStart.getUTCHours() * 60 + localStart.getUTCMinutes();
  const finish = beginning + (end.toMillis() - start.toMillis()) / minuteMs;
  const clock = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  return availability.some(slot => slot.weekday === weekday && beginning >= clock(slot.start) && finish <= clock(slot.end));
}

export const requestListingBooking = onCall(options, async request => {
  const parent = await classroomActor(request, 'PARENT');
  const fields = dataFields(request.data);
  const bookingId = identifier(fields.bookingId);
  const studentUid = identifier(fields.studentUid);
  const listingId = identifier(fields.listingId);
  const { startsAt, endsAt } = validateTime(fields.startsAt, fields.durationMinutes);
  const db = getFirestore();
  const ref = db.doc(`bookings/${bookingId}`);
  return db.runTransaction(async tx => {
    const existing = (await tx.get(ref)).data() as Booking | undefined;
    if (existing) {
      await requireClassAccess(tx, parent, existing);
      if (existing.listingId !== listingId || existing.studentUid !== studentUid ||
          existing.startsAt.toMillis() !== startsAt.toMillis() || existing.endsAt.toMillis() !== endsAt.toMillis()) {
        throw new HttpsError('already-exists', 'This request ID already belongs to another booking.');
      }
      return view(bookingId, existing);
    }
    if (startsAt.toMillis() <= Date.now()) precondition('Choose a future start time.');
    const [listing, student] = await tx.getAll(db.doc(`listings/${listingId}`), db.doc(`studentProfiles/${studentUid}`));
    const tutorUid = listing.get('tutorUid');
    if (listing.get('status') !== 'PUBLISHED' || typeof tutorUid !== 'string') precondition('This listing is unavailable.');
    const membership = { tutorUid, studentUid, bookingParentUid: parent.uid };
    if (!(await requireClassAccess(tx, parent, membership))) deny();
    const grade = student.get('grade');
    if (!Number.isInteger(grade) || grade < 1 || grade > 11 || !listing.get('grades')?.includes(grade)) {
      precondition('This listing is unavailable for the selected grade.');
    }
    if (!available(startsAt, endsAt, listing.get('availability'))) precondition('Choose a time in the tutor’s listed availability.');
    const hourlyRateMinor = listing.get('hourlyRateMinor');
    if (!Number.isSafeInteger(hourlyRateMinor) || hourlyRateMinor < 1 || listing.get('currency') !== 'LKR') {
      precondition('This listing’s rate is unavailable.');
    }
    const tutor = await tx.get(db.doc(`tutorProfiles/${tutorUid}`));
    const booking: Booking = { ...membership, listingId, subject: listing.get('subject'), tutorName: tutor.get('displayName'),
      grade, currency: 'LKR', hourlyRateMinor, startsAt, endsAt, status: 'REQUESTED', createdAt: Timestamp.now() };
    tx.create(ref, { ...booking, parentApproved: false, paymentRequired: false });
    return view(bookingId, booking);
  });
});

export const respondToListingBooking = onCall(options, async request => {
  const tutor = await classroomActor(request, 'TUTOR');
  const { bookingId: raw, accept } = dataFields(request.data);
  const bookingId = identifier(raw);
  if (typeof accept !== 'boolean') throw new HttpsError('invalid-argument', 'Choose to accept or decline.');
  const db = getFirestore();
  const ref = db.doc(`bookings/${bookingId}`);
  return db.runTransaction(async tx => {
    const booking = (await tx.get(ref)).data() as Booking | undefined;
    if (!booking?.listingId) deny();
    await requireClassAccess(tx, tutor, booking);
    const status = accept ? 'ACCEPTED' : 'DECLINED';
    if (booking.status === status || (accept && booking.status === 'CONFIRMED')) return view(bookingId, booking);
    if (booking.status !== 'REQUESTED' || booking.startsAt.toMillis() <= Date.now()) precondition('This booking can no longer be answered.');
    tx.update(ref, { status, respondedAt: FieldValue.serverTimestamp() });
    return view(bookingId, { ...booking, status });
  });
});

export const approveListingBooking = onCall(options, async request => {
  const parent = await classroomActor(request, 'PARENT');
  const fields = dataFields(request.data);
  const bookingId = identifier(fields.bookingId);
  const db = getFirestore();
  const ref = db.doc(`bookings/${bookingId}`);
  return db.runTransaction(async tx => {
    const [snapshot, existing] = await tx.getAll(ref, db.doc(`classes/${bookingId}`));
    const booking = snapshot.data() as Booking | undefined;
    if (!(booking?.listingId || booking?.requestId) || !(await requireClassAccess(tx, parent, booking))) deny();
    if (fields.hourlyRateMinor !== booking.hourlyRateMinor || fields.startsAt !== booking.startsAt.toDate().toISOString() ||
        fields.endsAt !== booking.endsAt.toDate().toISOString()) {
      precondition('Review and approve the current booking time and rate.');
    }
    if (booking.status === 'CONFIRMED' && existing.exists) return view(bookingId, booking);
    if (booking.status !== 'ACCEPTED' || booking.startsAt.toMillis() <= Date.now() || existing.exists) {
      precondition('This booking is unavailable for final approval.');
    }
    const profile = await tx.get(db.doc(`studentProfiles/${booking.studentUid}`));
    if (profile.get('grade') !== booking.grade) precondition('The student grade changed. Request a new booking.');
    const classroom: Classroom = {
      tutorUid: booking.tutorUid, studentUid: booking.studentUid, bookingParentUid: parent.uid,
      subject: booking.subject, grade: booking.grade, startsAt: booking.startsAt, endsAt: booking.endsAt,
      status: 'CONFIRMED', roomName: randomUUID(), recordingStatus: 'NOT_STARTED',
    };
    await reserveSchedule(tx, bookingId, classroom);
    tx.create(existing.ref, { ...classroom, createdAt: FieldValue.serverTimestamp(), version: 1 });
    tx.update(ref, { status: 'CONFIRMED', parentApproved: true, approvedAt: FieldValue.serverTimestamp() });
    queueClassNotice(tx, bookingId, classroom, 'CONFIRMED');
    return view(bookingId, { ...booking, status: 'CONFIRMED' });
  });
});

export const listClassBookings = onCall(options, async request => {
  const actor = await classroomActor(request);
  const { cursor } = dataFields(request.data);
  const db = getFirestore();
  return db.runTransaction(async tx => {
    const collection = db.collection('bookings');
    let scoped = collection.where(uidFields[actor.role], '==', actor.uid);
    if (actor.role === 'STUDENT') scoped = scoped.where('status', '==', 'CONFIRMED');
    let query = scoped.orderBy('createdAt', 'desc').orderBy(FieldPath.documentId(), 'desc').limit(pageSize + 1);
    if (cursor !== undefined) {
      const marker = await tx.get(collection.doc(identifier(cursor)));
      if (marker.get(uidFields[actor.role]) !== actor.uid || !(marker.get('listingId') || marker.get('requestId')) ||
          (actor.role === 'STUDENT' && marker.get('status') !== 'CONFIRMED')) deny();
      query = query.startAfter(marker);
    }
    const results = await tx.get(query);
    const docs = results.docs.slice(0, pageSize);
    const bookings = await Promise.all(docs.map(async doc => {
      const booking = doc.data() as Booking;
      if (!booking.listingId && !booking.requestId) return null;
      try { await requireClassAccess(tx, actor, booking); }
      catch (error) {
        if (error instanceof HttpsError && error.code === 'permission-denied') return null;
        throw error;
      }
      return view(doc.id, booking);
    }));
    return { bookings: bookings.filter(item => item !== null), nextCursor: results.size > pageSize ? docs.at(-1)!.id : null };
  });
});
