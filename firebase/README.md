# Learnify backend foundation

Use Node 22 and Java 21. From the workspace root, install dependencies with `npm ci`, then run `npm run backend:local` to start Auth, Functions, Firestore, and Storage. The emulator UI is at http://127.0.0.1:4000. The commands use the demo-only Firebase project `demo-learnify` and loopback addresses. Firestore uses port 8085 so it can run alongside Expo on 8081.

On a Homebrew installation of Java 21, add it to the current shell before running the commands:

```sh
export PATH="$(brew --prefix openjdk@21)/bin:$PATH"
```

Run `npm run test:backend` to start an isolated `demo-learnify-test` suite with separate ports. The local Expo demo and its data can stay running. The suite provisions synthetic accounts through the Admin SDK and signs them in with the Auth emulator. It calls the HTTPS function and tests direct Firestore and Storage requests using Auth emulator tokens.

## Account contract

`getCurrentAccount` returns `{ uid, role }` for a verified, active Firebase account whose trusted role claim matches its server-owned `users/{uid}` record. It checks token revocation and disabled accounts and requires MFA for staff. Direct client reads and writes are denied in Firestore and Storage at this stage. Authorization for future data operations must also verify the applicable guardian relationship or tutor assignment.

For this milestone, account records and role claims are provisioned by trusted synthetic fixtures. Real enrollment, staff provisioning and permissions, and mobile sign-in are later steps. The child sign-in method and guardian verification procedure remain open in the product specification.

## Section 3.1 guardian linking

The guardian callables run only in the `demo-learnify` Functions emulator. Fixtures provision a verified Parent account and a separate verified Student account, then write a trusted `guardianApprovals/{studentUid}` record with the parent's UID and status `VERIFIED`. Neither account can create or edit approvals directly. This record stands in for the guardian verification procedure.

| Callable | Caller | Input and result |
| --- | --- | --- |
| `createChildProfile` | Approved parent | Send `studentUid`, `displayName`, `grade` (1–11), `language` (Sinhala, Tamil or English), and `acceptsGuardianResponsibilities: true`. Creates a pending link. |
| `createChildInvitation` | Approved parent | Send `studentUid`. Returns a token and its expiry. The same child can have one outstanding invitation, valid for 15 minutes. |
| `redeemChildInvitation` | Intended student | Send `token`. Activates the link and consumes the invitation in the same transaction. |
| `listLinkedChildren` | Parent | Send an empty object. Returns the parent's approved pending and active children. |
| `getLinkedStudentProfile` | Linked parent or student | Send `studentUid`. Returns the display name, grade and language for an active and currently approved link. |
| `revokeGuardianLink` | Link owner | Send `studentUid`. Revokes the link and any outstanding invitation. Repeating the request returns the same revoked state. |

Firestore stores the invitation hash and binding, never the bearer token. Profile creation, invitation issuance, redemption and revocation write audit records without the token. The preview supports one primary guardian per child. It has no live or chat sessions to terminate and no production enrollment or additional-guardian workflow.

## Tutor verification preview

These callables are restricted to the demo emulator. Synthetic application fixtures are seeded into `tutorIdentity/{uid}` and `tutorProfileCandidates/{uid}`, each with `synthetic: true`. The callable accepts an empty object for submission. There is no collection or upload of real identity information.

- A tutor uses `getTutorVerificationStatus` and `submitTutorVerification` on their own account. Rejected applications can be resubmitted.
- A reviewer signs in as an active `ADMIN` with MFA and a server-owned `users/{uid}.permissions.identityReview` grant. `readTutorVerification` takes `tutorUid`, starts review, and audits each identity read. `reviewTutor` accepts `tutorUid`, a `decision` of `APPROVED`, `REJECTED`, or `SUSPENDED`, and a reason code for rejection.
- Signed-in active users can call `getApprovedTutorProfile` with `tutorUid`. Approval publishes only the display name, bio, academic summary, subjects, grades, languages and verification badge. Suspension removes the public projection.
- Direct Firestore and Storage access remain denied. Tests use the Auth emulator's MFA flow with fictional phone numbers and no real SMS.

