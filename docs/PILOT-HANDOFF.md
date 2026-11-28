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
