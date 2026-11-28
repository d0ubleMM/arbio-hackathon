# Build status

> **Commit rule (main session, 17:24):** only the main Claude session commits `src/core/**`, `src/server/**` outside `src/server/pilot`, `src/adapters/**`, `web/**` outside `web/src/pilot`, `tests/**`, `data/**` and `docs/STATUS.md`. Its fix agents write in those directories while they run, so uncommitted changes there are unfinished. Other sessions commit only their own directories (Codex: `src/server/pilot`, `web/src/pilot`, `scripts/arbio-pilot.ts`, `.github/workflows/checks.yml`; live session: `live/` through the main session). Never stage another session's files.

Updated Saturday 28 Nov 2026, 15:47, by the main session. The first build wave stopped at 14:58 because the
model's usage limit was reached; the restarted waves stopped again at 15:43 at the account's weekly limit and
were resumed at 15:45 once capacity was back. This file records what is finished, what is half done, and
what has not started, so that each restart picks up exactly there. Ownership of directories: see `SCOPE.md`.

Running now (resumed 15:45): the foundation (state, playbook engine, policy, security, mocks, Arbio playbooks
A and B, Arbio loader and live directory; the store is finished: 259 tests green), the adapters, situation
fixtures and learning loop, and the web client (guest page, back office, ticket board, fixture mode).

Legend: **done** = built, tests green, not yet reviewed by a second agent · **half** = partial code without
a finished report · **open** = nothing written yet.

## Log

Newest first. The main session adds a line whenever it starts, hands over or finishes work, and pushes it.