Qualification evidence uploads, real NIC validation and uniqueness, and staff UI are outside this emulator slice.

### Camera capture and photo review

Start the local emulators with `npm run backend:local`, then run `npm run backend:seed-camera`. In an Expo development preview on the same computer, open **Tutor → Profile photo**. Use the camera to capture an object or sample image, retake if needed, and submit it for review. The route uses the seeded, verified sample tutor. On a USB-connected Android device, reverse TCP ports 9099 and 5001 with ADB so its loopback can reach the emulators. The browser preview uses localhost camera permissions.

`beginTutorPhotoCapture` issues a five-minute session scoped to the authenticated tutor. `uploadTutorPhoto` accepts the session ID and a JPEG up to 2 MB, validates and re-encodes it without image metadata, and consumes the session when it submits the application. The small emulator JPEGs are stored in private Firestore documents. Reviewer access uses the existing MFA and identity-review permission checks. Approval makes the sanitized JPEG available as `photoJpeg` on `getApprovedTutorProfile`. Submitting a replacement temporarily hides the profile and old photo until the replacement passes review. Rejection discards the pending photo.

This preview uses the in-app camera and offers no gallery import. The backend verifies the session and image bytes. It cannot establish camera provenance or liveness, and no production photo collection is enabled.

## Tutor marketplace listings

These demo-emulator callables support the first part of section 6.2.

- `publishListing` takes a client-generated UUID v4 as `listingId`, plus `subject`, `syllabus`, `grades`, `language`, `hourlyRateMinor`, `availability`, and an optional public `remark` of up to 160 characters. The tutor must be active and approved. Retrying the same listing ID with the same details returns the original result.
- `updateListing` accepts the same fields and replaces the details of an owned, published listing. `closeListing` accepts `listingId` and removes the listing from discovery. A tutor can still close their own listing if their verification status changes.
- `browseTutorListings` accepts optional `grade`, `subject`, `syllabus`, and `language` filters. It rechecks the owner's approval before returning each listing. The response includes only public listing fields and the approved display name. `listOwnTutorListings` includes closed listings for the signed-in owner.
- Both list calls return `nextCursor`, which is either a listing ID or `null`. Pass it as `cursor` with the same filters for the next page. Each page scans at most 20 matches and may return fewer if a tutor has become ineligible.

Rates use positive integer LKR minor units. For example, LKR 1,800 is `180000`. Availability slots contain `weekday` (Monday = 1, Sunday = 7), `start`, and `end` in 24-hour Sri Lanka local time. The development preview exposes persisted listings and booking through **Class bookings**.

## Live classroom implementation

### Local foundation

The current repository has Firebase accounts, guardian links, tutor approvals, and tutor listings. Bookings and messaging are still UI previews. The classroom reuses the trusted account, tutor verification, and guardian records. A server-written accepted booking fixture supplies the inputs that the future booking module will own.

1. Run `npm run backend:local` from the workspace root, then run `npm run backend:seed-classroom` and copy the sample booking ID.
2. From `apps/mobile`, run `npm run web` or `npx expo start --go`. In the development preview open **Classroom simulator** and enter the sample ID. The browser must be on the computer running Firebase. A physical Android device can use USB port forwarding for ports 9099 and 5001.
3. Select **Parent**, create the class and accept the demo consent. Switch to the **Student**, open the class and accept consent. Switch to **Tutor**, open the class, confirm it, accept consent and start the simulation. The parent can now observe without publishing. The tutor can end the class for all participants.

