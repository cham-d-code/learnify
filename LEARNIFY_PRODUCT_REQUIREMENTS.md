# Learnify — Product Requirements & Development Specification

**Version:** 1.0 (revised concept)  
**Market:** Sri Lanka | School education through G.C.E. Ordinary Level (Grade 11)  
**Product:** Android/iOS tutoring marketplace with parent-supervised learning and a restricted administration portal  
**Status:** Requirements baseline for implementation with Codex. Learnify is a working name.

## 1. Product vision

Provide a safe, affordable platform where parents find tutors for their children, students attend live classes and receive academic help, and qualified tutors advertise their services or apply to parent-posted requests. Parents supervise their children's learning and all tutor communications.

This revision supersedes the Ideasprint 2024 Team Cruzzies proposal wherever requirements conflict. A/L and university-level tutoring are outside the learner scope; higher academic qualifications remain relevant to tutor eligibility. The original 5% withdrawal commission, AI matching and automatic bans after negative ratings are not assumed to be approved for this revision.

## 2. Scope and assumptions

- School grades up to Grade 11 (O/L), with grade, subject, syllabus and language filters. No A/L or university tutoring.
- Sinhala, Tamil and English are recommended supported teaching languages. Interface localization can be phased.
- One mobile app with separate parent, student and tutor experiences; separate restricted admin web portal.
- Every student must be linked to an authorized parent or legal guardian before interacting with tutors.
- Recommended pilot: adult tutors only, one-to-one classes, parent-controlled booking and no public student profiles. Group classes are deferred until their privacy and recording rules are specified.
- No advertising or public indexing of children's information. No AI features required for MVP.

## 3. Identity and authentication

Use Firebase Authentication for all account roles. Start with email/password and email verification to avoid recurring SMS authentication costs. A tutor's mobile number is collected privately; collecting it does not mean it is verified. An authorized verifier may validate it through an approved process; phone OTP is optional and must be budgeted separately.

Roles: `PARENT`, `STUDENT`, `TUTOR`, `ADMIN`, and restricted staff permission `IDENTITY_REVIEWER`. Roles and staff privileges are assigned by trusted backend logic, never accepted from client-submitted profile fields. Use Firebase custom claims for broad roles and authoritative Firestore relationship records for per-child access. Recheck active relationships and account status on every protected operation; stale claims must not override revocation. Staff accounts require strong MFA and least privilege; no shared developer login.

### 3.1 Parent–student linking mechanism

1. Parent creates and verifies their own account, accepts guardian responsibilities and creates a child profile with minimal necessary information (display name, grade, teaching language).
2. Parent requests a child account invitation. Backend generates a cryptographically random, single-use, short-lived token, stored as a hash and bound to the child and guardian relationship.
3. Student signs in using a separately provisioned Firebase account and redeems the invitation. For younger learners without their own email, use parent-assisted account provisioning through a trusted backend; do not share the parent's credentials or fabricate email addresses. Choose the final child authentication method before implementing this flow.
4. Backend validates the invitation, verifies the parent's authority using an appropriate onboarding process, and activates the relationship. No student self-registration into an unmonitored account and no tutor access until guardian authorization is active.
5. Parent can manage multiple children, switch dashboards and revoke a child's sessions. Additional guardians require verified authorization and explicit approval, with a process for custody disputes; never link by guessing a child ID or searching public profiles.
6. Revocation blocks new access immediately, invalidates outstanding invitations and terminates active class/chat access where applicable. Historical records remain subject to authorized retention and safeguarding rules.

Suggested relationship model: `guardianLinks/{linkId}` with `parentUid`, `studentUid`, `status`, `permissions`, `verifiedAt`, `createdAt`, `revokedAt`. Relationship membership is controlled only by backend. The primary guardian can authorize bookings; other guardians receive only explicitly granted permissions.

## 4. RBAC and resource authorization

Legend: Own = own account; Linked = actively authorized child; Assigned = tutor's authorized class or engagement only. Every operation requires authentication plus object-level authorization, not merely role checks.

