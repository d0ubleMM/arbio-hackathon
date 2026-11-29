# Arbio guest service

**BIG BERLIN HACK 2026 · Arbio track.** Guests in furnished apartments run into problems: no heating, locked out, Wi-Fi down, a leaking tap. This system solves what it can without a person, hands the rest to a human with everything they need, and keeps every ticket up to date by itself.

## On-site video demo

<a href="https://d0ublemm.github.io/arbio-hackathon/">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="https://raw.githubusercontent.com/d0ubleMM/arbio-hackathon/gh-pages/poster.jpg">
    <img src="docs/media/onsite-video-preview.gif" width="208" alt="Watch a guest show the live assistant a bathroom sink using their phone camera">
  </picture>
</a>

[▶ Watch the 27-second demo with sound](https://d0ublemm.github.io/arbio-hackathon/)

**Live demo:** [arbio.datagi.de/staff](https://arbio.datagi.de/staff) (back office, passcode `backoffice`) · [arbio.datagi.de/crew](https://arbio.datagi.de/crew) (partner portal for maintenance and cleaning). The demo runs on sample bookings from Arbio. Guest links open from a case in the back office (⋯ menu, "Gästelink & WhatsApp").

**Try the partner portal as a technician or cleaner:** in the back office open **Partnerzugang**, pick a person (for example "Sophie Wendt", who has an open job), press **Einladungscode erstellen**, then open [arbio.datagi.de/crew](https://arbio.datagi.de/crew) in a second browser or on a phone, choose **Haustechnik** or **Reinigung** and enter the code. A code works once and for 15 minutes.

## Three layers

**1. Solved without a person.** The guest writes or speaks in the web chat (booking link) or in WhatsApp. The case engine reads the message, picks the next step from a policy-checked menu and guides the guest: self-help steps, Wi-Fi help, status updates, a guided camera call where the assistant looks at the device with the guest. A guest locked out during the stay gets the key box code only after a one-time SMS code to the phone number of the booking.

**2. Help for the person who takes over.** When a human is needed, the case lands in the **Service Desk**: open questions the assistant cannot answer, answered by tap or voice; the case with summary, facts and history; the browser conversation the guest opened from their private invitation. When both participants agree to transcription and then agree on work, the demo opens a Guest Service ticket after the call. Staff choose the responsible team to dispatch it. The optional operator mode instead opens an editable proposal for staff to confirm. Waiting calls have their own **Anrufe** folder with "Jetzt beitreten".

**3. Tickets that update themselves.** Tickets live on an event-sourced case ledger. Technicians and cleaners work in the partner portal: they record a narrated repair video as proof, which the model reads, upload the invoice, which is compared with the report and the approved fee, or say what they could not do. The guest is told what happened right away.

## How it is built

- TypeScript (strict) on Node.js 24+, Hono server, React 19 + Vite web client, `node:sqlite` event store. One server serves guest pages, back office and partner portal.
- Event-sourced core: contracts, state fold, decision menu with policy checks, reconciler, audience-specific views (guest, staff, crew), proactive issue detection.
- Gemini for interpretation, decisions, ticket drafts and the live camera call; Gradium and local whisper.cpp for speech; Vonage for WhatsApp messages, SMS verification and calls.
- Privacy by default: personal data is redacted before any model call, recordings need consent from both sides, retention is swept, guest links and crew links are scoped tokens.
- About 7,500 automated tests (`npx vitest run`), plus web, live-call and simulator suites.

## Run it

In the demo, the guest reports an apartment problem in WhatsApp and opens the private link in the reply. They tap **Gespräch starten** to speak with the assistant in their phone browser and can turn on the camera to show the problem. Reception can join the case for a browser audio conversation. The operator sees the conversation, relevant booking information and suggested next steps. After a human-led call, the operator reviews the plan before the assistant sends work to cleaning or maintenance.

### Start the browser conversation from WhatsApp

Run `npm run build:web` and `npm run tickets` to open the persistent service desk on port 8827. In the paired WhatsApp chat, reply to the relevant case with **„Ich möchte einen Videochat starten.“** or `VIDEO`. Open the private link in the reply, tap **Gespräch starten** and allow the microphone. Start with voice, then switch on the camera when you want to show something. Operators and crews work on the same cases and tickets. The setup guide covers the sender, secure webhooks, consent and a handset test. [Ticket desk setup](docs/TICKET-DESK.md)

### Ticket artwork

The Desk shows local ticket illustrations immediately, including when the browser is offline. On a configured server, opening the highlighted ticket can ask Gemini to match an illustration or draw the repair. Only recognized drawing terms from the current ticket and decision go into either request. For example, a jammed awning crank and a repair quote can be depicted together. An unrecognized subject keeps its local fallback. Set `GEMINI_TICKET_ARTWORK_API_KEY` for a separate artwork key or use the configured `GEMINI_API_KEY`.

The Desk reuses images from its private SQLite cache. A browser may keep a raster and must revalidate it with a current staff session and ticket before reuse. Queue thumbnails only read existing artwork.

### Standalone field workspace

With Node.js 24 or later, run the following from the repository root.

```sh
npm ci
npm run pilot
```

Open [the operator inbox](http://127.0.0.1:8801). The first run writes the local login code to `var/pilot/staff-passcode`. Select a reservation, open a case and use its guest link in a second browser to try both sides of the conversation.

For guided video on a guest phone, send `VIDEO` in the paired Arbio WhatsApp chat and open its reply. The web booking page can prepare that message for a particular case. The separate Pilot guest page opens the configured Arbio chat and lets the guest describe the issue. Its human and AI voice calls remain available in the browser. Guests can also attach a photo or a repair clip to the chat.

Local Pilot camera practice uses its loopback training entry. For that exercise, set `GEMINI_API_KEY`, install `whisper-cli` with a multilingual `LOCAL_WHISPER_MODEL`, and on macOS run `npm run pilot:build-vision` before starting. The local Vision helper checks frames for faces, barcodes and text outside device labels. If the check cannot clear a frame, the call asks the guest to reframe.

Arbio’s sample provides the bookings and existing work schedule. Arbio's built-in field queues accept actual staff and crew updates. To run the separate timing simulation, explicitly set `PILOT_SIMULATED_JOBS=1`. The guest confirms the outcome. A configured external connector can send approved work to an existing system.

The operator’s **Einsatzplanung** page shows team and individual workload, comparable repairs, ETA changes, human/agent handoffs and imported meeting actions. From a dispatched job, share a private technician link to record a narrated repair and confirm the structured report. To explore a separate local demo with six completed jobs and an active building incident, run `npm run demo:workload` and open [the workload demo](http://127.0.0.1:8802/workload) with the demo password `arbio-workload-demo`.

Run `npm run test:pilot` to check the guest, operator and ticket flows. The operating guide covers speech setup, credentials, HTTPS, evidence and the ticket connector contract. [Operating guide](docs/PILOT.md) · [Repository handoff](SCOPE.md)
