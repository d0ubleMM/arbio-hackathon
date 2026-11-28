# Arbio operating prototype

Start the guest service and operator inbox together with `npm ci` and `npm run pilot` on Node 24 or later. Open the local address printed at startup. On the first run the server creates a random operator passcode in `var/pilot/staff-passcode`. Set `PILOT_STAFF_PASSCODE` to use your own passcode of at least 12 characters. The staff session expires after eight hours. Guest links are limited to one reservation and expire after 24 hours.

## One case from report to resolution

1. Sign in, select a booking, open a case and copy the guest link to a second browser.
2. Report the actual issue by text or microphone. Local speech recognition requires whisper.cpp, FFmpeg and a readable `LOCAL_WHISPER_MODEL` file. Gradium reads assistant replies when the guest enables playback. Photos and short videos are stored privately with the case. The camera inspection lets a guest capture a still and state what they can see.
3. For a housekeeping request, the guest can approve the plan directly. For a human-led call, the operator sees the previous attempts, response suggestions and supporting sources. After hanging up, the operator reviews the proposed steps, listens to the private readback if desired and approves or discards the proposal. Missing decisions appear as targeted questions.
4. Approved work goes to the ticket connector. In simulation it returns an external reference and an ETA, then reports the work done after the configured interval. The guest confirms whether the fix worked. Staff can close the browser or restart the process. Cases, approved work and pending confirmations persist in SQLite. Uploaded media lives outside the web root.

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