| Capability | Parent | Student | Tutor | Admin/staff |
|---|---|---|---|---|
| Browse approved tutor profiles and public reviews | Yes | Yes | Yes | Yes |
| Access tutor NIC/mobile/legal identity records | No | No | Own via protected onboarding/correction flow | Identity reviewer only |
| Manage child profile | Linked | Limited own fields | No | Exceptional authorized support |
| Post tutoring request | Linked | No | No | Moderate |
| Apply to request / post hourly-rate listing | No | No | Own, approved tutors | Moderate |
| Approve tutor, booking, price or cancellation | Linked | No | Accept own engagements | Dispute support |
| Attend live lesson | Linked, optional observer | Own booked lesson | Assigned | No routine access |
| Watch lesson recording (within 10 days) | Linked | No by default | No playback by default | Exceptional safeguarding access only |
| View student work and class activity | Linked | Own | Assigned | Exceptional authorized support |
| Submit confidential student progress feedback | No | No | Assigned | No routine access |
| Read confidential student progress feedback | Linked | No | Own authored feedback only | Exceptional safeguarding access only |
| Chat with tutor | Linked engagement | Own approved engagement | Assigned | Report-based access only |
| View original and deleted tutor messages | Linked | Visible messages only | Visible messages only | Report-based access only |
| Publish tutor rating/review | Linked, completed class | No direct publication | No self-review | Moderate |
| Manage identity verification | No | No | Submit own documents | Identity reviewer only |

Default-deny everything else. Parent-only recording playback is a recommended interpretation of the supervision requirement; confirm whether children should also be able to replay lessons. Public tutor reviews are separate from private tutor-to-parent student feedback.

## 5. Tutor registration and public profile

### 5.1 Private identity information

Collect full legal name, Sri Lankan NIC number, mobile number, academic qualifications, highest academic level achieved and live camera-captured profile photo. Store legal name, NIC, mobile and verification evidence in restricted collections inaccessible to ordinary parents, students and other tutors. Only explicitly authorized identity-review personnel on the platform operator side may view them; ordinary developers/support staff do not automatically gain access. Tutor can submit/correct their own information through a protected workflow. Never expose NIC or phone in public API responses, logs, analytics or search indexes.

Validate NIC formats server-side without inferring or publishing personal attributes. Prevent duplicate registrations using a protected keyed digest or another privacy-preserving uniqueness mechanism. Limit access to raw identity records, encrypt sensitive data, audit every staff read, and define a deletion policy before launch.

### 5.2 Camera-only profile photograph

- Open the device camera inside the tutor onboarding flow; no gallery, file picker or existing photo import.
- Capture a fresh photograph, show a preview, permit retake and require explicit submission. Strip unnecessary EXIF/location metadata.
- Upload through an authenticated, short-lived capture session; validate size, content type and ownership. Do not allow arbitrary image URLs or direct replacement of an approved photo.
- Camera capture is not proof of identity or liveness on compromised devices. Human review and, if required later, consent-based liveness verification are separate controls.
- Only an approved profile image becomes visible on the tutor profile. Photo changes require renewed review.

### 5.3 Qualifications and tutor approval

Collect highest academic level achieved, institutions, subjects/streams, relevant results or certificates, teaching grades, subjects, languages and experience. Example education levels: O/L completed, A/L completed, undergraduate, diploma, bachelor's degree and postgraduate. Define minimum tutor qualifications before launch; recommended pilot eligibility is adult tutors with verified relevant qualifications. Evidence is private; publish only approved qualification summaries and verification badges.

Account lifecycle: `DRAFT → SUBMITTED → UNDER_REVIEW → APPROVED` or `REJECTED`; approved accounts can be `SUSPENDED`. Unapproved tutors cannot list, apply, message children or teach. Provide rejection reasons and resubmission.

### 5.4 Public tutor profile

- Approved display name (separate from private legal name), camera-captured approved photo, bio.
- Academic qualifications and highest academic level achieved (approved summary).
- Subjects, grades, teaching languages, hourly rate in LKR, availability.
- Verified badge, aggregate rating, review count, parent-authored feedback/reviews and completed class count.
- Never reveal personal phone number, NIC, private legal name, certificate images or student performance information.

## 6. Marketplace

### 6.1 Parent requests

Parents can publish tutoring requests for a linked student: grade, subject, topic, preferred language, preferred schedule, class duration, optional budget and description. Use an anonymized child reference; do not expose name, school, address or contact information to prospective tutors. Attachments must be private and screened for unnecessary personal data.

