# Arbio operating prototype

Start the guest service and operator inbox together with `npm ci` and `npm run pilot` on Node 24 or later. Open the local address printed at startup. On the first run the server creates a random operator passcode in `var/pilot/staff-passcode`. Set `PILOT_STAFF_PASSCODE` to use your own passcode of at least 12 characters. The staff session expires after eight hours. Guest links are limited to one reservation and expire after 24 hours.

## One case from report to resolution

1. Sign in, select a booking, open a case and copy the guest link to a second browser.
2. Report the actual issue by text or microphone. Local speech recognition requires whisper.cpp, FFmpeg and a readable `LOCAL_WHISPER_MODEL` file. Gradium reads assistant replies when the guest enables playback. Photos and short videos are stored privately with the case. The camera inspection lets a guest capture a still and state what they can see.
3. For a housekeeping request, the guest can approve the plan directly. An incoming call appears in the operator inbox and while viewing another case. Opening the call keeps the guest, operator and copilot in the same case. The operator sees previous attempts, response suggestions and supporting sources. When available, the copilot also shows which team was assigned in an earlier guest-confirmed case about the same issue in this apartment. After hanging up, the operator reviews the proposed steps, listens to the private readback if desired and approves or discards the proposal. Missing decisions appear as targeted questions.
4. Approved work goes to the ticket connector. In simulation it returns an external reference and an ETA, then reports the work done after the configured interval. The guest confirms whether the fix worked. Staff can close the browser or restart the process. Cases, approved work and pending confirmations persist in SQLite. Uploaded media lives outside the web root.

## Keeping the guest informed

The guest thread records dispatch, acceptance, a confirmed or moved appointment, a missing part, an access issue and completion as soon as the connector confirms each change. The operator sees the same time-stamped messages. Open pages refresh automatically, and messages are available when someone returns to the case.

After two hours without a new status, the guest receives one update for the outstanding work in the case. It identifies what the team is waiting for, based on the recorded status. A new guest-facing work update restarts the clock. Routine reminders pause while an operator is speaking to the guest and stop when all the work is reported done. Restarting the service catches up once even if several intervals elapsed while it was offline.

For a short demo, start the simulator with `PILOT_SIMULATED_UPDATE_SECONDS=10 PILOT_SIMULATED_DELAY_SECONDS=25 npm run pilot`. The guest can see an interim message before the simulator reports completion. The normal external connector uses the two-hour interval.

## Source data

The bundled sample provides invented apartments, guests, reservations, conversations, work schedules and smart locks. The staff view can show existing work-plan entries for the selected booking. The pack is read-only. Supply a directory in the same pack format through `ARBIO_PACK_DIR` to use your own reference data. [Arbio source repository](https://github.com/arbiogroup/arbio-bbh-2026)

## External ticket connector

The default is a simulator. Its normal ETA is 20 minutes. For a short demonstration set `PILOT_SIMULATED_DELAY_SECONDS=10` **before starting the server**. The guest and team views label updates from this mode. An ETA is a scheduled time. A later work report is separate from the guest’s confirmation.

When an actual ticket system is available, its adapter can implement `PilotTicketConnector` directly. A generic HTTPS transport is also included. Set `PILOT_TICKET_URL`, `PILOT_TICKET_TOKEN` and an independent `PILOT_TICKET_WEBHOOK_TOKEN` of at least 24 characters. The remote adapter receives an authenticated JSON POST for each create, update or close operation. It must persist the `Idempotency-Key` with the result and return the same result on retries. A successful create returns `{"externalId":"work-123"}`. Opaque unit and building identifiers in the job card can be mapped to the operator’s corresponding records. Ticket cards request coordination. Access or spending requires separate authorization.

The partner can POST a receipt to `/api/pilot/integrations/jobs` with the webhook token as a Bearer credential. Reuse a receipt ID for retries. The service accepts accepted, scheduled, needs_part, no_access and done. Scheduled receipts include a UTC time window. When using revisions, increment them for new updates to the same job.

```json
{
  "externalId": "work-123",
  "receiptId": "visit-1",
  "revision": 1,
  "status": "scheduled",
  "window": {
    "from": "2026-11-28T17:20:00.000Z",
    "to": "2026-11-28T17:40:00.000Z"
  }
}
```

## Operation

| Setting | Purpose |
| --- | --- |
| `GEMINI_API_KEY`, `GEMINI_MODEL_FAST` | Server-side model for selecting a response to the locally extracted issue. Only predefined observations and allowed choices reach Gemini. |
| `GRADIUM_API_KEY`, `GRADIUM_VOICE_ID` | Server-side speech synthesis. The team’s optional post-call readback uses the approved catalog of action labels. |
| `LOCAL_WHISPER_MODEL` | Local whisper.cpp model for microphone turns. `whisper-cli`, `ffmpeg` and `ffprobe` must be on PATH for speech and video processing. |
| `PILOT_PORT`, `PILOT_BIND`, `PILOT_PUBLIC_URL` | Defaults to loopback port 8801. For separate devices, run behind a TLS reverse proxy, configure its public HTTPS origin, preserve the public Host header and share the generated guest link. |
| `PILOT_TURN_URLS`, `PILOT_TURN_SECRET` | Comma-separated TURN URLs and a TURN REST shared secret for WebRTC calls across restrictive networks. Clients receive short-lived relay credentials. |
| `PILOT_DATA_DIR` | Persistent, service-owned directory for SQLite, evidence and local credentials. Defaults to `var/pilot`. |

Run `npm run test:pilot` for the operational flow tests. The standalone `npm run demo:voice` still opens the smaller, in-memory voice demonstration.