The backend prevents overlapping student or tutor reservations and accepts starts within five minutes of the scheduled start. Booking duration is 15–120 minutes. The seeded simulator allows up to three active rooms and 12 combined starts per UTC day. The server flag is off until explicitly enabled in the emulator. Firestore and Storage deny direct client access. The simulator tracks authorization and presence, with no real camera, microphone, media transport, recording bytes, or playback URL. Its watchdog can be invoked through the emulator and expires overdue rooms after a five-minute grace period. Feedback is accessible through the callable only to the assigned tutor and active verified guardian.

### Remaining phases and deployment setup

- **Live media**. Configure separate development and production Firebase and LiveKit projects and choose approved regions. Test the LiveKit Expo SDK on Android and iOS development builds before enabling room creation or JWTs. Expo Go can run this local simulator. Real LiveKit native media requires a development build. [LiveKit Expo quickstart](https://docs.livekit.io/transport/sdk-platforms/expo/)
- **Recording and reconciliation**. Keep provider credentials in Secret Manager. Verify Egress actually starts before allowing publication. Configure a private GCS recording bucket, signed webhooks, retry-safe room operations, parent-only short-lived playback, exact access expiry and deletion retries. Verify retention and provider behavior with synthetic data before enabling sessions. [LiveKit Egress API](https://docs.livekit.io/reference/other/egress/api/)
- **Application integration**. Connect real bookings, the persistent chat and device token modules, attendance webhooks, notifications, native lobby controls and recording playback. Exercise participant revocation and reconnect on physical devices, then verify quotas, consent, privacy and rollback. Scheduled Firebase work needs a configured project and Cloud Scheduler. [Firebase scheduled functions](https://firebase.google.com/docs/functions/schedule-functions)

These functions are guarded to accept only the demo emulators. No external projects or live media deployment were configured.

### Phase 3 LiveKit media diagnostic

The same classroom screen also supports a dedicated synthetic LiveKit booking. Start a separate LiveKit development project. In the shell that starts the Functions emulator, set the variables in [classroom.env.example](../functions/classroom.env.example), including `CLASSROOM_LIVEKIT_DEV=true`. Keep the key and secret server-side. The managed-cloud deployment should use Secret Manager. A local sample is provisioned with:

```sh
npm run backend:local
npm run backend:seed-classroom -- --livekit
```

The second command runs in another terminal after the emulators start. It writes a distinct sample booking. End any simulator class for the same sample accounts before reserving a conflicting time. The provider mode comes from the server-owned booking. It is restricted to the seeded tutor, student, and guardian in the local demo project, and disabled by default. This media diagnostic carries no recording and cannot be used for a real class.

From `apps/mobile`, build the app with `npx expo run:android`, or use a separately configured Expo development build. To test multiple physical Android devices over USB, reverse ports for each device:

```sh
adb -s <device-serial> reverse tcp:9099 tcp:9099
adb -s <device-serial> reverse tcp:5001 tcp:5001
```

Start Metro using `npx expo start --dev-client` and open the development build. Use the same sample booking ID on each device. Select separate sample roles, complete the consent steps, then have the tutor start the media diagnostic. Join as student and tutor, enable camera or microphone, and verify the parent can receive media in observer mode. Verify disconnect and reconnect, denied permissions, role separation, and guardian removal. An iOS development build needs Xcode or a configured build service plus private device access to Auth and Functions. The browser and Expo Go retain the simulated-media option. [LiveKit Expo quickstart](https://docs.livekit.io/transport/sdk-platforms/expo/)

Tokens are scoped to one opaque room and identity, expire in at most 45 seconds, and prohibit participant data publishing. Publisher tokens permit camera and microphone only. Room cleanup is attempted after ending or withdrawing consent. Guardian revocation queues observer removal and blocks new authorization. Failed provider cleanup is retried by the local watchdog. Validate provider behavior for cached tokens and room deletion on devices before expanding this beyond synthetic diagnostic sessions. Egress, recording safeguards, and playback remain part of Phase 4.

### Phase 4 recording access and retention

The first recording milestone runs in the demo emulators with server-seeded synthetic objects. The Storage rules still deny direct client reads and writes. A fixture uses a completed class with a server-owned `actualEndAt` and a recording document containing `synthetic: true`, `operationId`, `status: READY`, the expected `recordings/{classId}/{operationId}.mp4` path, and `expiresAt` exactly 10 days after class end. The client cannot create or change these records.

- `getRecordingPlayback({classId})` returns an endpoint path and the access deadline to the booking parent with a currently verified guardian link.
- `streamClassRecording` serves a single byte range of up to 1 MiB. Each GET requires a current Firebase ID token in the Authorization header and rechecks the guardian link and expiry. Responses use `Cache-Control: private, no-store`. The endpoint does not issue a public Storage URL or a reusable download credential.
- `expireRecordings` marks due objects expired, deletes the expected object and verifies it is gone before marking it deleted. A failed deletion records a retry time. Playback denial applies at the timestamp independently of the worker. Object deletion remains asynchronous.
- The suite uses synthetic bytes to test the API and Storage behavior. See the Egress walkthrough below for the synthetic cloud handoff. Real MP4 playback and cloud retention settings require verification before enabling recording for real learners.

### Synthetic LiveKit Egress walkthrough

Configure the Phase 3 development project and use a dedicated private Google Cloud Storage bucket. Enable public access prevention. Confirm retention and soft-delete/versioning policies before using the bucket for this workflow. Put `CLASSROOM_RECORDING_BUCKET` and `CLASSROOM_RECORDING_GCS_CREDENTIALS` in the server environment, and set `CLASSROOM_EGRESS_DEV=true`. The GCS credential is the JSON for a service account limited to the development bucket's object creation, metadata/byte reads, and deletion. Keep secrets outside the mobile bundle and version control.

Register `livekitWebhook` as the signed LiveKit HTTPS webhook for Egress started, updated and ended events, using the same development signing key. Only that endpoint needs to be reachable by LiveKit. Leave Auth, Firestore, and Storage emulators private. Run `npm run backend:seed-classroom -- --egress`, then enter the booking ID in the native Expo classroom preview. Each sample participant accepts the recording policy. The tutor starts the class. Refresh while it is starting. Join controls become available after the bound provider Egress reports active.

The backend reserves one start operation transactionally, requests a 640 × 360 composite MP4 at a server-chosen private path, and verifies webhook signatures against the raw body. If the start response is ambiguous, it waits for reconciliation and does not issue a second start for the same class. Ending sets the expiry from server class-end time and attempts to stop recording and close the room. A successful provider completion and a verified nonempty MP4 at the expected path are required before the booking parent sees **Open recording**. The native player uses authenticated requests without persistent video caching. If provider recording ends before the class is over, the server closes room admission and queues disconnection.

The Egress and player paths remain restricted to synthetic emulator bookings. Local tests use signed fixtures and simulated object verification. A configured LiveKit project, private GCS bucket, HTTPS webhook ingress and physical development build are required to verify remote recording and iPhone playback. Validate AVPlayer range requests and seeking, callback retries, room resource cleanup and bucket lifecycle policy before using real data. [LiveKit Egress API](https://docs.livekit.io/reference/other/egress/api/) · [LiveKit webhooks](https://docs.livekit.io/intro/basics/rooms-participants-tracks/webhooks-events/) · [Expo Video](https://docs.expo.dev/versions/v58.0.0/sdk/video/)

### Phase 5 persistent class chat

In the classroom simulator, confirm a synthetic class, then open **Class chat** as Tutor or Student. Use **Refresh chat** to fetch new messages, and **Older messages** to page backward. The matching Parent can open **Chat history** and inspect original messages, including messages marked deleted. This first slice gives the parent a read-only history view. The separate parent–tutor conversation is a future feature.

- `sendMessage({classId, messageId, text})` accepts up to 1,000 characters and limits each sender to 12 new messages in a one-minute window. Retrying the same message ID and text is safe. The server assigns the sender role.
- `deleteMessage({classId, messageId})` lets the author replace their visible message with a tombstone. The server preserves the original text in a separate history collection, records deletion metadata and audits the deletion without logging the text.
- `listClassMessages({classId, cursor?})` returns up to 25 messages. The server chooses participant-visible messages or guardian history from the current account and class membership. A revoked link blocks subsequent chat requests. The preview clears the displayed conversation when a refresh fails.
- Direct Firestore access to message projections and originals remains denied. This phase uses authenticated emulator callables and synthetic accounts. Attachments, reporting, blocking, push delivery, automated content moderation and a production chat retention policy remain pending.

### Phase 5 attendance and parent class summaries

Configure the existing signed `livekitWebhook` to receive `participant_joined`, `participant_left`, and `room_finished` alongside Egress events. The handler records tutor and student connection intervals by provider room and participant SID. Repeated or out-of-order events converge to the same timestamps. Unrelated participants, observers, and recording agents are excluded. [LiveKit webhook events](https://docs.livekit.io/intro/basics/rooms-participants-tracks/webhooks-events/)

After a class ends, the active, verified booking parent can open **Class summary** in the classroom preview. The screen shows elapsed class duration, tutor and student connection time, and private tutor feedback. The backend merges overlapping reconnect intervals to avoid double counting. When a leave event is missing, connection time is estimated up to the matching room close or server class end. Reading the summary rechecks the current guardian link. The UI supports refresh for late provider events.

Attendance measures connectivity. The emulator tests use synthetic events, and the simulator has no LiveKit attendance. Physical-device verification, delivery reconciliation against LiveKit, and notification delivery remain separate from this feature.

### Phase 5 classroom notifications

Open **Class notifications** in the Expo classroom preview for the selected sample account. The in-app inbox includes confirmations, reminders, starts, cancellations, recording readiness and new feedback. Recording and feedback notices appear only for the linked booking parent. Messages are generic, and viewing the related class goes through the existing authorization checks.

Events are created transactionally with a deterministic identity. `enqueueClassReminders` looks for confirmed classes starting within 15 minutes, and `listClassNotifications` returns an authenticated, paged inbox. Inbox reads recheck guardian links and suppress stale reminders and expired recording notices. Direct Firestore access stays denied. The in-app inbox also works without cloud push. The FCM backend and remaining native setup are documented below.

### Phase 5 FCM delivery

Class notification events also create private push jobs. The worker rechecks Firebase account status, the current classroom/guardian relationship and notice age before delivery. It caps retries, retires unregistered installations and keeps successful installations out of subsequent attempts. A worker interruption after FCM accepts a send can still cause a duplicate. The in-app inbox remains the record of class events.

- `registerClassPushInstallation({fid, platform})` registers a Firebase Installation ID (FID) for the authenticated synthetic account. `platform` is `ios` or `android`. The server keeps at most five installations per account. Registering the same installation after an account switch transfers it to the current account.
- `unregisterClassPushInstallation({fid})` removes the current account's installation. A former account cannot unregister an installation after it has been transferred.
- The scheduled `deliverClassPushNotifications` worker sends a generic lock-screen message with an inbox destination. The push payload contains no class or child identifiers, recording links, chat or feedback content.
- Cloud dispatch is off by default. The only allowed cloud targets are the seeded synthetic classroom accounts in the local demo. Supply a dedicated FCM development project ID and its least-privilege server service account JSON via the server environment in [classroom.env.example](../functions/classroom.env.example), then set `CLASSROOM_FCM_DEV=true`. Keep credentials out of Expo and source control. FIDs must come from a native Firebase installation configured for that same development project. [Firebase Cloud Messaging Admin SDK](https://firebase.google.com/docs/cloud-messaging/send/admin-sdk)

The emulator suite injects a simulated sender. The [iPhone development build walkthrough](../apps/mobile/README.md#iphone-classroom-push-development-build) covers enabling native registration, permission and tap routing. Physical delivery requires a configured APNs key, a provisioned iPhone and a private HTTPS path to the demo backend.

For the synthetic reminder test, after registration and booking confirmation, invoke the scheduler routes from the Mac running the local demo:

```sh
curl -fsS -X POST http://127.0.0.1:5001/demo-learnify/us-central1/enqueueClassReminders-0
curl -fsS -X POST http://127.0.0.1:5001/demo-learnify/us-central1/deliverClassPushNotifications-0
```

The reminder worker looks for classes starting within 15 minutes. To verify revoked access, revoke the guardian link before running the delivery worker on a newly queued class event, and confirm the phone receives no new alert for that event.

### Listing bookings and classroom entry

Run `npm run backend:seed-classroom -- --marketplace` to publish a Grade 10 sample listing through the normal tutor API. Open **Class bookings** in the Expo preview. As the parent, choose the linked child, select the listing and propose a lesson time in Sri Lanka. As the assigned tutor, accept or decline. Switch back to the booking parent to approve the displayed start, end and hourly rate. The student can then open the confirmed classroom directly from **Class bookings**.

`requestListingBooking` checks the linked student's grade and the tutor's listed weekly hours and snapshots the rate in LKR minor units. `respondToListingBooking` is restricted to the assigned tutor. `approveListingBooking` verifies the reviewed time/rate, takes the existing transactional schedule lock, and creates a confirmed class and its notification in the same transaction. `listClassBookings` rechecks participation and shows students only confirmed bookings. Cancelling the confirmed classroom also cancels its booking and releases the slot.

The preview stores actual booking records in the emulator under synthetic accounts. It uses the simulator media path and has no payment collection. The iPhone LiveKit and push test still requires the configured development services and build.

### Parent tutoring requests and tutor proposals

In the Expo development preview, open **Parent → Open requests** or **Tutor → Requests → Browse requests**. The sample parent can publish for a linked child. An approved tutor can browse the request, propose a Sri Lanka date and time plus an hourly rate, and add a short introduction and lesson plan. The parent can compare proposals and select one. Finish by approving the time and rate in **Class bookings**, then open the classroom from the student account.

The tutor feed uses a structured subject and topic catalog. It shows the child's grade, teaching language, preferred time, duration and optional LKR budget. Family identifiers stay in a separate document. Parent descriptions and attachments are outside this slice. Editing an open request invalidates its pending proposals. Closing an open request removes it from the feed. Tutor proposal text is visible only to its author and the child's authorized parent.

Selection creates one booking in a Firestore transaction and snapshots the proposal's rate and times. Final parent approval uses the same schedule lock and classroom setup as listing bookings.

### Class assignments and text submissions

From **Class bookings**, open **Assignments** on a confirmed sample booking. The same action is available inside the classroom. As the assigned tutor, post a title and instructions. Switch to the booked student to submit one text answer. Return as the tutor to mark the submission reviewed. The linked parent can read the assignment, answer and review status.

Assignments live at `classes/{classId}/assignments/{assignmentId}` and are available through authenticated callables. The backend checks the current guardian link and class participants on each request. Tutors can post and review, students can submit once per assignment, and guardians have read-only access. A cancelled class preserves existing work for authorized readers and closes it to changes. Photo and file submissions are outside this slice.

### Private tutor feedback

In the Expo classroom, open a completed class as the assigned tutor. Enter **Learning progress** and optionally add strengths, areas to improve, and next steps or homework. **Save feedback** publishes it to the linked parent's **Open class summary**. Reopening the same class as the tutor loads the saved feedback for editing.

The existing `submitClassFeedback` and `getClassFeedback` callables enforce class membership and the current guardian link. Students have no feedback panel and cannot read feedback through the API or Firestore. The first save creates a generic parent notification. The feedback text stays in the class summary.