Approved tutors browse open requests and apply with proposed hourly rate, availability, short introduction and proposed plan. Parent compares applicants, selects a tutor, confirms the price and creates a booking. Tutors see only their own applications. Parent can edit, close or cancel requests. One selected application per request in the MVP; enforce atomic acceptance.

Request states: `OPEN`, `MATCHED`, `CLOSED`, `CANCELLED`, `EXPIRED`. Application states: `PENDING`, `ACCEPTED`, `REJECTED`, `WITHDRAWN`.

### 6.2 Tutor listings

Approved tutors create and manage subject-based listings with grade(s), syllabus, teaching language, availability and hourly rate in LKR. Tutors can add an optional public remark of up to 160 characters. Parents browse/filter listings, request a session and approve the booking. Tutor accepts or declines. Record the agreed hourly rate and duration as an immutable booking snapshot; later listing changes do not alter existing bookings. Students may browse but cannot independently hire or incur charges.

## 7. Bookings, live classes and recordings

Booking states: `REQUESTED → ACCEPTED → SCHEDULED → IN_PROGRESS → COMPLETED`; alternative states `DECLINED`, `CANCELLED`, `NO_SHOW`, `DISPUTED`. Parent approval is mandatory before scheduling. Payment state, if later implemented, is separate.

- In-app live audio/video class; student and approved tutor join using backend-issued short-lived, room-scoped credentials. Authorized parent may observe/join with visible participant identity. No public room links or unrestricted meeting codes.
- Parent dashboard shows upcoming and completed classes, attendance, actual start/end, duration, recording status and student work. Notify parent when class begins/ends or is rescheduled.
- Record live classes server-side only after explicit, informed guardian and tutor consent and age-appropriate student notice. Persistent visible recording indicator; no covert recording. If recording is mandatory for the product, block the lesson when consent is absent or recording cannot be started; notify parent of any recording failure and mark incomplete recordings.
- Recordings are private, playable only by authorized linked parents by default. No public links, unrestricted downloads or permanent URLs. Issue short-lived access credentials only after checking authorization and expiry; prevent credential lifetime extending beyond expiry. Screen recording by a viewer cannot be guaranteed to be preventable.
- Retention is exactly 10 days from class end for access purposes. Set `expiresAt = endedAt + 10 days` using server time. Deny playback immediately at expiry. A scheduled deletion worker deletes video, audio, thumbnails, derived files and temporary copies, retries failures and audits deletion. Configure storage lifecycle policies as a fallback; lifecycle/TTL alone does not guarantee exact deletion timing. Avoid backups/versioning/soft-delete configurations that silently extend video retention; verify provider behavior before launch. Retain only minimal non-content deletion metadata and class attendance/history.
- If safety/legal preservation requirements conflict with the strict retention policy, seek appropriate advice before launch and explicitly document any lawful exception; do not silently retain extra copies.

## 8. Learning activity and tutor feedback

Tutor can assign tasks/homework, share permitted class resources and mark work reviewed for assigned students. Students submit work (text, image or approved file). Parent sees assignments, submissions, completion, attendance and progress. Tutor records confidential feedback on understanding, strengths, areas for improvement and next steps. Only the linked parent receives this feedback; the author can manage their submitted feedback through an audited workflow. Student cannot read private feedback through UI, database, notifications or direct API calls. Distinguish private progress feedback from ordinary instructional messages and public ratings.

## 9. Messaging and parental oversight

- Student–tutor and parent–tutor chats are available only within parent-authorized engagements. Parent can read every message between their linked student and tutor and can communicate directly with the tutor.
- Chats clearly identify sender role and child/engagement context. Inform students and tutors before first use that guardians can read the full conversation, including deleted messages. No disappearing messages, secret chats or off-platform contact solicitation.
- Implement deletion as a tombstone, not destructive client deletion: store original message content in protected server-controlled history, plus `deletedAt`, `deletedBy`, reason and visibility. Standard participants see a deleted placeholder; authorized parent can see original content and attachments marked deleted. Preserve edit history as well if editing is offered. Original evidence must never be downloadable by unrelated users.
- Store original content separately from ordinary message projections so a student or tutor cannot fetch deleted text through direct database reads. Backend atomically writes both views; client cannot hard-delete or overwrite history.
- Parent visibility covers student–tutor chats for their linked child, not other families' messages or unrelated tutor conversations. Parent–tutor private conversations need not be visible to the child.
- Text and approved attachments, message reporting, blocking/suspension, rate limits and safe notification previews. No public chat. Avoid exposure of NIC/mobile or other personal contacts. Staff access only for authorized, logged safeguarding investigations.
- Chat retention is distinct from recording retention. The requested parental access includes deleted messages, but indefinite retention is not assumed. Establish a disclosed, proportionate chat retention period and lawful deletion/report-preservation workflow before production. The 10-day rule applies specifically to class recordings.

