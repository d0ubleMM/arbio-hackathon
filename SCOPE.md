# Arbio Buildweek · Repository handoff

## Scope

| Owner | Work |
| --- | --- |
| Main session | TypeScript contracts, case engine, data, adapters, server, web app and scenario tests. Coordinate changes to shared contracts here. |
| Repository infrastructure (this handoff) | Private GitHub repository, collaborator access, GitHub Actions and checks that keep local configuration and runtime data out of Git. Files owned here are `.github/workflows/checks.yml`, `tests/infrastructure/repository.test.ts` and this handoff. |
| Live inspection session | The separate `live/` project. |
| Gradium guest voice | Guest playback in `src/adapters/gradium/guest-*` and `local-stt.ts`, authenticated Hono routes in `src/server/voice/`, and `GuestVoicePlayback` in `web/src/voice/`. The main session owns the shared provider entry point and additional streaming adapters. Mount the guest routes with the same reservation redactor used by the case engine. |
| Voice call handover | `src/server/voice-handover/`, `web/src/voice/`, `scripts/voice-handover-demo.ts`. Human-led guest call, authenticated speaker turns, automatic operational follow-up and targeted staff questions; routes mounted by the existing guest voice router. |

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

## Main session: modules being built right now (added by the main session, 28 Nov 14:45)

Parallel build agents of the main session are writing these directories. Please do not create or edit files in them; ask the main session through Max if you need a change.

| Directory | Module |
| --- | --- |
| `src/core/state/`, `src/core/playbook/`, `src/core/policy/` | fold, playbook engine, policy |
| `src/core/decision/`, `src/core/reconciler/`, `src/core/knowledge/`, `src/core/signals/`, `src/core/visibility/` | agent turn, tickets, knowledge, signals, audience views |
| `src/adapters/gemini/`, `src/adapters/vonage/`, `src/adapters/clickhouse/`, `src/adapters/tavily/`, `src/adapters/local-model/`, `src/adapters/authenticity/`, `src/adapters/mock/` | partner adapters and mocks |
| `src/adapters/vonage-video/` | Vonage Video room for live sessions (two-way audio bridge, staff can join, recording) |
| `src/adapters/gradium/index.ts` and the main session's own files in that directory | Gradium port implementations (speech to text, text to speech). The files `guest-audio.ts`, `guest-speech.ts`, `guest-speech.test.ts` and `local-stt.ts` there belong to "Gradium guest voice". |
| `src/server/store/`, `src/server/security/`, `src/server/directory/`, `src/server/engine/`, `src/server/http/`, `src/server/config.ts`, `src/server/index.ts` | storage, security, engine, HTTP, composition root |
| `data/seed/`, `data/arbio/`, `tests/situations/` | seed data, loader for Arbio's pack, situation fixtures |
| `src/evals/`, `data/evals/`, `scripts/evals/` | gap mining, generated test cases, evaluation runner |
| `web/` except `web/src/voice/` | web client skeleton |
| `sim/` | day replayer (built by the live inspection session) |

Shared contract: `src/core/contracts/` changes only through the main session. `data/arbio-pack/` is an unchanged copy of Arbio's official data pack (github.com/arbiogroup/arbio-bbh-2026). Verified partner facts: `docs/research/`.
