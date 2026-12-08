import { isDeepStrictEqual } from 'node:util';
import { FieldPath, FieldValue, getFirestore, type Transaction } from 'firebase-admin/firestore';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https';
import { requireActiveAccount, requireDemoEmulator } from './accounts';

const options = { maxInstances: 3 };
const pageSize = 20;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const languages = ['Sinhala', 'Tamil', 'English'];
const clock = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
type Actor = Awaited<ReturnType<typeof requireActiveAccount>>;
type Fields = Record<string, unknown>;

async function marketplaceActor(request: CallableRequest<unknown>, tutorOnly = false) {
  requireDemoEmulator();
  const actor = await requireActiveAccount(request);
  if (tutorOnly && actor.role !== 'TUTOR') {
    throw new HttpsError('permission-denied', 'A tutor account is required.');
  }
  return actor;
}

function fields(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpsError('invalid-argument', 'Provide valid listing details.');
  }
  return value as Fields;
}

function text(value: unknown, name: string, limit: number) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed.length > limit) {
    throw new HttpsError('invalid-argument', `Provide a valid ${name}.`);
  }
  return trimmed;
}

function grade(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 11) {
    throw new HttpsError('invalid-argument', 'Grades must be whole numbers from 1 to 11.');
  }
  return value;
}

function language(value: unknown): string {
  if (typeof value !== 'string' || !languages.includes(value)) {
    throw new HttpsError('invalid-argument', 'Choose Sinhala, Tamil or English.');
  }
  return value;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !idPattern.test(value)) {
    throw new HttpsError('invalid-argument', 'Provide a valid listing ID.');
  }
  return value.toLowerCase();
}

function facetKey(values: (string | number | null)[]) {
  return JSON.stringify(values.map(value => typeof value === 'string' ? value.toLowerCase() : value));
}

function parseListing(data: Fields) {
  const remark = data.remark === undefined ? '' : data.remark;
  if (typeof remark !== 'string' || remark.trim().length > 160) {
    throw new HttpsError('invalid-argument', 'Keep the public remark to 160 characters or fewer.');
  }
  const subject = text(data.subject, 'subject', 60);
  const syllabus = text(data.syllabus, 'syllabus', 60);
  const teachingLanguage = language(data.language);
  if (!Array.isArray(data.grades) || data.grades.length === 0 || data.grades.length > 11) {
    throw new HttpsError('invalid-argument', 'Choose at least one teaching grade.');
  }
  const grades = [...new Set(data.grades.map(grade))].sort((a, b) => a - b);
  const { hourlyRateMinor } = data;
  if (typeof hourlyRateMinor !== 'number' || !Number.isSafeInteger(hourlyRateMinor) || hourlyRateMinor < 1) {
    throw new HttpsError('invalid-argument', 'Provide a positive hourly rate in LKR minor units.');
  }
  if (!Array.isArray(data.availability) || data.availability.length === 0 || data.availability.length > 14) {
    throw new HttpsError('invalid-argument', 'Provide 1 to 14 weekly availability slots.');
  }
  const availability = data.availability.map(value => {
    const { weekday, start, end } = fields(value);
    if (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 1 || weekday > 7 ||
        typeof start !== 'string' || typeof end !== 'string' || !clock.test(start) || !clock.test(end) || start >= end) {
      throw new HttpsError('invalid-argument', 'Use weekday numbers 1–7 and 24-hour start and end times.');
    }
    return { weekday, start, end };
  }).sort((a, b) => a.weekday - b.weekday || a.start.localeCompare(b.start));
  if (availability.some((slot, index) => index > 0 &&
      slot.weekday === availability[index - 1].weekday && slot.start < availability[index - 1].end)) {
    throw new HttpsError('invalid-argument', 'Availability slots cannot overlap.');
  }
  return { subject, remark: remark.trim(), syllabus, language: teachingLanguage, grades, hourlyRateMinor, currency: 'LKR', availability };
}

function listingIndex(listing: ReturnType<typeof parseListing>) {
  const keys = new Set<string>();
  for (const teachingGrade of listing.grades) {
    const facets = [listing.subject, teachingGrade, listing.syllabus, listing.language];
    for (let mask = 0; mask < 16; mask += 1) {
      keys.add(facetKey(facets.map((value, index) => mask & (1 << index) ? value : null)));
    }
  }
  return [...keys].sort();
}

async function requireCurrentActor(tx: Transaction, actor: Actor) {
  const user = await tx.get(getFirestore().doc(`users/${actor.uid}`));
  if (user.get('role') !== actor.role || user.get('status') !== 'ACTIVE') {
    throw new HttpsError('permission-denied', 'This account cannot perform this action.');
  }
}

async function approvedTutorName(tx: Transaction, uid: string) {
  const db = getFirestore();
  const [account, verification, profile] = await tx.getAll(
    db.doc(`users/${uid}`), db.doc(`tutorVerification/${uid}`), db.doc(`tutorProfiles/${uid}`),
  );
  const name = profile.get('displayName');
  return account.get('role') === 'TUTOR' && account.get('status') === 'ACTIVE' &&
    verification.get('status') === 'APPROVED' && profile.get('verified') === true &&
    typeof name === 'string' && name ? name : undefined;
}