## 10. Ratings and public reviews

After a completed booking, the authorized parent can submit one 1–5 star rating and optional written public review of the tutor. Show aggregate rating, review count and moderated review text on tutor profiles. Use anonymized parent display identifiers by default. Do not publish child identity, school, private progress or class recordings. Allow reporting and moderation of abusive or identifying content. Prevent duplicate, fake and self-reviews; compute aggregate ratings server-side. No automatic suspension or withdrawal restriction solely for negative ratings; complaints require review. Student-to-tutor public ratings are deferred unless guardian approval is designed.

## 11. Administration and safeguarding

Admin portal: tutor verification queue, qualification review, account moderation, listing/request moderation, complaints, audit logs, recording deletion failures and usage monitoring. Separate identity review permissions from general support. Staff can access private learning records only through an explicitly authorized and logged case. Provide guardian reporting, emergency account suspension, session termination and a documented incident response process. No direct database browsing of children's private material for routine support. Review Sri Lankan child protection, privacy/data protection, consent, contracting and payment obligations with qualified local advice before production; do not treat this document as legal clearance.

## 12. Low-cost technical architecture (recommended)

| Layer | Choice | Cost strategy |
|---|---|---|
| Mobile | React Native + Expo + TypeScript | Shared Android/iOS codebase; Android-first pilot recommended; native development build for video/camera dependencies as needed |
| Admin web | React + Vite + TypeScript | Static deployment on Firebase Hosting; no always-on web server |
| Authentication | Firebase Authentication | Email/password, verified email; avoid paid SMS by default |
| Database | Cloud Firestore | One database, bounded queries, indexes and paginated chat; separate sensitive documents |
| Trusted backend | Cloud Functions for Firebase | Serverless; role assignment, links, bookings, message mutations, token generation, deletion |
| Media/files | Private Cloud Storage for Firebase / Google Cloud Storage | Separate recording bucket, short retention, compressed assets and controlled access |
| Notifications | Firebase Cloud Messaging | Generic notification content; no sensitive data on lock screens |
| Live classes | LiveKit Cloud candidate + server-side Egress | Metered video/recording; benchmark before committing; no custom media server for MVP |
| Local testing | Firebase Emulator Suite | Develop auth, rules, database and functions locally without production usage |

Firebase alone does not supply live video conferencing or server-side recording. LiveKit is a proposed provider, not a finalized contract. Firebase production Storage and Functions may require a billing-enabled Blaze project even with included usage allowances. This app cannot be promised to operate entirely free. A self-hosted video server is not automatically cheaper once recording, bandwidth and maintenance are included. Confirm region availability and data residency before selecting providers.

### 12.1 Cost controls

Start with a closed pilot and small class concurrency; default video quality to a modest resolution (e.g. 360p/480p), audio-first fallback, one composite recording per lesson, recording only during class, no duplicated media, strict expiry. Set configurable maximum lesson length, concurrency, upload size and per-account request limits. Page chat and request lists, unsubscribe inactive real-time listeners, avoid global feed listeners, and use server-side aggregates instead of repeated full scans. Configure billing alerts, quota monitoring and application-level limits; alerts are not a guaranteed spending cap. Restrict function scaling where supported. Measure cost per completed lesson, including participant minutes, recording/export, storage, playback traffic and database usage. App store developer fees and payment processing are additional costs. No fixed monthly price estimate until usage and provider plans are known.

