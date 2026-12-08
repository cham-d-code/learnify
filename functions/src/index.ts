import { initializeApp } from 'firebase-admin/app';
import { onCall } from 'firebase-functions/v2/https';
import { requireActiveAccount } from './accounts';

initializeApp();

export const getCurrentAccount = onCall({ maxInstances: 3 }, requireActiveAccount);
export {
  createChildProfile,
  createChildInvitation,
  redeemChildInvitation,
  revokeGuardianLink,
  listLinkedChildren,
  getLinkedStudentProfile,
} from './guardians';
export {
  getApprovedTutorProfile,
  getTutorVerificationStatus,
  readTutorVerification,
  reviewTutor,
  submitTutorVerification,
} from './tutors';

export { beginTutorPhotoCapture, uploadTutorPhoto } from './tutorPhotos';
export { browseTutorListings, closeListing, listOwnTutorListings, publishListing, updateListing } from './listings';
export {
  acceptClassConsent, cancelClass, confirmClass, createClass, endClass, getClassDetails, getClassFeedback,
  joinClass, leaveClass, listUpcomingClasses, reconcileClasses, startClass, submitClassFeedback,
} from './classroom/classes';
export { expireRecordings, getRecordingPlayback, streamClassRecording } from './classroom/recordings';

export { livekitWebhook } from './classroom/egress';
export { deleteMessage, listClassMessages, sendMessage } from './classroom/chat';
export { getClassAttendance } from './classroom/attendance';
export { enqueueClassReminders, listClassNotifications } from './classroom/notifications';
export { deliverClassPushNotifications, registerClassPushInstallation, unregisterClassPushInstallation } from './classroom/push';
export { approveListingBooking, listClassBookings, requestListingBooking, respondToListingBooking } from './bookings';
export {
  acceptRequestApplication, applyToRequest, browseOpenRequests, getRequestOptions, listOwnRequestApplications,
  listOwnRequests, listRequestApplications, publishRequest, updateRequest, withdrawRequestApplication,
} from './requests';
export { createClassAssignment, listClassAssignments, reviewClassAssignment, submitClassAssignment } from './classroom/assignments';