function listingView(doc: FirebaseFirestore.DocumentSnapshot) {
  const { tutorUid, subject, remark = '', syllabus, grades, language: teachingLanguage,
    hourlyRateMinor, currency, availability, status } = doc.data()!;
  return { listingId: doc.id, tutorUid, subject, remark, syllabus, grades, language: teachingLanguage,
    hourlyRateMinor, currency, availability, status };
}

function audit(tx: Transaction, uid: string, listingId: string, action: string) {
  tx.create(getFirestore().collection('auditLogs').doc(), {
    actorUid: uid, listingId, action, createdAt: FieldValue.serverTimestamp(),
  });
}

function changeListing(action: 'publish' | 'update' | 'close') {
  return onCall(options, async request => {
    const tutor = await marketplaceActor(request, true);
    const data = fields(request.data);
    const listingId = id(data.listingId);
    const listing = action === 'close' ? undefined : parseListing(data);
    const db = getFirestore();
    const listingRef = db.doc(`listings/${listingId}`);
    return db.runTransaction(async tx => {
      await requireCurrentActor(tx, tutor);
      const existing = await tx.get(listingRef);
      if ((existing.exists && existing.get('tutorUid') !== tutor.uid) || (!existing.exists && action !== 'publish')) {
        throw new HttpsError('not-found', 'This listing is unavailable.');
      }
      if (action === 'close') {
        if (existing.get('status') !== 'CLOSED') {
          tx.update(listingRef, { status: 'CLOSED', searchKeys: [], updatedAt: FieldValue.serverTimestamp() });
          audit(tx, tutor.uid, listingId, 'listing-closed');
        }
        return { listingId, status: 'CLOSED' };
      }
      if (!(await approvedTutorName(tx, tutor.uid))) {
        throw new HttpsError('permission-denied', 'Tutor approval is required to publish or update listings.');
      }
      if (listing === undefined) throw new Error('Missing listing');
      const searchKeys = listingIndex(listing);
      if (action === 'publish' && existing.exists) {
        const { listingId: _id, tutorUid: _tutorUid, status, ...stored } = listingView(existing);
        if (status === 'PUBLISHED' && isDeepStrictEqual(listing, stored)) {
          return { listingId, status };
        }
        throw new HttpsError('already-exists', 'This listing ID is already in use.');
      }
      if (action === 'publish') {
        tx.create(listingRef, { ...listing, tutorUid: tutor.uid, status: 'PUBLISHED', searchKeys,
          createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
      } else {
        if (existing.get('status') !== 'PUBLISHED') {
          throw new HttpsError('failed-precondition', 'Only published listings can be edited.');
        }
        tx.update(listingRef, { ...listing, searchKeys, title: FieldValue.delete(), description: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp() });
      }
      audit(tx, tutor.uid, listingId, action === 'publish' ? 'listing-published' : 'listing-updated');
      return { listingId, status: 'PUBLISHED' };
    });
  });
}

export const publishListing = changeListing('publish');
export const updateListing = changeListing('update');
export const closeListing = changeListing('close');

function pagedQuery(query: FirebaseFirestore.Query, cursor: unknown) {
  const ordered = query.orderBy(FieldPath.documentId()).limit(pageSize);
  return cursor === undefined ? ordered : ordered.startAfter(id(cursor));
}

export const listOwnTutorListings = onCall(options, async request => {
  const tutor = await marketplaceActor(request, true);
  const { cursor } = fields(request.data);
  const db = getFirestore();
  return db.runTransaction(async tx => {
    await requireCurrentActor(tx, tutor);
    const results = await tx.get(pagedQuery(db.collection('listings').where('tutorUid', '==', tutor.uid), cursor));
    return { listings: results.docs.map(listingView), nextCursor: results.size === pageSize ? results.docs.at(-1)!.id : null };
  });
});

export const browseTutorListings = onCall(options, async request => {
  const actor = await marketplaceActor(request);
  const data = fields(request.data);
  const key = facetKey([
    data.subject === undefined ? null : text(data.subject, 'subject', 60),
    data.grade === undefined ? null : grade(data.grade),
    data.syllabus === undefined ? null : text(data.syllabus, 'syllabus', 60),
    data.language === undefined ? null : language(data.language),
  ]);
  const db = getFirestore();
  return db.runTransaction(async tx => {
    await requireCurrentActor(tx, actor);
    const results = await tx.get(pagedQuery(db.collection('listings').where('searchKeys', 'array-contains', key), data.cursor));
    const tutors = [...new Set(results.docs.map(doc => doc.get('tutorUid') as string))];
    const names = new Map(await Promise.all(tutors.map(async uid => [uid, await approvedTutorName(tx, uid)] as const)));
    const listings = results.docs.flatMap(doc => {
      const name = names.get(doc.get('tutorUid'));
      return name && doc.get('status') === 'PUBLISHED' ? [{ ...listingView(doc), tutorName: name }] : [];
    });
    return { listings, nextCursor: results.size === pageSize ? results.docs.at(-1)!.id : null };
  });
});