For the first pilot, do not implement integrated payments/wallets until business and safeguarding rules are agreed. Hourly rates and agreed booking prices remain functional; use a controlled test environment or an explicitly approved pilot settlement process, not unregulated custody of funds. Future payments require provider support, refunds, dispute handling, reconciliation and verified webhooks. Do not expose tutors' private contact details to arrange payments.

## 13. Suggested Firestore data model

| Collection | Purpose |
|---|---|
| `users/{uid}` | Minimal account status and role metadata; no private identity fields |
| `studentProfiles/{uid}` | Grade, language and learning preferences; restricted |
| `parentProfiles/{uid}` | Guardian profile and settings |
| `guardianLinks/{id}` | Parent–child relationship and permission scope |
| `guardianInvitations/{id}` | Server-only hashed, expiring invitation records |
| `tutorProfiles/{uid}` | Approved public-facing tutor details only |
| `tutorIdentity/{uid}` | Restricted legal name, NIC, mobile and verification evidence references |
| `tutorVerification/{id}` | Review decisions and verification workflow |
| `listings/{id}` | Tutor offerings and current hourly rates |
| `requests/{id}` | Sanitized parent-posted tutoring needs |
| `requestPrivate/{id}` | Private child linkage and request details |
| `requests/{id}/applications/{id}` | Tutor proposals and decisions |
| `bookings/{id}` | Guardian/student/tutor IDs, agreed rate, duration and status |
| `classes/{id}` | Session timing, attendance, room reference and recording status |
| `recordings/{id}` | Private object path, consent, expiration and deletion state |
| `assignments/{id}` | Assigned work and engagement scope |
| `submissions/{id}` | Child work and private attachment references |
| `progressFeedback/{id}` | Tutor-to-parent confidential assessment |
| `conversations/{id}` | Engagement participants and authorized scope |
| `conversations/{id}/messages/{id}` | Participant-visible message projections |
| `conversationHistory/{id}/messages/{id}` | Immutable original/edit/deletion history; backend-controlled, guardian-authorized reads |
| `reviews/{id}` | Public moderated parent ratings, booking uniqueness enforced |
| `reports/{id}` | Safeguarding and moderation cases |
| `auditLogs/{id}` | Restricted staff access and security events, minimal metadata |

Store server timestamps, owner IDs and explicit lifecycle statuses. Store money as integer minor units, with `currency: LKR`; never use floating point for financial calculations. Firestore rules do not hide individual fields within readable documents: keep private fields in physically separate documents. Storage paths require independent authorization rules or protected server-issued access. Do not use public Firebase download-token URLs for private media. All backend Admin SDK operations bypass Firestore rules, so every function must independently authorize the caller.

## 14. Key trusted backend operations

`createChildInvitation`, `redeemChildInvitation`, `revokeGuardianLink`, `submitTutorVerification`, `reviewTutor`, `publishListing`, `publishRequest`, `applyToRequest`, `acceptApplication`, `createBooking`, `approveBooking`, `issueClassToken`, `startRecording`, `finalizeClass`, `getRecordingPlayback`, `deleteExpiredRecordings`, `sendMessage`, `deleteMessage`, `getGuardianChatHistory`, `submitProgressFeedback`, `publishReview`, `reportContent`.

Require Firebase ID token verification, active role and relationship checks, input validation, rate limiting, idempotency for state transitions, server timestamps, transactional writes where needed, and audit records for sensitive operations. Use App Check as defense in depth, not as authorization. Store secrets in server-side secret management; never bundle admin credentials or video provider keys in the mobile app.

## 15. Required interfaces

- Shared: onboarding, sign in, verification, privacy/consent, notifications, account settings and reporting.
- Parent: child management/linking, dashboard and child switcher, tutor search/profile, requests and applications, bookings/calendar, live observation, recording library with expiry, work/submissions, confidential feedback, full chat history including deleted messages, reviews.
- Student: linked-account onboarding, dashboard, upcoming classes, class room, tasks, submissions, visible tutor chats, report/help. No parent-only feedback, purchasing or guardian controls.
- Tutor: private onboarding, camera capture, qualification evidence, approval status, public profile editor, listings, request feed/applications, bookings, live classroom, assignments, feedback authoring, chats and ratings.
- Admin: restricted login, verification, reports, account controls, marketplace moderation, audit and cost/retention monitoring.

