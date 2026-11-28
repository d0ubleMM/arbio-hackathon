# Build status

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
| State (fold) | `src/core/state/` | half | 1418 green | adapt to the new events; review |
| Playbook engine | `src/core/playbook/` | done | 618 green | adapt to categories and teams; review |
| Policy | `src/core/policy/` | done | 351 green | new rule fields (approval teams, fix first, owner consent, response targets, back-office hours); review |
| Store | `src/server/store/` | done | 214 green | media `clear` and reference ids, `close`, `clearAll`; review |
| Security | `src/server/security/` | half | none yet | tests; secrets per reservation and validity; review |
| Directory | `src/server/directory/` | half | 73 green | live directory on Arbio's data with overlay; review |
| Arbio pack loader | `data/arbio/` | half | 32 of 33 | full snapshot mapping (parties, history, jobs, locks, secrets); review |
| Seed playbooks and policy | `data/seed/` | half | 59 green | rewrite around Arbio's process and 14 situations (3 drafts exist: heating, hot water, tap) |
| Mocks | `src/adapters/mock/` | half | none yet | `index.ts`, outside-message interpretation, tests |
| Gemini | `src/adapters/gemini/` | half | 186 of 189 | 3 failing tests, outside messages, no data retention, Decisions API; review |
| Gradium | `src/adapters/gradium/` | half | 9 green | port exports next to the guest-voice files; review |
| Vonage (WhatsApp, codes) | `src/adapters/vonage/` | half | 159 green | finish; review |
| ClickHouse | `src/adapters/clickhouse/` | half | 143 green | adapt; review |
| Tavily, local model | `src/adapters/tavily/`, `src/adapters/local-model/` | done | 194, 165 green | — |
| Authenticity (C2PA) | `src/adapters/authenticity/` | half | none yet | tests |
| Vonage Video room | `src/adapters/vonage-video/` | open | — | handed to the live-inspection session |
| Situation fixtures | `tests/situations/` | half | 7 green | 13 of 14 situations missing (S12 exists) |
| Learning loop (gaps, cases, runner) | `src/evals/`, `data/evals/`, `scripts/evals/` | open | — | build |
| Decision (agent turn) | `src/core/decision/` | open | — | next wave |
| Reactions | `src/core/decision/reactions/` | open | — | next wave |
| Reconciler (tickets) | `src/core/reconciler/` | open | — | next wave |
| Knowledge | `src/core/knowledge/` | open | — | next wave |
| Signals | `src/core/signals/` | open | — | next wave |
| Proactive issues | `src/core/proactive/` | open | — | next wave |
| Audience views | `src/core/visibility/` | open | — | next wave |
| Engine I/O and loop | `src/server/engine/` | open | — | next wave |
| HTTP, config, composition root | `src/server/http/`, `src/server/config.ts`, `src/server/index.ts` | open | — | next wave |
| Replayer endpoints and snapshot import | `src/server/sim/` | open | — | next wave |
| Web client skeleton | `web/` (except `web/src/voice/`) | open | — | next wave |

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
