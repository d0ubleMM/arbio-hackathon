# Arbio Buildweek · Repository handoff

## Scope

| Owner | Work |
| --- | --- |
| Main session | TypeScript contracts, case engine, data, adapters, server, web app and scenario tests. Coordinate changes to shared contracts here. |
| Repository infrastructure (this handoff) | Private GitHub repository, collaborator access, GitHub Actions and checks that keep local configuration and runtime data out of Git. Files owned here are `.github/workflows/checks.yml`, `tests/infrastructure/repository.test.ts` and this handoff. |
| Desk ticket artwork | The compact next-action summary and ticket illustrations in the staff Desk. The feature owns `src/server/ticket-artwork/`, `src/shared/ticket-artwork.ts`, the browser regression and the ticket artwork components. Coordinate the additive staff ticket projection with the main session. |
| Live inspection session | The separate `live/` project. |
| Gradium guest voice | Guest playback in `src/adapters/gradium/guest-*` and `local-stt.ts`, authenticated Hono routes in `src/server/voice/`, and `GuestVoicePlayback` in `web/src/voice/`. The main session owns the shared provider entry point and additional streaming adapters. Mount the guest routes with the same reservation redactor used by the case engine. |
| Voice call handover | `src/server/voice-handover/`, `web/src/voice/`, `scripts/voice-handover-demo.ts`. Human-led guest call, authenticated speaker turns, private live coaching, reviewed post-call work and targeted staff questions; routes mounted by the existing guest voice router. |
| Integrated operating prototype | `src/server/pilot/`, `web/src/pilot/` and `scripts/arbio-pilot.ts` connect the existing contracts, state, voice, directory, evidence and external job adapter for a real, persisted case. The shared core and live-inspection subproject keep their owners. |
| Visit coordination and unattended entry | The pilot matches contractor visit options to guest call turns, confirms an existing job and uses the shared Vonage Verify adapter for that visit's entry permission. The main session owns general contractor-offer interpretation, dispatch and surcharge approval. |
| Staff voice navigator | Authenticated API, staff layout and engine integration in `src/server/staff-voice-nav/`, `web/src/staff-voice-nav/` and `tests/staff-voice-nav/`. Shared contracts cover quote requests and staff handoff guidance. See the [staff voice setup](src/server/staff-voice-nav/README.md). |
| Guest acoustic service recovery | Codex owns the on-host speech and acoustic models, authenticated guest intake, voucher policy and checkout follow-up across the case engine, WhatsApp, Live and Pilot. |

## From a fresh checkout

Requires Git and Node.js 24 or newer. From the repository root:

```sh
git clone https://github.com/d0ubleMM/arbio-hackathon.git
cd arbio-hackathon
npm ci
npm run typecheck
npm test
```

These checks run without partner credentials. The root package uses a committed npm lockfile and disables dependency install scripts. CI runs the TypeScript checks and Vitest on pushes and pull requests, and builds the web app once its entry point and Vite configuration are checked in.

Use `.env.example` as the configuration reference. Keep local credentials in `.env` and generated case data in `var/`. A checkout contains the files committed to its branch. Consult the current source tree before starting a module from the architecture brief.

## Run the integrated prototype

Run `npm run pilot` from the repository root. The operator can start a new case, share the guest link, take a live call, review the follow-up and track replies from the external ticket adapter. By default the simulator acknowledges the job and returns a 20-minute ETA. [Setup and integration](docs/PILOT.md)

## Run the voice handover demo

From the repository root, run `npm run demo:voice`. Open the guest and team links printed by that process in two tabs. The starter case is fictional. A guest can report a new detail by microphone or text. The staff member can join the same audio call and sees private coaching with unit and reservation sources.

For a short demonstration, say “Ich bin stinksauer. Ich möchte mit einem Menschen sprechen.” Take the call on the team side and say “Ich schicke einen Techniker.” End the call to review the proposed maintenance job. Approving it creates a job in the simulated ticket system. Declining discards the proposed work. Private questions stay in the team view. Live speech input uses local whisper.cpp and `LOCAL_WHISPER_MODEL`; Gradium playback uses the server's `GRADIUM_API_KEY`.

For the main web app, render `VoiceHandover` from `web/src/voice/VoiceHandover.tsx` in the staff case detail with `caseId` and `language`. The guest version is included in `GuestVoicePlayback`. The guest voice route factory mounts both role-specific call APIs. Set the staff cookie name on `createVoiceCallRoutes` if the host app uses a different name from `arbio_staff`.

## Main session: modules being built right now (added by the main session, 28 Nov 14:45)

Parallel build agents of the main session are writing these directories. Please do not create or edit files in them; ask the main session through Max if you need a change.

| Directory | Module |
| --- | --- |
| `src/core/state/`, `src/core/playbook/`, `src/core/policy/` | fold, playbook engine, policy |
| `src/core/decision/`, `src/core/reconciler/`, `src/core/knowledge/`, `src/core/signals/`, `src/core/proactive/`, `src/core/visibility/` | agent turn, tickets, knowledge, signals, proactive issues, audience views |
| `src/adapters/gemini/`, `src/adapters/vonage/`, `src/adapters/clickhouse/`, `src/adapters/tavily/`, `src/adapters/local-model/`, `src/adapters/authenticity/`, `src/adapters/mock/` | partner adapters and mocks |
| `src/adapters/vonage-video/` | Vonage Video room for live sessions; built by the live inspection session |
| `src/adapters/gradium/index.ts` and the main session's own files in that directory | Gradium port implementations (speech to text, text to speech). The files `guest-audio.ts`, `guest-speech.ts`, `guest-speech.test.ts` and `local-stt.ts` there belong to "Gradium guest voice". |
| `src/server/store/`, `src/server/security/`, `src/server/directory/`, `src/server/engine/`, `src/server/http/`, `src/server/sim/`, `src/server/config.ts`, `src/server/index.ts` | storage, security, live directory, engine, HTTP, replayer endpoints and snapshot import, composition root |
| `data/seed/`, `data/arbio/`, `tests/situations/` | seed data, loader for Arbio's pack, situation fixtures |
| `src/evals/`, `data/evals/`, `scripts/evals/` | gap mining, generated test cases, evaluation runner |
| `web/` except `web/src/voice/` | web client skeleton |
| `sim/` | day replayer (built by the live inspection session) |

Shared contract: `src/core/contracts/` changes only through the main session. `data/arbio-pack/` is an unchanged copy of Arbio's official data pack (github.com/arbiogroup/arbio-bbh-2026). Verified partner facts: `docs/research/`.
