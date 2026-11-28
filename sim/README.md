# Day replayer (`/sim`)

Plays Arbio's day (14 situations, 73 timed events after the snapshot Saturday 28 November 10:00) against the
server on a simulated clock and shows how the system reacts: messages to guests, tickets with scope, owner,
status and the reason of their last change, parties contacted, questions to the back office. After every event
the screen highlights what changed.

Self-contained: own `package.json` / `node_modules` (`zod`; dev: `typescript`, `@types/node`). Node 24+, no build.

```bash
cd sim
npm install
npm start                                   # replay screen http://localhost:8797 against the built-in mock (:8798)
npm run replay -- --target http://localhost:8787   # against the real server in demo mode
npm test                                    # 32 tests: loader, clock/engine, idempotent delivery, all 21 rules, a whole day vs the mock
npm run typecheck
npm run report -- http://localhost:8787 S01,S02,S04 report.md   # replay against the server, side by side with tests/situations expectations
```

`scripts/fixtures-report.ts` plays the chosen situations against a server and writes, per event, what the system
did next to `expected.changesOnEvents` from `tests/situations/<id>.json`, and logs every server call slower than
3 s. The real server's reset takes about 30 s; the replayer's API allows 120 s for reset and 90 s per event
(`SIM_TIMEOUT_MS` overrides). `SIM_ALLOWED_ORIGINS=https://*.trycloudflare.com` lets the screen work behind a tunnel.

## How it works

- `src/timeline.ts` loads `data/arbio-pack/data/situations.json` (validated with zod, used as text only), gives each
  event the stable id `<situation>#<index>`, splits the leading "If ...:" clause into `condition`, keeps the original
  sentence, sorts by time and groups by situation. Clusters: the heating cluster S01, S02, S04, S12 and every set of
  situations that share an apartment.
- `src/engine.ts` runs the clock (default 1 simulated minute per second, adjustable; play, pause, next event, reset,
  any selection of situations). Before each event it moves the server clock (`POST /api/dev/sim/clock`), then
  delivers the event. Delivery is idempotent by id on both sides. While time passes without events the server clock
  is moved every 10 simulated minutes so time-based work runs.
- `src/rules.ts`: one rule per conditional event (21), with the original sentence next to it. A rule reads the
  `SimObservation` and answers **fire**, **skip**, **wait** (look again later, until its deadline) or **ask**
  (the observation cannot tell: the replay pauses and the operator decides). The operator can override every rule
  (fire, skip, back to the rule) on the screen.
- `src/diff.ts` compares observations before and after a delivery; the screen highlights those rows.
- `src/mock-server.ts` implements the four endpoints with canned, plausible reactions so every rule outcome shows up.
- `src/main.ts` serves the screen (`client/`: `store.js` state, `view.js` rendering only, `app.js` wiring) and a
  small control API; updates go out as server-sent events.

## Rules that read text (less certain)

The observation has no structured field for some conditions, so these rules look for words in messages, ticket
titles or contacts (German and English) and ask the operator when it stays unclear:
S02#9 (did he get in), S06#4 (was the late check-out granted, so the cleaner is not in yet), S03#3 (was the family
moved), S12#1 (offer below 40 %; euro amounts go to the operator), S13#1 (was the dog allowed), S07#2 (other
apartment offered), S04#3 (no name for the building management in the pack), S01#2 / S03#1 / S03#4 (the same
owner for two situations, split by case or topic).
