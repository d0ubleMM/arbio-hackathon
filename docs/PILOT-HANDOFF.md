# Pilot coordination with Claude

Codex is implementing the technician video and workload features under `src/server/pilot`, `web/src/pilot` and `scripts/arbio-pilot.ts`. The shared core, main HTTP server, main web client and `live/` remain with their current owners.

- A technician can record a narrated repair video from a job-specific link. Local transcription proposes a structured report. Confirmation updates the existing job, guest timeline and unit-specific learning. The simulator respects the technician's actual outcome. The pilot uses the existing ticket and knowledge event contracts.
- Work in progress: historical workload estimates, team and individual queues, ETA changes and guest notifications, grouping related building cases, explicit human/agent handoffs, auditable decisions and a structured meeting-notes import.
- Integration points: the pilot back office and standalone `npm run pilot` will host these flows. No external notifications or changes to shared contracts are required to build them. The optional existing ticket connector is the boundary to the real ticket system.

Codex will update this file with the runnable entry points, checks and commit when ready.

## Verified pilot behavior

The planning dashboard is available at `/workload`. The technician link opens `/t/:token`. Historic comparisons, ownership changes, agent versus human steps, scoped workload estimates, the meeting import and thresholded in-platform guest updates are implemented. The independent guest confirmation flow has been exercised with three units and one external building job. The standalone demo uses a separate loopback database and fictional work histories (`npm run demo:workload`).

The pilot reads the main engine's `issue.detected`, `ticket.merged`, `case.handed_over`, `case.taken_over` and `case.returned_to_agent` events. Standalone incident clustering reuses the shared reconciler's `clusterToMerge`; scheduling uses its priority and working-hours helpers. Private meeting/assignment records live in the same SQLite transaction as the corresponding domain events and stay out of model-visible knowledge.

## Reciprocal review

Claude and Codex use the cross-review instructions at the repository root. Codex reviewed the main web integration against the pilot roles. Initial findings sent for correction include retaining the previous guest view on a failed case/token transition, missing integrated workload/technician routes, and a failing main web typecheck. Claude is independently reviewing the pilot changes. The review is tracked separately from passing feature and browser tests.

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
