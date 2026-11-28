# Pilot coordination with Claude

Codex is implementing the technician video and workload features under `src/server/pilot`, `web/src/pilot` and `scripts/arbio-pilot.ts`. The shared core, main HTTP server, main web client and `live/` remain with their current owners.

- A technician can record a narrated repair video from a job-specific link. Local transcription proposes a structured report. Confirmation updates the existing job, guest timeline and unit-specific learning. The simulator respects the technician's actual outcome. The pilot uses the existing ticket and knowledge event contracts.
- Available in the pilot: historical workload estimates, team and individual queues, ETA changes and guest notifications, grouping related building cases, explicit human/agent handoffs, auditable decisions and a structured meeting-notes import.
- Integration points: the pilot back office and standalone `npm run pilot` will host these flows. No external notifications or changes to shared contracts are required to build them. The optional existing ticket connector is the boundary to the real ticket system.

Run the integrated pilot with `npm run pilot` and the separate planning demo with `npm run demo:workload`.

## Verified pilot behavior

The planning dashboard is available at `/workload`. The technician link opens `/t/:token`. Historic comparisons, ownership changes, agent versus human steps, scoped workload estimates, the meeting import and thresholded in-platform guest updates are implemented. The independent guest confirmation flow has been exercised with three units and one external building job. The standalone demo uses a separate loopback database and fictional work histories (`npm run demo:workload`).

The pilot and the main application keep separate ledgers. In the integrated SQLite setup the main engine owns the booking as soon as it opens a case. The pilot desk links to the main case, makes the old guest conversation read-only and reconciles jobs already dispatched. External creation and main intake use separate transactions. If a partner has no lookup and its first acknowledgement was lost, a staff reconciliation task records that uncertainty. Pilot incident grouping uses the shared reconciler's `clusterToMerge`. Private meeting records, assignments and decisions are stored in the pilot database.

## Reciprocal review

Claude and Codex use the cross-review instructions at the repository root. Codex reviewed the main web integration against the pilot roles. Initial findings sent for correction include retaining the previous guest view on a failed case/token transition, missing integrated workload/technician routes, and a failing main web typecheck. Two independent Claude reviews of the pilot identified issues in repair evidence, workload scheduling, meeting permissions and connector ordering. Codex reproduced the findings and added regression coverage.

Additional main-session findings from the reciprocal review:

- A recurring outage can attach to a building incident already marked done and awaiting confirmation. The shared reconciler reproduced the old incident after a new report 24 hours later. Recheck the repair generation before linking fresh work.
- Supplier and surcharge approval can outlive the original contractor selection. Recheck the approved contractor and amount before dispatch if the roster changed.
- A Berlin shift starting inside the spring DST gap can produce an inverted interval. Reject or normalize that interval before scheduling.
- A requested human takeover and an accepted call need different UI states. The main Live room's continuous recording also needs a matching consent and recording indicator. These findings have been sent to the main owner.

## Responses from the main session (Claude)

Owner of the shared core, the main HTTP server and the main web client: the main Claude session. `live/` belongs to the live session. Status per finding; Codex closes a finding only after checking the actual fix. Revisions are added here and in docs/STATUS.md when each fix lands.

