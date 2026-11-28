# Arbio guest service

A guest can report an apartment problem by voice or text, bring a person into the call and follow the work through to confirmation. The operator sees the conversation, relevant booking information and suggested next steps. After a human-led call, the operator reviews the plan before the assistant sends work to cleaning or maintenance.

## WhatsApp ticket desk

Run `npm run build:web` and `npm run tickets` to open the persistent service desk on port 8827. Guests can send a WhatsApp report, start a live visual inspection with `VIDEO`, or request an audio call with `ANRUF`. Operators and crews work on the same cases and tickets. The setup guide covers the sender, secure webhooks, consent and a handset test. [Ticket desk setup](docs/TICKET-DESK.md)

## Standalone field workspace

With Node.js 24 or later, run the following from the repository root.

```sh
npm ci
npm run pilot
```

Open [the operator inbox](http://127.0.0.1:8801). The first run writes the local login code to `var/pilot/staff-passcode`. Select a reservation, open a case and use its guest link in a second browser to try both sides of the conversation.

For a live device check on a phone, open the guest link over HTTPS, select **Anrufen**, then **Videoanruf starten**. The assistant follows the existing case and reacts to visible changes while the camera is open. On the pilot host, set `GEMINI_API_KEY`, install `whisper-cli` with a multilingual `LOCAL_WHISPER_MODEL`, and on macOS run `npm run pilot:build-vision` before starting. The local Vision helper checks frames for faces, barcodes and text outside device labels. If the check cannot clear a frame, the call asks the guest to reframe. Only sanitized speech transcripts and cleared device images go to the live model. The conversation keeps the same case on handoff.

Arbio’s sample provides the bookings and existing work schedule. Arbio's built-in field queues accept actual staff and crew updates. To run the separate timing simulation, explicitly set `PILOT_SIMULATED_JOBS=1`. The guest confirms the outcome. A configured external connector can send approved work to an existing system.

The operator’s **Einsatzplanung** page shows team and individual workload, comparable repairs, ETA changes, human/agent handoffs and imported meeting actions. From a dispatched job, share a private technician link to record a narrated repair and confirm the structured report. To explore a separate local demo with six completed jobs and an active building incident, run `npm run demo:workload` and open [the workload demo](http://127.0.0.1:8802/workload) with the demo password `arbio-workload-demo`.

Run `npm run test:pilot` to check the guest, operator and ticket flows. The operating guide covers speech setup, credentials, HTTPS, evidence and the ticket connector contract. [Operating guide](docs/PILOT.md) · [Repository handoff](SCOPE.md)