## 16. Implementation roadmap

1. Foundation: monorepo, Firebase emulator, auth, staff roles, security rules, parent–child linking and RBAC tests.
2. Tutor onboarding: camera-only flow, private identity storage, manual verification and approved public profiles.
3. Marketplace: parent requests, tutor applications/listings, search, booking and parent approval.
4. Messaging and learning: protected original message history, deleted-message visibility, assignments, progress feedback and parent dashboard.
5. Live class pilot: room authorization, recording consent, observation, playback expiry, automatic deletion and cost measurement.
6. Reviews, moderation, accessibility, localization, security review and closed beta. Payments only after separate approval.

Suggested repository: `apps/mobile`, `apps/admin`, `functions`, `packages/shared`, `firebase/firestore.rules`, `firebase/storage.rules`, `firebase/firestore.indexes.json`, `docs`, `tests`. Adapt to Firebase CLI layout as needed. Maintain development and production projects separately. Build with synthetic test identities and no real children's data until launch readiness is confirmed.

## 17. MVP acceptance tests

- Unlinked student cannot message, book or enter a class; parent invitation is single-use, expires, and cannot be redeemed for another child.
- Parent A cannot read child B, including by changing IDs in API requests, querying Firestore directly or reusing room tokens.
- Student cannot obtain private feedback, original deleted chat messages, private identity fields or parent-only recordings via API, Storage or notification payloads.
- Linked parent sees original text and authorized attachments after student or tutor deletes a message; unrelated parent sees nothing.
- Tutor cannot access another tutor's private records or unrelated student work. Unapproved tutor cannot publish, apply or teach.
- Gallery selection is absent from tutor profile capture; invalid uploads are rejected and changes require approval. Camera-only flow is not represented as tamper-proof identity proof.
- Public tutor profile contains approved display name/photo/qualifications/rating/reviews but not private NIC, mobile or legal name.
- Parent publishes request; approved tutor applies; parent selects tutor; exactly one booking is created under concurrent acceptance attempts; agreed rate cannot be silently modified.
- Recording cannot start without required consent. Unauthorized users cannot join/play. At 10 days, playback is denied immediately, existing issued credentials expire no later than deadline, media deletion is retried and failures surface to staff.
- One review per completed booking, no self-review, no private child feedback in public review data.
- Revoked guardian relationship removes access, including active subscriptions and class authorization; stale tokens cannot create new access.
- Emulator tests cover direct database and Storage access, backend authorization, negative cases and cost limits before production release.

## 18. Decisions requiring confirmation before production

- Final brand name; exact supported grades and initial subjects/languages.
- Minimum tutor age/qualifications, verification evidence and guardian authority verification procedure.
- Whether tutor legal name is private as interpreted here, with only approved display name public; whether students may replay recordings.
- Child sign-in method, additional guardian permissions and custody dispute handling.
- Group vs one-to-one lessons, maximum class duration, cancellation policy and review scale (proposed 1–5 stars).
- Chat and identity retention periods, deletion/consent policies, legal and child safeguarding review.
- Video provider, region, billing thresholds and expected pilot usage.
- Payment model, commission, settlement method and refund/dispute policies; none finalized in this revision.

## 19. Implementation references

- Original source: Team Cruzzies, Ideasprint 2024 proposal, especially solution (PDF page 3), business model (page 4), technical overview (page 5) and user scenario (page 6). Revised user requirements take precedence.
- Firebase pricing: https://firebase.google.com/pricing/
- Firebase billing plans: https://firebase.google.com/docs/projects/billing/firebase-pricing-plans
- LiveKit pricing: https://livekit.com/pricing
- LiveKit recording/egress: https://docs.livekit.io/transport/media/ingress-egress/egress/
- Pricing references checked 2026-11-30; verify current rates and service limits before deployment.

## 20. Instructions for Codex

Treat this document as the product baseline. Do not weaken authorization, parental oversight, tutor identity privacy, camera-only capture or recording retention to simplify implementation. Build phase by phase with tests and document assumptions. Do not implement real payments, production identity collection or recording of real children until the relevant open decisions and safeguards are approved. Use mock services in development for paid media operations. Never expose secrets or private data. Before marking a feature complete, demonstrate the applicable positive and negative acceptance tests.