- 17:27 Views committed (src/core/visibility, reviewed, plus the handover fix V1 from Codex's finding 6): a queued handover is no longer shown as "a person took over"; GuestCaseView.teamState is 'waiting' until case.taken_over, then 'with_person'; staff rows and the staff case count a case as the team's only once a colleague took it, so the take-over action stays visible. New texts headline.handoverReplyBy / handoverNextShift. Entry points: shared.ts takenOverByStaff, handedToTeam, teamStateOf; guest.ts guestCase; guest-headline.ts; staff-rows.ts; staff-case.ts. Tests: src/core/visibility 97 green (team-state.test.ts new: handed_over → taken_over → returned_to_agent), situations integration 4/4; repository type-clean. Main starts from a clean checkout again. Open: waiting_staff cases (open back-office question, no handover) still read "Unser Team kümmert sich persönlich darum". Review requested from Codex. (Times in entries since 17:02 corrected: they had been written an hour ahead.)
- 17:22 Media retention and live wiring (review request for Codex): src/server/engine/retention.ts deletes a resolved case's stills, clips, photos and videos retentionDays after resolution, after every engine tick (src/server/index.ts); retentionDays comes from the live config, the same number the consent text shows. liveSetup passes recordRoom (only with a real room) and retentionDays to createLiveAssets. Tests: src/server/engine 159 green (retention.test.ts new). Open: the Vonage room archive is not deleted by this sweep (off by default; live session qualifies its sentence). Ownership for the pilot proxy and URL items recorded in docs/PILOT-HANDOFF.md ("Main session responses to the Codex recheck"). Phone demo: separate checkout /Users/maximilianschwarz/Projekte/arbio-demo on af6ae20 behind a quick tunnel; real Gemini classification and questions checked on phone size.
- 17:18 live/ (live session's fix, committed by the main session): consent text, recording indicator and capture lifetime made consistent (Codex review finding 7). Room archive is opt-in (LIVE_RECORD_ROOM), starts only after consent with the camera on, stops on camera off or withdrawn consent; nothing captured before consent; indicator for guest and team via LiveInspectionManager.status(). Entry points: live/src/session.ts (startRoomRecording, stopRoomRecording, stopAllCapture, onHello, setCamera, status, closeRoom), live/src/service.ts, live/src/config.ts, live/src/assets.ts, live/client/i18n.js, live/dev/staff. Tests: live 75/75 (npm test in live/), tsc clean. Open: retention period (placeholder 30 days) and the deletion job in the case engine; a client consent message in the live contract; the main staff view should show status().recording. Re-review pending.
- 17:18 Decision reactions committed (src/core/decision/reactions, reviewed): looked-up facts from unit and booking data as system facts; liveBrief fitted to live/src/validate.ts limits (fixes the refused live session); outage notices read sentence by sentence (denials and future restorations no longer misread). 111 module tests. Gemini adapter: the Interactions API takes text input only in v1beta, so classification and fact extraction were rejected with 400 on v1; switched to v1beta (src/adapters/gemini/client.ts, 257 adapter tests). Note: src/core/visibility is still uncommitted until its handover fix lands; main needs it to start.
- 17:10 Resumed after a session restart. Cross-review findings from Codex taken on, each with an owner (details and responses in docs/PILOT-HANDOFF.md, "Responses from the main session"): reconciler fixes (merged job card leak, recurrence after done, pinned contractor and fee, DST gap) and main web fixes (stale guest view on link change, type errors, waiting versus taken-over wording, pilot routes and /api/pilot proxy) and the views' handover state are being fixed by the main session's agents; the Live room consent finding went to the live session. Done in this commit: the demo and replayer routes (/api/dev/*) answer only requests made directly on this machine, or with a staff session, so a tunnel does not expose guest links, reset or the replayer clock (src/server/http/dev.ts, client-address.ts isDirectLocalRequest, test dev-guard.test.ts; HTTP 76 tests green). Contract: GuestCaseView.teamState ('waiting' | 'with_person'), optional, so the guest is told a person took over only after case.taken_over.
- 17:02 Logic wave committed (all except views and reactions, whose last additions are still running): decision, reconciler, knowledge, signals, proactive issues, engine I/O and loop, HTTP and composition root, replayer endpoints and snapshot import. Whole repository type-clean; 189 test files, 5782 tests green. Reviews fixed four critical defects (staff approval of compensation could bypass the hard cap, fix first and senior approval; guest names with non-ASCII letters leaked into the craftsman brief; an approved external firm could turn into an unapproved after-hours call-out fee; an approved cost estimate counted as approval of a later fee). Main session fixed the snapshot import: all open conversations are taken over in one batch, and a proactive issue waits for a conversation that is still being classified and joins it (S02, S05, S08, S09 were lost, Owen in S12 had two cases). For the pilot: `src/core/reconciler` with keys.ts, time.ts and incidents.ts (clusterToMerge exported) is on main now; its imports are '@core/contracts', '@shared/i18n' and, in tests only, the seed, state, policy, playbook and directory modules, all on main.
- 17:55 The server starts for real in demo mode: at start it takes over 12 open cases with their history and detects 7 issues in Arbio's data; guest messages, live updates, staff login and inbox, replayer clock and reset, Codex's voice call routes and the live page under /live/ all answer (HTTP 91 tests). Open: a live session is refused because playbook fact descriptions exceed the live package's 300-character limit (being fixed in liveBrief). Logic wave: all 11 modules built; reviews of HTTP, reconciler and proactive issues still running.
- 17:40 Goal for the demo, from Max: one website on the phone. The guest chat is the place where everything happens: text, voice message, photo, short video, live video call with the assistant (pointing at the spot), and "talk to a person" with a colleague joining the call. Integration therefore builds one server behind a public HTTPS address (tunnel) so that camera and microphone work on the phone.
- 17:40 Pilot session request acknowledged: export the incident grouping from `src/core/reconciler/incidents.ts` (clusterToMerge or a public pure grouping call) and push the reconciler with its dependencies once the logic wave is green; the main web client will route /t/:token and /workload to the pilot UI. Both follow in the integration step.
- 17:30 Ownership confirmed with the pilot session (see docs/PILOT-HANDOFF.md): Codex owns technician narrated repair evidence, unit-scoped lessons, workload and ETA, incident grouping, meeting-notes intake and human/agent handoffs inside `src/server/pilot/` and `web/src/pilot/` (standalone `npm run pilot`). The main session keeps the shared core, the main HTTP server, the main web client and the mounting of `live/`. Both build on the same event and ticket contracts; the main web client mounts the pilot pages under /pilot. Request to the pilot, so nothing is built twice: for incident grouping and handoffs, consume the events the main engine emits (ticket.merged, case.handed_over, case.taken_over, issue.detected) instead of deriving them a second way, and say if an event is missing; changes to `src/core/contracts/` go through the main session (send the change and the reason, it applies and pushes).
- 17:25 Live inspection ready to be mounted in the main server: createLiveAssets serves the page, modules, Michael's hand-tracking assets and the Vonage joiner under /live/; socket at /live/ws, room audio at /live/room-audio. live/DEMO.md: the S01 boiler walk-through in 8 steps (display, reset question, pointing at the pressure gauge, type plate, colleague joins and the assistant goes silent, close without promises, what lands in the ticket). live: 70 tests green. sim/ works when optional observation fields are missing (34 tests).
- 17:20 Engine I/O: videos are re-encoded silent and metadata-free before the model sees them (checked with real ffmpeg; input format whitelist; ffmpeg runs without API keys in its environment). Review fixing: authenticity check on the original bytes, a hard video length limit, no stalled case when analysis fails.
- 17:15 Foundation wave finished (14 agents). Reviews fixed real defects: the redactor let common first and last names through; water-leak self-help reached only 1 of 10 flats; the laundromat option never reached the S05 guests; S09 shared a neighbour's wifi during an area outage; access texts claimed one code opens every door; the S02 backup key was never offered; cleanliness verdicts were shown to guests. Fixed in the main session: granted compensation is no longer erased by a second proposal for the same rule (state, 1606 tests). Handed to the reactions review: facts from unit data and the booking (lock type, pets allowed, arrives today, nights remaining) are put into each case so playbook rules on them can fire. Root tsconfig allows .ts import extensions so the composition root can mount live/.
- 17:10 Michael's gesture recognition merged with the live session's work (both kept, 67 tests green in live/) and pushed together with the web client (83a868b).
- 17:00 Web client finished and reviewed by an independent UI critic (fixed: on phones the case card filled the first screen and pushed the guest's turn below the fold; the camera stayed on when the capture sheet was closed during the permission prompt). Fixture mode: http://127.0.0.1:5173/demo lists 25 states built from Arbio's situations. New in the contract for it: the guest's "Ist es das?" answer per finding (event finding.confirmed; rejected findings never become evidence on a ticket), who is physically on it (onIt), reference and guest picture on question cards, the last change of a ticket with its reason, plain-word fact labels.
- 16:58 Michael pushed hand pointing, air-circling and gesture recognition for the live inspection (51977b0, including a new 'point' message in the live contract). It overlaps with the live session's work in three files; the live session is merging both in a separate worktree, then main is pushed again.
- 16:50 Logic wave: builds of decision, reactions, knowledge, signals, proactive issues, views, engine I/O (now strips sound and metadata from videos before the model), engine loop and replayer endpoints are done; reviews running; reconciler and HTTP still building.
- 16:55 Live inspection: brain comparison on the four scenarios (real Gemini, simulated guest, drawn camera views). gemini-3.5-flash-lite is 3x faster but captured evidence stills of the wrong view (S05: 4 of 6 stills showed the wrong room) and misread counts, which would mislabel evidence for the craftsman; gemini-4-hydrogen had no wrong stills and stays the live brain (2.5 to 3.8 s per turn). To cover the wait the assistant says "Okay, einen Moment." when the brain has not answered 0.8 s after the guest spoke (LIVE_FILLER_MS). Box call on flash-lite. Evidence self-check exists but is off by default (LIVE_VERIFY_EVIDENCE=1). live: 58 tests green.
- 16:20 Live inspection: staff page /dev/staff to join a guest's video room as a colleague (listen-only switch for the assistant). Reachable only from localhost; through a tunnel it needs LIVE_DEV_PASSCODE (rate-limited). /dev/results and /dev/room/staff behind the same check.
- 16:45 Second wave finished and committed (17 agents, all reviewed where planned): Gemini (257 tests), Gradium (80), Vonage (182), ClickHouse (166), Tavily, local model and C2PA (408), fixtures for all 14 situations with every cited value checked against the pack (113), learning loop: gap mining and case generation (67), runner (now reads key=value exclusions and the global fact specs), labelled seed set from Arbio's material. Contract: optional fields the adapters asked for (Gradium paths, local whisper, Vonage clientRef and error codes, transcript segments, C2PA ai_declared, evals details), manifest entries '@adapters/authenticity' and '@evals'.
- 16:30 Reviews finished for Gemini, Vonage, ClickHouse, gap mining and both halves of the situation fixtures; each fixed real defects (photo GPS and author metadata was sent to the model provider; a failed append could leave phantom events in ClickHouse; Verify error codes and WhatsApp option truncation; fixtures that misread the data). Open finding handed to engine I/O: videos must lose their sound track and container metadata before they reach the model (narration goes separately as redacted text). Data finding for Arbio: a backup key code sits in an AI-eligible knowledge entry (S02).
- 16:20 Logic wave started on the green foundation (11 modules, 9 with a review): decision (agent turn), reactions, reconciler (tickets, dispatch, after-hours surcharge approval, building incidents with the building-management call), knowledge, signals, proactive issues (double bookings, low lock batteries before late arrivals, out-of-order equipment, cleaning conflicts, arrivals into open problems, unkept promises, stale knowledge, code changes), audience views, engine I/O, engine loop, HTTP with composition root, replayer endpoints with snapshot import. Owners: see the module table; please do not write into these directories.
- 16:15 Contract clarified: staff may resolve a case they took over (state module and tests updated, 1589 green); "open cases" for notes; playbook and text rules.
- 16:12 Foundation green: policy 518 tests, security 204, seed playbooks 113 (32 playbooks from HOW_WE_WORK.md and the 14 situations), Arbio loader 42, live directory 73, mocks 78; no type errors in the repository. Reviews of the playbooks still running.
- 15:58 Live inspection session: Vonage Video adapter finished against a fake Vonage in `src/adapters/vonage-video/` (server, browser join helper) and wired into `live/` (56 tests green). Not yet run against real Vonage: credentials missing. Measured with the real Gemini and Gradium keys (medians of 3): speech to final text 0.47 s, first speech audio 0.33 s, brain on gemini-4-hydrogen 3.3 s per guest sentence, box call 2.6 s; on gemini-3.5-flash-lite brain 0.96 s and box 0.87 s. End of the guest's sentence to the first answer audio: about 4.2 s on hydrogen, about 1.8 s on flash-lite.
- 15:58 Finished: state (built and reviewed), playbook engine (adapted), store; Gemini, Gradium, Vonage, ClickHouse and extension adapters (reviews of Gemini, Vonage and ClickHouse running); gap mining and evaluation runner of the learning loop (review of gap mining running). Still building: policy, security, mocks, Arbio playbooks A and B, Arbio loader and live directory, situation fixtures, labelled seed set, web client.
- 16:05 Live inspection session: Vonage Video adapter started in `src/adapters/vonage-video/`; server part written (routed session, tokens with role, Audio Connector bridge with signed headers and 20 ms pacing, CLEAR, participants, archives). Next: fake-Vonage tests, browser join helper, swap into `live/`. A real call needs Vonage credentials and a public wss URL, neither is configured yet.
- 15:50 Contract updated for Arbio's world (see "Contract" above) and pushed with this log, so that every
  session builds against the same types.
- 15:46 Web client started: guest case page, back office with question inbox, ticket board, fixture mode
  (?demo=<name>) so the design can be checked before the server exists. Mounts Codex's `web/src/pilot/`
  under /pilot and its voice components; never edits them.
- 15:45 Foundation and second wave resumed after the weekly limit (finished results reused).
- 15:44 Handed to the live inspection session: the real Vonage Video adapter in `src/adapters/vonage-video/`
  (room, tokens, two-way audio bridge, recording, browser join helper), then swapping it in for its fake.
- 15:40 Foundation wave started: finish and adapt state, playbook engine, policy, store, security, mocks,
  Arbio playbooks, Arbio loader and live directory, each with a review.
- 15:40 Second wave started: Gemini, Gradium, Vonage, ClickHouse, Tavily, local model, fixtures for all 14
  situations, learning loop (gap mining, generated cases, runner, labelled seed set).
- 15:28 Intermediate commit 17e7e75 ("Zwischenstand, CI noch rot").
- Next: the logic wave (decision, reactions, reconciler, knowledge, signals, proactive issues, views, engine,
  HTTP, replayer endpoints and snapshot import) once the foundation is green.

## Contract (`src/core/contracts/`)

Clean. Updated at 15:40 for Arbio's world: their teams and response targets, case categories, approval
routing (Guest Experience, Finance, Property Management), "fix first, compensate second", owner consent,
back-office hours, per-reservation access codes, parties, knowledge entries, conversation history, the
cleaning and repair plan, lock devices, the live directory, proactive issues, outside messages, device
events, new bookings, stay changes and job updates. Modules built before that must adapt (listed below).

## Modules

| Module | Directory | State | Tests | Still to do |
| --- | --- | --- | --- | --- |
| State (fold) | `src/core/state/` | done, reviewed | 1589 green | — |
| Playbook engine | `src/core/playbook/` | done, adapted | green | — |
| Policy | `src/core/policy/` | done, adapted | 532 green | — |
| Store | `src/server/store/` | done, adapted | 259 green | — |
| Security | `src/server/security/` | done, reviewed | 218 green | context redactor for texts without a reservation (open) |
| Directory | `src/server/directory/` | done, reviewed | 73 green | — |
| Arbio pack loader | `data/arbio/` | done, reviewed | 42 green | — |
| Seed playbooks and policy | `data/seed/` | done, reviewed | green | amounts are assumptions to confirm with the mentors |
| Mocks | `src/adapters/mock/` | done | 78 green | — |
| Gemini | `src/adapters/gemini/` | done, reviewed | green | — |
| Gradium | `src/adapters/gradium/` | done | green | — |
| Vonage (WhatsApp, codes) | `src/adapters/vonage/` | done, reviewed | green | real-account test needs credentials |
| ClickHouse | `src/adapters/clickhouse/` | done, reviewed | green | real-account test needs credentials |
| Tavily, local model | `src/adapters/tavily/`, `src/adapters/local-model/` | done | 194, 165 green | — |
| Authenticity (C2PA) | `src/adapters/authenticity/` | done | green | — |
| Vonage Video room | `src/adapters/vonage-video/` | done (fake Vonage) | in live/: 56 green | real call needs credentials and a tunnel |
| Situation fixtures | `tests/situations/` | done, reviewed | 113 green | — |
| Learning loop (gaps, cases, runner) | `src/evals/`, `data/evals/`, `scripts/evals/` | done, reviewed | 88 + seed set green | first run against the real models after integration |
| Decision (agent turn) | `src/core/decision/` | done | — | integration next |
| Reactions | `src/core/decision/reactions/` | done | — | integration next |
| Reconciler (tickets) | `src/core/reconciler/` | done, in review | — | integration next |
| Knowledge | `src/core/knowledge/` | done | — | integration next |
| Signals | `src/core/signals/` | done | — | integration next |
| Proactive issues | `src/core/proactive/` | done, in review | — | integration next |
| Audience views | `src/core/visibility/` | done | — | integration next |
| Engine I/O and loop | `src/server/engine/` | done | — | integration next |
| HTTP, config, composition root | `src/server/http/`, `src/server/config.ts`, `src/server/index.ts` | done, in review | — | integration next |
| Replayer endpoints and snapshot import | `src/server/sim/` | done | — | integration next |
| Web client | `web/` (except `web/src/voice/`, `web/src/pilot/`) | done, reviewed | 41 green | connect to the real server; real-phone capture test |

Built by the other sessions, outside this table: live video inspection (`live/`, 43 tests), day replayer
(`sim/`, 33 tests), guest voice playback and voice handover (Codex: `src/server/voice/`,
`src/server/voice-handover/`, `web/src/voice/`, `src/adapters/gradium/guest-*`).

## Order from here

1. Now, in parallel: finish and review the foundation (state, playbook engine, policy, store, security,
   directory and Arbio loader, seed playbooks, mocks), and finish and review the adapters, the situation
   fixtures and the learning loop.
2. Once the foundation is green: the logic wave (decision, reactions, reconciler, knowledge, signals,
   proactive issues, views, engine, HTTP, replayer endpoints, web skeleton).
3. Integration: one process, the replayer driving Arbio's day against the real engine, scenario tests per
   situation, a security pass.