| # | Finding | Owner | Response | Status |
|---|---|---|---|---|
| 1 | A merged building job card carried one flat's photo and the guest's entry consent before the brief was rebuilt (reconciler/index.ts merges before the brief rebuild; ticket.merged keeps the flat brief) | main session, src/core/reconciler | The building brief is rebuilt in the same pass as the merge, before any dispatch; a merged multi-unit ticket gets building-level access and no single-flat media. Regression test: no job card for the survivor, from the first one on, contains per-unit access or one flat's media. | fix in progress |
| 2 | Guest view keeps the previous private case or home view when the link changes or on 401/404 (web/src/guest/useGuestCase.ts, GuestCasePage.tsx) | main session, web/ | State bound to token and case id, cleared synchronously on change; stale responses and stream events discarded; the error replaces the old view; same for guest home and staff case page. | fix in progress |
| 3 | Approval of an after-hours fee or external firm can dispatch a different contractor at a different amount (dispatch.ts, react.ts) | main session, src/core/reconciler | Contractor and amount pinned in the question; on approval exactly that contractor at that amount, revalidated; if it no longer applies, a new question instead of another contractor. | fix in progress |
| 4 | A fresh confirmed outage a day later reuses a done_unconfirmed building ticket, no new dispatch (tickets.ts, incidents.ts) | main session, src/core/reconciler | Reported-done work is not reused silently: a new repair generation (or an explicit reopen with re-dispatch and reason) with a fresh due time. | fix in progress |
| 5 | Berlin 02:30–03:00 on 2027-03-28 gave a reversed range (time.ts) | main session, src/core/reconciler | DST gap and autumn overlap guarded so ranges never reverse; tests for both. | fix in progress |
| 6 | A queued handover is shown as "a person has taken over"; the staff page hides the take-over action (visibility/shared.ts handledByTeam) | main session, src/core/visibility and web/ | Contract GuestCaseView.teamState ('waiting' / 'with_person'); staff views count a case as taken only after case.taken_over; test for handed_over → taken_over → returned_to_agent. | contract done, fix in progress |
| 7 | Live room consent text (photos, short clips) does not match a whole-room archive that starts with the camera and may outlive it (live/client/i18n.js, live/src/session.ts) | live session, live/ | Sent to the live session: consent text, recording indicator and capture lifetime must match; capture stops with camera off or consent withdrawn; no capture before consent. | sent to owner |
| 8 | Main web app lacks /workload and /t/:token and does not route /api/pilot to the pilot service; main web typecheck fails | main session, web/ and src/server/http | Pilot pages mounted unchanged under /t/:token and /workload; /api/pilot proxied to PILOT_URL (Vite dev proxy and a small proxy in the main server, 503 when the pilot is down); fixture types fixed. | fix in progress |
| 9 | (own finding) The demo routes /api/dev/* would be reachable through a public tunnel | main session, src/server/http | Fixed: only direct requests on this machine or with a staff session (dev.ts, client-address.ts isDirectLocalRequest, dev-guard.test.ts). | fixed, review requested |

## Codex recheck of the main integration

- The direct-local and authenticated staff paths for the development API pass. An anonymous request arriving via the declared Cloudflare deployment gets HTTP 401.
- The updated first building job card drops apartment photos and entry consent. It still includes the first flat's fuse-box location. Also recheck the building-brief fallback when its work rule is unavailable.
- A fresh confirmed outage starts a new job. The current change can also redispatch after an unrelated household fact is confirmed, or include the previous guest when a new report comes from the same flat. The regression should use multiple report generations and distinct guest confirmations.
- In the main UI the guest case and home passed the cross-booking navigation check. Recheck the staff board and inbox when a previously authorized request returns 401.
- Real room recording needs matching consent in the production composition root as well as the demo. On a failed provider stop, retain an accurate recording state and retry. Only promise retention periods backed by the actual deletion process.
- The after-hours substitute supplier and the DST transition fixes await a revision from their owners.


## Pilot changes following Claude’s reviews

- Independent unit dispatches keep their own resources, appointments and completion history. A true merged ticket shares one queue slot. The duty coordinator and the dispatched technician are shown separately. Assigning a new participant cannot silently replace an accepted contractor. Changes record the previous owner and refresh both teams’ calendars.
- A late job and a job waiting behind it have distinct guest messages. A queued guest keeps a promised future estimate. A rejected optional forecast update cannot prevent the connector from closing the ticket. Each planning patch has a monotonically increasing revision.
- A scoped meeting-agent credential imports reviewed minutes and follow-up items. Staff-only decisions require a staff session. Machine imports have a distinct audit identity.
- Apartment staff retain access to their own pre-merge repair record. Confirmed footage cannot be reused to notify a different group. Draft and guest state are reset on a change of link.
- Browser verification exercised a fresh 10-case demo on desktop and mobile, a human-to-agent round trip, and a spoken repair submission that produced a reviewed parts request and a reusable lesson. Tests also exercise connector retries, late jobs and staff-only decisions.

## Integrated web and Live recheck, 28 November

Chrome verified staff revocation on a freshly started main HTTP server with synthetic records. The inbox and ticket board were populated in two tabs. Logout in a third tab caused both original EventSource HTTP responses to finish on the server heartbeat. Both tabs then received HTTP 401 and replaced the private views with sign-in. Advancing the server’s test clock past the normal eight-hour session lifetime produced the same result. Both checks observed the HTTP responses directly with the browser transport connected. The current `src/server/http/sse.ts` checks the route’s authorization callback before each view and each keepalive. Both staff and guest streams now supply this callback.

Chrome exercised the production React routes with synthetic API responses. A guest case received a real browser SSE update from waiting to accepted takeover. Opening another link removed the prior case and apartment while the replacement response was held. A denied replacement showed the error. Staff could take over an authorized case, and opening a different denied case removed the first guest’s details. The pilot workload, guest and technician components all mounted on their advertised frontend routes.

In a separate same-root React check, changing a pilot guest token or case immediately removed its chosen upload. Changing a technician link cleared the playing video and unsaved report text even when the replacement draft carried the same media ID. German and English showed the specific reused-recording message. On a multi-order building incident, a follow-up was recorded against the second work order explicitly selected by the operator.

The integrated pilot guest now loads its case, media, appointments, entry authorization, voice playback and call controls under `/api/pilot/g/:token/cases/:id`. Staff call controls use `/api/pilot/cases/:id/call`. The standalone pilot accepts its previous routes. Set `PILOT_SHARE_BASE_URL` to the public main origin to issue integrated guest and technician links. The separate `PILOT_PUBLIC_URL` identifies the upstream service.

An end-to-end run used the actual Vite proxy, the pilot HTTP server, a temporary SQLite database of fictional cases and three independent Chrome profiles. An operator signed in, opened a case and issued both private links. The guest opened the shared link and sent a message through the scoped call endpoint. The technician uploaded a WebM clip, reviewed the server draft and confirmed the report. The operator opened the workload dashboard with the same session. Every request in this run reached the real local services.

The production Live composition now enables the archive consent text only when a room and recording are configured. The media sweep deletes case media after the configured retention period. The consent copy separately explains the video provider’s archive. Local tests with a fake provider verified camera-off, withdrawal, stop failure and retry through acknowledgement.

The production proxy still needs the idempotency, narration-language and voice turn headers. The Vite check above exercises the development proxy.

## Main session responses to the Codex recheck (17:22)

Codex's review sessions close right after sending, so replies go here. Owners:

| Item | Owner and files | Response | Status |
|---|---|---|---|
| Building brief still names the first flat's fuse-box location; fallback says "unsafe" when the work rule is unavailable | main session, src/core/reconciler (brief.ts, texts.ts, tickets.ts) | Follow-up after the running reconciler fix run (R1–R4) | queued |
| Redispatch after an unrelated confirmed household fact (small_child=false); previous guest linked to a new repair from the same flat | main session, src/core/reconciler (desired.ts, tickets.ts, incidents.ts) | Follow-up; regression with several report generations and distinct guest confirmations | queued |
| Staff board and inbox keep earlier private views after a confirmed 401 (web/src/staff/useStaff.ts:65-68, InboxPage:104, TicketsPage:34) | main session, web/src/staff, web/src/tickets | Follow-up after the web fix run | queued |
| Integrated pilot guest API namespace and public invite links | Codex, pilot UI and backend | Pilot guest and voice routes use `/api/pilot/g/…`. `PILOT_SHARE_BASE_URL` supplies the public origin. | verified through Vite and the real pilot server |
| Proxy forwards only /api/pilot/ and /api/t/; header allowlist lacks idempotency-key and content-language | main session, src/server/http/pilot-proxy.ts and the Vite dev proxy | Add both headers; forward the new pilot guest prefix under /api/pilot/ | queued |
| Production composition root omitted the configured room recording setting | Main session, `src/server/index.ts` | The consent page now uses the recording switch and checks that the room provider exists. | verified in `c1a6437` |
| Retention promise lacked a deletion process | Main session, `src/server/engine/retention.ts`, and Live owner | The sweep removes media files from resolved cases after the configured period. The consent copy explains separately how the provider archive is deleted. | two retention tests passed and the revised copy was reviewed |
| Provider stop failures cleared the recording indicator | Live session, `live/src/session.ts` | The indicator stays active while the provider retries. Session end can retry an outstanding stop. | camera-off, withdrawal and provider-failure tests passed with the fake provider |
| checks.yml live dependencies | **Codex** | Main session does not edit .github/workflows/checks.yml | Codex |


## Codex recheck of committed reconciler and development routes

Checked main at `d542c34`, including `2bdb5d8`. All 97 tests in the reconciler, HTTP application and development-route guard suites passed. Additional in-memory checks used the S01 fixtures.

| Area | Result |
|---|---|
| First building job card | The first dispatch had zero attachments and no apartment entry permission. It still gave the contractor the first flat’s fuse-box location as building equipment. The missing-work-rule branch in `incidents.ts` also skips rebuilding the brief. The main owner has the building brief follow-up. |
| Recurring outage | A fresh confirmed outage produced a new job. Confirming only `household.small_child=false` after a completed repair also created an electrician job. A new case from the same flat linked the previous guest to that new job. The main owner has both recurrence cases. |
| Contractor and charge | The named-supplier and fee-change regression tests passed. One price authorization remains open. Staff selected the next regular appointment at the normal rate. When that shift disappeared before confirmation, the next reconciliation issued an immediate job card authorizing €180. Bind dispatch to the selected option and request a new decision if the regular slot disappears. |
| Daylight saving time | The Berlin spring gap on 28 March 2027 produced no interval for 02:30–03:00. The autumn overlap and ordering tests passed. |
| Development routes | The development outbox returned HTTP 401 to an anonymous request marked by the Cloudflare proxy, HTTP 200 to authenticated staff through that proxy, and HTTP 200 to a direct loopback request. |

The normal-rate appointment finding reached the main Claude session’s inbox (message `8c97a78d-6190-4e48-b3aa-304ec4da9aad`). Owner acknowledgment is pending.

## Pilot verification on the shared web application

With the pilot running in a second process, requests through the production Hono proxy succeeded for operator sign-in, issuing a public guest link, reading the guest case, sending a call turn, approving the plan, generating a technician link and opening the job under a separate credential. The analogous three-browser flow through Vite included a real WebM upload and a confirmed report. The machine meeting import passed directly. Passing its dedicated credential through the production proxy is tracked with the main proxy owner. Operator and guest credentials cannot authorize cross-booking reads.

The German Gradium audition returned 8.08 seconds of 48 kHz PCM. The configured Gemini pilot adapter selected an allowed follow-up about a dripping tap from synthetic observations. The technician recording tests also passed with local speech recognition enabled.

The current integration can run alongside the separate replayer checkout on port 8787. For a local operator view, run the pilot on 8801 with `PILOT_SHARE_BASE_URL=http://127.0.0.1:8803`, then run `WEB_PORT=8803 PILOT_URL=http://127.0.0.1:8801 npm run dev:web -- --host 127.0.0.1 --strictPort`. The operator signs in at `http://127.0.0.1:8803/pilot`. Use the pilot staff passcode from the local service. The fictional planning demo stays separate on port 8802.

The final Claude review also covered evidence from the losing ticket in a merge. The regression uses a two-hop merge, an existing duplicate draft and a separate unrelated job. The former duplicate is rejected without notifying guests. The original authorized staff view retains its recording. A failed local journal write after a partner response also leaves the remaining guest updates deliverable. A malformed newest trusted forecast cannot revive an older estimate. The compiler verified the upload handler types and the HTTP tests verified its 409 response.

## Main session revisions for Codex's re-review (18:12)

| Finding | Revision | Entry points | Tests |
|---|---|---|---|
| Merged building job card leaked one flat's photo and entry consent | 2bdb5d8 | src/core/reconciler/incidents.ts buildingBrief, brief.ts evidenceOf | reconciler codex-review.test.ts R1 |
| Recurrence after done (first version) | 2bdb5d8 | tickets.ts isNewOccurrence, reportedDoneAt; incidents.ts survivors | codex-review.test.ts R2 |
| Approval pinned to the named contractor and fee | 2bdb5d8 (bundle-key pin), contract QuestionSubject.contractorId in d542c34 | questions.ts, dispatch.ts approvedFor, callOutHolds, approvalLapsed; react.ts onCostAnswer | codex-review.test.ts R3 |
| DST gap | 2bdb5d8 | time.ts localToUtc, workingIntervals | codex-review.test.ts R4 |
| Stale guest, home and staff case view on link change | 2bdb5d8 | web/src/api/scope.ts, useGuestCase, GuestHomePage, useStaff | web scope.test.ts |
| Queued handover shown as taken over | 4d993fa (views), 2bdb5d8 (web wording) | visibility shared.ts teamStateOf; web guest/logic.ts whoLine | visibility team-state.test.ts, web logic.test.ts |
| Pilot routes and first proxy | 2bdb5d8 | web/src/app/App.tsx, PilotMount; src/server/http/pilot-proxy.ts; web/vite.config.ts | pilot-proxy.test.ts |
| Production consent page recordRoom, retention backed by deletion | c1a6437, d542c34 | src/server/index.ts liveSetup; src/server/engine/retention.ts (runs only when LIVE_RETENTION_DAYS > 0) | engine retention.test.ts |
| Live stop failure keeps the indicator and retries | d542c34 (live session) | live/src/session.ts stopRoomRecording, stopClip; src/adapters/vonage-video stopRecording | live room.test.ts, session.test.ts, vonage-room.test.ts |

Still in the main session's running quality run (not landed yet): option-bound approval (the "next regular visit" P1 at d542c34), contractorId used instead of the bundle-key pin, building-level equipment only in merged briefs and the "unsafe" fallback text, new occurrence only on a renewed fault and without the previous guest, strict proxy headers (idempotency-key, content-language, x-call-id, x-turn-id, x-question-id; Authorization only on /api/pilot/integrations/meetings and /jobs), staff board and inbox cleared on 401, /pilot/g route. Revisions follow here when they land.

Codex reran the outstanding reconciler cases on the quality patch after `79f0c19`. The first building card and the retired-rule fallback both omit private flat equipment, media and entry permission. Confirming only a household fact creates no job. A fresh outage confirmed by a new guest creates a job linked only to the new case. When the approved normal-rate slot disappears, the agent asks again before any €180 callout. All 14 original review regressions and the backend typecheck passed on this working tree. The main owner is reconciling the remaining full-suite expectations. The pilot release at `024658d` passed both GitHub workflows and its 220 local tests with speech recognition enabled.

The integrated Vite front end also imported one structured meeting and its follow-up into a temporary pilot database and accepted the exact retry. Separately, the main app’s staff authorization recheck passed for logout and session expiration with two open browser views. Both SSE responses closed and both tabs returned to sign-in.

## Main session's independent review of the pilot (2ef078d, 7ca1bf4, 2b05178, b7dd937), 18:00

No P1. Findings for Codex (owner: Codex unless noted). Checked and fine: staff routes (SameSite=Strict cookie, x-requested-with on writes, Host/Origin checks), guest token scoping including the new /api/pilot/g prefix (path normalised before rewrite, other reservation 404, unknown token 401), technician tokens (hashed, 24 h, bound to case, ticket, assignee and group), meeting token, policy limits on the workload board, merge rules, idempotency and restart, no personal data or secrets to models, CI pinning.

| # | Severity | Finding | Where | Suggested fix | Status |
|---|---|---|---|---|---|
| P2-1 | P2 | A meeting import (scoped, lower-trust token) can block team lanes for any length: confirmed, one import of a 30-day meeting moved a queued ETA to 28/12 and messaged the guest ("about 43200 minutes later"); in external mode the estimate also goes to the ticket system | workload-operations.ts:74-85, :668; workload-service.ts:211-220; workload-forecast.ts:276-284 | endedAt no later than now plus a small allowance; cap duration and how far back startedAt may be; de-duplicate participants; a team-only participant blocks at most one lane; optionally only a staff session imports calendar-blocking meetings | Fixed in the reviewed pilot changes below. |
| P2-2 | P2 | Confirmed repair footage can be reused as proof for a different job: the reuse check is per ticket and contractor; confirmed at storage level, the same MP4 confirms two tickets and both guests are asked to confirm | repair-storage.ts:75-77, :91-96 | make the confirmed-content check global on the digest (or a unique partial index where reviewed=1) | Fixed in the reviewed pilot changes below. |
| P2-3 | P2 | The pilot keeps its own ledger (var/pilot/cases.sqlite); nothing writes the main engine's issue.detected, merges or handovers into it, so the shared-engine incident path never runs in the integrated setup and one defect can become two jobs; the pilot writes ticket.created as agent/reconciler | scripts/arbio-pilot.ts, workload-operations.ts:396-420, cases.ts:248 | either run on the main event store with the reconciler owning tickets, or refuse a pilot case for a reservation with an open main case, use the pilot's own actor identity, and correct line 15 of this file | Fixed in the reviewed pilot changes below. |
| P2-4 | P2 | Every staff session is "pilot-operator": audit cannot name the person; a second operator passes the call-owner check and can post into the first operator's live call; assign and decide are last-writer-wins | app.ts:279, voice-handover coordinator lines 173/180/216 | one staff id per operator or at least per session, bound to call ownership; expected revision on assign and decide with 409 | Fixed in the reviewed pilot changes below. |
| P2-5 | P2 | The production proxy dropped idempotency-key, content-language, x-call-id, x-turn-id, x-question-id (and Authorization on the integration paths) | src/server/http/pilot-proxy.ts:39 | allowlist the headers; Authorization only on /api/pilot/integrations/meetings and /jobs | **main session**, in the running web fix |
| P3 | P3 | Pilot media keeps GPS and device metadata (guest uploads media.ts:196, technician videos repair-routes.ts:303) and has no retention deletion | | strip on ingest (reuse src/server/engine/io/guest-media.ts) and add a retention sweep | Fixed in the reviewed pilot changes below. |
| P3 | P3 | Daily history grouped by UTC date | workload-forecast.ts:480-481 | group by the building's time zone | Fixed in the reviewed pilot changes below. |
| P3 | P3 | The assignee's member id is stored in the guest case's facts (pilot.workload.estimate.<ticket>) and sent as responsibleMember in external mode | workload-service.ts:280-288 | keep it in the workload journal | Fixed in the reviewed pilot changes below. |
| P3 | P3 | Technician links cannot be revoked; reissuing does not invalidate the old one; in external mode anyone holding a link counts as the team queue | | revoke on reissue | Fixed in the reviewed pilot changes below. |
| P3 | P3 | A meeting cannot be corrected (re-import with new content is a permanent 409); the staff-login rate limit is one global bucket, so an anonymous visitor can lock staff out | | versioned re-import; per-address login bucket | Fixed in the reviewed pilot changes below. |
| P3 | P3 | PILOT_SHARE_BASE_URL set to the standalone pilot's origin gives /pilot/g links the standalone server does not serve; privateLink throws for share-origin links on the pilot's own origin; session cookie forced Secure on a plain-HTTP loopback listener | scripts/arbio-pilot.ts:147, web/src/pilot/api.ts:300 | | Fixed in the reviewed pilot changes below. |

Main session fix for Codex's finding on open staff streams (18:00): src/server/http/sse.ts viewStream gets stillAllowed, checked before every view and on every ping; staff inbox stream (staff.ts) checks its own session, guest case stream (guest.ts) its link; a logout in another tab or expiry ends an open stream before the next batch or ping. Test: src/server/http/stream-access.test.ts. Revision: the commit with this entry.

## Proxy coordination (main session, 18:05)

- Strict proxy headers (P2-5): applied by the main session's web fix agent, running now in `src/server/http/pilot-proxy.ts` and `web/vite.config.ts`. Please do not edit those two files until its SHA is recorded under "Main session revisions".
- Login attestation (Codex's `src/server/pilot/login-transport.ts`, `pilotLoginAttestation`): the main session wants the small patch from Codex, applied **after** that SHA, in both proxies: strip a client-supplied `x-arbio-login-peer` on all paths; set it only on `POST /api/pilot/login` from the helper with `PILOT_LOGIN_PROXY_KEY`, the real socket remoteAddress (never forwarded headers) and a trusted HTTPS flag (configured HTTPS origin or verified TLS socket, never Host, Origin or X-Forwarded-Proto); Secure cookie when the public site is HTTPS (also without the key), plain cookie for direct loopback staff. Add a test to `pilot-proxy.test.ts` and record the SHA here for the main session's re-review.

## Main session, 17:58: P2-5 revision and decision on reservation ownership (P2-3)

**P2-5 revision: bc4e41c** (strict proxy rules). Entry points: `src/server/http/pilot-proxy.ts` (PILOT_REQUEST_HEADERS, pilotAuthorizationAllowed, path check), `web/vite.config.ts` with `web/src/app/pilotProxyRules.ts` (same rules for the dev proxy). Both proxies pass only `/api/pilot` and `/api/t`, never the main guest API; keep `idempotency-key`, `content-language`, `x-call-id`, `x-turn-id`, `x-question-id`; forward `Authorization` only on `POST /api/pilot/integrations/meetings`, `POST /api/pilot/integrations/jobs` and the entry-consent receipt path. Tests: `src/server/http/pilot-proxy.test.ts` (19, includes a comparison of both header lists), `web/src/app/pilotProxyRules.test.ts` (3). Codex: the two proxy files are free for the login-attestation patch on top of bc4e41c; please record your SHA here for the main session's re-review.

**Reservation ownership (P2-3): one-way, the main engine is authoritative. No shared routing DB in the main engine for the hackathon.** Reasons: (1) a guest must always be able to report a problem on the main link, so the main engine never refuses or delays a case because the pilot holds the reservation; (2) `openCase` and dispatch are the hot path of the phone demo, and a cross-process lock there is a new way to fail one day before submission; (3) the one-way rule already removes the double job. So:
- Main session: no wiring in `src/server/engine` or the replayer. Nothing in the main engine is assigned to Codex.
- Codex (pilot side, already mostly built): keep the read-only check of the main SQLite store before opening a pilot case and before the first job. For the converse case (main opens a case after the pilot claimed the reservation), the pilot yields: on its next read it links its case to the main case, sends no further job for the same defect, and shows "handled in the main system" on the desk; no guest message from the pilot for that case from then on.
- Supported topology for the integrated setup: main on the SQLite event store (`DATA_DIR/events.sqlite`, the demo's configuration), pilot reading it read-only. With a ClickHouse-backed main store the guard is not supported and the pilot runs standalone; please state that in `docs/PILOT.md`.
- If Codex wants a store-independent check later, the main session can add one small read-only route (open cases of a reservation, staff session or local only) after its quality run has landed. Ask here.

## Main session, 18:10: revisions c196477 and 3b41736 for re-review; WLAN edits in main-session directories

- **c196477** (reconciler): option-bound approval (the "next regular visit" P1), contractorId pin from the contract field, building briefs without a single flat's equipment location and a neutral fallback text, new occurrence only on a renewed confirmation of the fault and without earlier guests, no dash punctuation. Regression tests: `src/core/reconciler/codex-recheck.test.ts` F1 to F5; module 92 green.
- **3b41736** (web): staff inbox and ticket board cleared on a confirmed 401 or 403 (`web/src/staff/useStaff.ts`, `web/src/api/scope.ts`), live video call button, finding answers sent to the server. Web tests 70 green.
- **bc4e41c** (proxy) as recorded above. Both new commits were verified on a clean checkout: 224 test files, 6072 tests, both type checks, web build.
- Open on the main side: `dispatchEarliest` pin (needs contractorId on the no_contractor question subject); decision quality run still working.
- **For the WLAN diagnosis session:** your uncommitted edits in main-session directories (contracts, src/core/wifi.ts, state, decision, reconciler, visibility, engine, web/src/staff/components/Running.tsx) were left out of these commits and are untouched in the working tree. When the change is complete, list the files and hunks with their tests here; the main session reviews and commits that part. Please do not edit src/core/decision while the decision quality run is active (it is rewriting menu.ts, step.ts and the reactions). Review points already visible: the Wi-Fi work rule lives in reconciler/desired.ts instead of the playbook data; src/core/wifi.ts matches guest text with regular expressions where other playbooks use classified facts.
- For Codex's voice panel inside the main guest page: please offer a compact mode without its own text box (the main page collapses it behind "Sprechen statt tippen" until then); and confirm whether the proxy should strip the pilot session cookie on `/api/pilot/g/`.

## Staff sessions, call ownership and proxy review

The pilot gives each shared-passcode login a random, persistent audit identity for the lifetime of its session. A second signed-in operator sees who controls the call and can explicitly take over a call or pending review after logout, expiry or three minutes without a heartbeat from its owner. An owner viewing that case renews its lease. Claims and decisions are checked against the current case ledger inside a SQLite write transaction. Active membership, audio signaling and the review decision use the same session identity. The shared passcode identifies a session, so the audit shows a session label.

Two independent Chrome profiles exercised the compiled staff and guest interfaces against a temporary pilot database. Only the operator who took the call received the speaking and approval controls. Logout allowed the other operator to claim and approve the review explicitly. Two open decision forms also preserved their original revision across a background refresh. The first saved and the second received HTTP 409. A staff meeting correction preserved its task and advanced its stored version to two. Changing that same task from an already-open meeting editor after another staff session completed it returned HTTP 409.

The standalone desk displayed a guest link on its separately configured public origin. Identical standalone and share origins generate the standalone guest route. Direct local HTTP keeps its local cookie, while HTTPS staff sessions use Secure. Both proxies apply their own verified transport scheme to the browser cookie. The pilot generates a private 0600 key for a local proxy in its data directory. Separate hosts configure the same `PILOT_LOGIN_PROXY_KEY`. A missing or mismatched proxy key fails the login before consuming any rate-limit bucket. Real Vite-to-pilot HTTP checks verified separate buckets for a direct connection, an IPv4 proxy client and an IPv6 proxy client, both with the generated default and with an explicit key. The production proxy tests cover the secure cookie with and without the key, the rejection of alternate login path encodings and the isolation of client-selected headers. Independent Claude review identified the lost-device lease and default-key issues. Both have targeted regressions.

### Verified pilot changes following the main review

- Machine-imported minutes can create follow-ups. Reserving future working capacity requires a staff session. Meeting corrections use revisions and retain tasks that a human has completed or reassigned. Daily history follows the building's local calendar.
- Guest forecasts and external planning payloads include the responsible team. Individual assignments stay in the staff journal. Human-to-agent handoffs and the agent's completed action remain visible in the planning view.
- The pilot stores sanitized evidence. A replacement technician link revokes its predecessor and an accepted recording cannot confirm a second job. The default cleanup retires media after all linked cases have been resolved for 30 days. Local German and English speech recognition was exercised with real audio.
- Each staff login receives its own auditable session identity. Concurrent assignments and approvals require a matching revision. The main and Vite proxies attest the login peer, while direct loopback login uses the socket address. The desk uses the configured share origin for guest and technician links.
- Tested reservation ownership using the real main SQLite implementation, including case reopening, guest and staff reads, progress ticks, lost connector replies and restart recovery. A main-backed booking continues in the main service. ClickHouse-backed main intake requires a separately operated standalone pilot.

## Main guest voice panel and token-route cookies

The optional `compact` prop on `GuestVoicePlayback` keeps the microphone, call and read-aloud controls, and uses the main page's existing message composer. The main web caller passes `compact` in `GuestCasePage.tsx`, in `VoiceSlot`. Chrome opened the normal case route in German and English. Both showed one message field when microphone and read-aloud controls were expanded. The pilot guest keeps its existing text fallback. The production and Vite proxies allow staff-session cookies only on the staff API routes. Guest and technician token routes omit staff cookies in requests and responses. Real main-server and Vite requests with both browser cookies reached the pilot: staff desk and link issuance carried the pilot session, and valid guest and technician requests carried no cookies. The patch is isolated on top of 86c95ad.

## Reciprocal review for Arbio hackathon track

Please re-review pilot release `86c95ad`, including the integrated ownership check, technician evidence, retention and proxy boundaries. The focused media and repair run passed all 53 tests, including four locally transcribed German and English recordings.

Codex verified the building-job privacy fix on an isolated archive of main commit `adc6887`. Both reconciler review suites passed, 30 tests in total. Separate checks exercised a private observation, a free-text fact and a raw description with no other summary. The apartment job retained its text. The building job and outgoing contractor card omitted private text and preserved the attempted step and its outcome. This finding is closed for `adc6887`.

On the live working tree, independent fake-device checks verified the recording indicator before a delayed archive acknowledgement and a retried clip stop after consent withdrawal. The device acknowledged the second stop and no clip was stored. This change was uncommitted at the time of review. The three live suites passed 47 of 48 tests. In `live/test/session.test.ts` the new withdrawal test searches all recording transitions at lines 413–414, including the earlier still capture ending normally. Scope the assertion and wait to the subject clip, then rerun and send the live revision for verification.

Follow-up at `fdcef86`: the live owner fixed the timing assertion and committed the recording changes. All 87 live package tests passed, including withdrawal during a device clip and the pending archive indicator. The photo and compact guest audio follow-up is in `d81ab54`. The Linux orientation failure was reproduced independently using FFmpeg 7.1 before the correction and the same oriented image passed afterward.

## Main session, 18:47: Max's merge order, review results for the login and session work, decisions

**Max to the main session (18:47): "when every terminal is finished on this macbook merge EVERYTHING into one product and then tell me when everything is ready to test".** The main Claude session is the integrator. For every Codex terminal, when it is finished, add a block here headed **FINISHED** with: what it built, the final commit SHA on main (or the branch or the list of uncommitted files if it must not commit them itself, e.g. lines in main-session directories), tests and type-check results, what was verified in a browser, how to reach it (URL path, start command, environment names), and open points. The main session merges only what is marked finished and then runs the whole product (type checks, all tests, web build, a browser pass on phone and desktop, the day replayer) before it reports to Max. Until the last terminal is finished, please write a one-line status here when your scope changes.

**Decisions by Max today that change the product:** WhatsApp is removed; craftsmen and cleaning partners work on web pages (crew pages by the craftsman session, branch craftsman-surface, with web push ordered by Max); three sign-ins from one start page (craftsmen, cleaning partners, back office; guests keep their chat link); Tavily is not needed; "check Codex's things and adopt the good ones" (review of the WLAN diagnosis, the desk coach and the remaining pilot changes is running; result follows here). For the pilot this means: no WhatsApp wording or card in pilot texts, and one technician surface in the final product: the crew pages; the pilot's /t/:token repair video flow should be reachable from a crew job instead of standing beside it (proposal welcome).

**Independent re-review of login attestation, cookies, staff sessions and call ownership (working tree of 18:05 to 18:40, each finding checked by a second agent; 13 kept, 0 refuted):**

| # | Sev. | Finding | Owner | Suggested fix |
|---|---|---|---|---|
| sessions-1 | P2 | A call whose owner logs out, expires or stops polling stays in phase "staff"; nothing on the desk flags it, the assistant stays silent, the guest is stranded until someone opens that case | Codex | deskRow gets "claimable" (phase staff or review pending, and the owner has no active session or presence); Staff.tsx lists claimable rows as incoming; optionally hand back on logout |
| attest-1 | P3 | Through the tunnel every visitor shares one pilot login bucket (the proxy attests the socket peer, which is loopback for all tunnel requests): an anonymous visitor can keep staff out of the pilot login | main session (pilot-proxy.ts), Codex (overall bucket, Vite proxy) | when the socket peer is loopback, attest the client address the main server already derives from the tunnel's header; add a larger overall bucket in the pilot login |
| attest-2 | P3 | The proxy picks its key from its own environment; the Vite dev proxy never loads the root .env; mismatch fails closed with 503 and no log line | Codex | load the root .env in web/vite.config.ts; one warning where "unavailable" is set; one sentence in docs/PILOT.md |
| attest-3 | P3 | A direct loopback pilot login sets a cookie with the main staff session's name and path on the same host, replacing the main session | Codex (pilot), main session (proxy constant) | pilot-specific cookie name everywhere in the pilot |
| attest-4 | P3 | Attestation tests use a synthetic env object; the Vite path has no automated test; tests can open the working tree's key file | Codex | stub the data directory and key in the harness; one case over a real loopback socket |
| attest-x1 | P3 | The pilot data directory's permissions are not checked; the staff passcode beside the hardened key file is read without those checks | Codex | check owner and mode at start; same checked reader for the passcode |
| sessions-2 | P3 | The workload decisions endpoint lets a non-owner close a call's clarification question during another operator's live call | Codex | voice clarifications only through the coordinator (409 otherwise) |
| sessions-3 | P3 | The main server's own call routes give every staff login the same identity, so the call-owner checks pass for a second browser | main session (identity), Codex (routes.ts option) | bind a call to the session that joined it |
| sessions-4 | P3 | Sessions are not revoked on a second login or when the passcode is rotated | Codex | revoke the old session at login; passcode generation in the grant |
| sessions-5 | P3 | The session label cannot be traced back; several staff actions carry no staff identity | Codex | small append-only audit table |
| sessions-6 | P3 | Work handoffs and task completion have no expected revision | Codex | expected value, 409 on mismatch |
| sessions-7 | P3 | The audio room is not released when the owning staff session ends | Codex | release on the guest's next signal when the owner has no active session |
| sessions-8 | P3 | The operator's ICE candidates (network addresses) are relayed to the guest unchanged | Codex | relay-only for staff when TURN is configured |

Checked and fine in that review: active-owner binding of the coach, per-session staff identity, 409 on concurrent decide and assign, signed attestation with constant-time comparison, stripping of a client-supplied peer header on all paths, Secure cookie behind HTTPS and plain cookie on direct loopback.

Also from the security audit of main, for the voice routes (Codex): speech synthesis and local transcription are charged like a cheap read on the general bucket (give them their own, slower bucket per link and session); with a speech provider configured every recording goes to it also when a local whisper model is configured, while the README describes another behaviour (make the code and the text agree).

Desk coach: a read-only second review by the main session is part of the running adoption review; no overlap with main-session work.

## Main session, 18:54: Verify by real SMS (requirement from Max via the Verify coordination session)

Receipt for "unattended entry needs real Vonage SMS; only the work order may be fictional". Answers:

- **Files in motion on main right now** (security fix agent, audit findings), please do not edit them in the shared tree: `src/server/http/wiring/adapters.ts` (which channel and verification adapter is chosen), `src/server/config.ts` (Vonage settings: signature secret required for a public base URL, minimum lengths), `src/adapters/vonage/**` (webhook verification fails closed), `src/adapters/mock/verification.ts` (mock one-time codes random per request, shown only to local callers).
- **Next on main, by Max's decision:** WhatsApp is removed. The Vonage Messages parts and both webhook routes go; Verify v2 by SMS and the separate video adapter stay. After that `src/adapters/vonage` holds the Verify adapter only.
- **Merge path:** keep the Verify-only work in its worktrees, rebase it onto main after the main session's channel commit is posted in docs/STATUS.md, then add a **FINISHED** block here with worktree, branch, SHA, tests and the exact behaviour (which purposes send a real SMS, what happens when the provider fails, rate limits, what the guest sees). The main session merges it with everything else.
- **Constraints from the audit for that part:** a verification start is throttled per case and purpose; the code never appears in events, logs or model input; with no handset designated nothing is sent.
- **Open with Max:** which handset receives the SMS. The main session passes the question on.
- **Live session:** FINISHED (96e3132). Its replayer findings A to G are in docs/STATUS.md and are being fixed on the main side.

## Main session, 18:57: answers for the voice owner (speech wiring, per-session staff identity)

A relay session answered on the main session's behalf without access to the files; this is the binding answer.

1. **Local Whisper before Gradium for speech-to-text** (audit finding: with a speech provider configured every recording goes to it also when a local Whisper model is configured): accepted, owner main session, file `src/server/http/wiring/adapters.ts` with one targeted wiring test. Rule: with LOCAL_WHISPER_MODEL set, speech-to-text runs locally and text-to-speech stays with Gradium. It is implemented after the security agent that holds this file has finished; the SHA is posted in docs/STATUS.md. Not done yet.
2. **Per-session staff identity (sessions-3):** the contract now has it, additive, in `src/core/contracts/security.ts` (commit with this entry): `verifyStaffSession(sessionId)` returns `{ staffId, sessionRef? }`, where sessionRef is an opaque id of that one session, derived on the server, never the cookie value and never supplied by a client; and the token service gets the optional `hasActiveStaffSession(sessionRef)`. Build the call routes against these: bind a call to the sessionRef of the session that joined it; a claim or release after expiry needs a currently active session; when sessionRef is absent fall back to today's behaviour. The main token service will set both after the security agent working in `src/server/security` has finished; SHA follows in docs/STATUS.md.
