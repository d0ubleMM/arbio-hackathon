# Arbio ticket desk

Guests start a conversation in WhatsApp. An inbound report creates a case and a reservation-level service ticket in the same event store used by the desk and the crew. Later messages and attachments use the open case for that booking. Rules can create more specific cleaning, maintenance or local operations work with reservation, apartment or building scope.

## Run locally

Use Node.js 24 or later. The checkout includes a fictional apartment and reservation pack. To use another pack in the supported format, set `ARBIO_PACK_DIR`.

```sh
npm ci
npm --prefix live ci
npm --prefix sim ci
npm run build:web
npm run tickets
```

Open `/staff/tickets` on the address printed at startup. The default local service listens on port 8827 and the additional field service listens on 8828. Staff can open the case from a ticket, take over the conversation, route work to a team, set priority, add a note and track changes. In `/staff/crew` an operator can issue a scoped crew invitation. The crew accepts its work, reports a visit window and records the outcome. Guest-facing visits and status updates appear on the original conversation. A guest confirmation can close completed reservation work. Apartment and building work can continue beyond one stay.

Secrets and SQLite files for this mode live under `var/ticket-desk/` by default. The generated staff passcode is in `staff-passcode` inside that directory. Preserve the directory and the application secret across restarts. Set `PUBLIC_BASE_URL` to the service's public HTTPS origin for phone testing. The proxy must support WebSockets. A temporary tunnel works while its process and host remain online. A stable deployment needs a persistent HTTPS origin, data volume and backups.

## Connect WhatsApp

Set `ARBIO_WHATSAPP=1` and `VONAGE_WHATSAPP_NUMBER` to the sender associated with the account. Use international digits. Production sends messages with the application's ID and private key. For both production and sandbox callbacks, configure the account's `VONAGE_SIGNATURE_SECRET`. The desk verifies the HS256 bearer JWT, checks its issue time and compares the signed SHA-256 payload hash with the exact request bytes before accepting an inbound message or a status update. Configure these endpoints on the messaging application. [Vonage signed webhooks](https://developer.vonage.com/en/getting-started/concepts/webhooks#decoding-signed-webhooks)

```
POST /webhooks/whatsapp/inbound
POST /webhooks/whatsapp/status
```

For the Vonage sandbox set `VONAGE_WHATSAPP_SANDBOX=1`. The sandbox supports the account API key and API secret. Copy the sandbox's own sender and join phrase from the Vonage dashboard. Send that phrase from the handset once. The sandbox has its own inbound and status settings. Use the two paths above there. This integration requires signed callbacks. If a sandbox sends unsigned callbacks, intake returns HTTP 401 and ignores the payload. Use `npm run test:guest-visit` for a reproducible signed local exercise. [Vonage sandbox](https://developer.vonage.com/en/messages/concepts/messages-api-sandbox)

If the channel is disabled or its configuration is incomplete, the native ticket desk and crew pages stay available. An enabled channel missing its signature secret logs `start.whatsapp_disabled` with `missing_signature_secret`. Its guest and crew webhook endpoints stay unmounted. The owner-managed shared public demo is on `cf4f04c`; deployment of this integration there must wait until signed ingress is provisioned and the operator has verified the account's callback settings.

In the desk, **Guest WhatsApp** creates a private booking invitation. Sending its prefilled START message pairs the recipient’s WhatsApp number with that stay. A new invitation can move that stay to another handset. To test with a single designated handset and fictional booking, configure both `ARBIO_WHATSAPP_TEST_PHONE` and `ARBIO_WHATSAPP_TEST_STAY` in sandbox mode. Set `ARBIO_WHATSAPP_TEST_LANGUAGE=de` to use German with an English-language sample booking. `VONAGE_WHATSAPP_SANDBOX_JOIN` optionally identifies the provider’s enrollment phrase.

Both sides of delivery have durable receipts. A successful callback means the inbound message is safely queued. The first issue opens one native ticket, including on a retry. When an optionally attached photo, video or voice note cannot be read, the guest gets a private case upload link. An uncertain outbound submission remains visible for operator review. A provider delivery or read callback reconciles it. The desk checks active booking access and the guest’s WhatsApp service window before sending updates.

## Keeping a guest updated during a visit

Run `npm run demo:guest-visit` to open a fresh local heating exercise on [the training handset](http://127.0.0.1:18841/). Open the crew and desk tabs from the handset. All roles use the same temporary ticket database. The training handset simulates the WhatsApp transport. Open **Webchat öffnen** to view the same case online, or use `/gast` for the booking home. The exercise runs the case decision engine with local adapters. Set both `VISIT_DEMO_GEMINI=1` and `GEMINI_API_KEY` for a deliberate Gemini rehearsal with fictional messages. The clock button advances the case fifteen minutes so you can try a missed promise. Stop the process with Ctrl+C to end the exercise.

In the crew portal, open an assigned WhatsApp job and choose **Übernehmen und Gast informieren**. Enter the earliest and latest arrival in minutes, promise a time for the next update, or report that you are on site. The guest sees property-local times in their booking language (German or English). An arrival estimate is separate from a booked appointment and entry permission.

For a heating visit, try **30–45 minutes** and reply from the guest conversation with **Ich muss um 15 Uhr los.** The crew sees the availability constraint on the job. Guest communications receives a task to coordinate a revised time. The acknowledgment promises a reply within 15 minutes or by the previously promised deadline, whichever comes first. Once the crew revises the time, the guest gets the replacement. A missed deadline raises a staff task and sends a holding update. An uncertain or rejected delivery also raises a task to check the status and contact the guest through their booking if needed.

The ticket board retains its operational priority order. Within a priority, missed guest updates come first, followed by availability conflicts and then guest concern. To complete a single-case maintenance visit, the technician records a short account or attaches existing work footage, reviews the report and confirms it. WhatsApp then asks the guest whether the issue is fixed. The footage stays with the case for staff review.

Run the offline scenarios with `npm run test:guest-visit`. They exercise the production WhatsApp handlers, SQLite stores, crew login and staff desk with a simulated handset. The heating fixture supplies an approved assignment. A separate cleaning scenario runs the dispatch policy from a WhatsApp report through an assigned crew inbox and guest update.

## Test one case

1. Send a message about the apartment from a paired WhatsApp handset. Open the new WhatsApp ticket in the desk. Reply under the case and check the handset for delivery.
2. In the paired Arbio WhatsApp chat, send “Ich möchte einen Videochat starten” or `VIDEO`. On the Web case, choose video help to open WhatsApp and send its prefilled message for that specific case. The paired handset receives one private link directly to the camera call for that case. Open it and tap Start within 15 minutes. The page names Google Gemini Live before the guest starts the call. Share the microphone, optionally turn on the camera, show a generated colour panel and ask which colour is visible. The reply should name the colour in spoken audio. Recording has its own opt-in. The main test desk uses `FEATURE_LIVE_INSPECTION=1` a server-side `GEMINI_API_KEY`, and a multilingual `LOCAL_WHISPER_MODEL` with `whisper-cli` for local transcription and verified spoken replies. The default is `gemini-3.8-live`. Use `GEMINI_MODEL_REALTIME` for a different supported live model. `GEMINI_LIVE_ENABLED=0` selects the earlier guided inspection.
3. Write “Ich will mit einem Menschen sprechen”. The case goes to guest services and the colleague replies in the same chat. A guest who wants audio can choose the phone in the web chat header. On a WhatsApp number provisioned for Business Calling, the guest can use the phone in WhatsApp itself. The scoped browser room sends audio through the same authenticated HTTPS origin. The relay discards its short audio buffer when the call ends. Each participant controls consent to transcription. For browser speech capture, install `ffmpeg` and `whisper-cli` and set `LOCAL_WHISPER_MODEL` to the local model file. For a telephone-network bridge, configure a voice-enabled Vonage number in `ARBIO_VOICE_NUMBER`, the actual desk destination in `ARBIO_BACKOFFICE_PHONE`, and the signed Vonage Voice application hooks. Assign the public answer URL `/api/phone/answer` and event URL `/api/phone/events` to that application.
4. Agree on concrete work during the call. After hangup the assistant files supported, mutually confirmed work on the same case or reuses the relevant open ticket. Ambiguous commitments create an operator question. The crew sees its assigned task. The guest receives a short service update.
5. Confirm the visit or follow-up through the crew portal. Internal notes and spoken call transcripts stay within the case. An explicit guest request is required before the system can offer financial compensation. A withdrawn request no longer authorizes a queued offer.

For production, connect the actual PMS pack, WhatsApp business sender and voice number. The included data describes fictional stays. Use your operator's access, retention and backup arrangements for real guest data.

### Crew messages on the same ticket

An operator enrolls a verified business handset using `ARBIO_WHATSAPP_CREW_PHONES` (a private JSON object mapping contractor IDs to international numbers with a leading plus). Verify control of each number with its contractor first. Use a separate enrolled test handset for the guest. Remove the mapping and reload the service when a number changes hands. For the Messages Sandbox both participants must join that account's sandbox. Signed callbacks are required even there.

The assigned crew card opens the same job in WhatsApp. Workers can accept or decline in their own words, ask for the status, give an arrival window and describe how work went. With several jobs, they can reply directly to the message for the relevant job. Reassignment or a changed visit invalidates that context. Questions such as “Wer bringt das Ersatzventil?” reach the team on the ticket, and staff answers go back to the enrolled handset.

A technician can send a repair video with a caption or send the report and clip as two messages within 30 minutes. The two parts belong to one assigned job and visit. Both WhatsApp and the portal validate the video before saving the report. A completed repair remains open for the guest’s confirmation. With a configured speech recognizer, WhatsApp also interprets a voice note. Replying “Ja, genau” to the proposed action confirms it. The original job links and typed commands continue to work.

Run `npm run test:guest-visit` for the signed handset fixtures. They use synthetic numbers, a real Opus encoding and a deterministic transcript. [Vonage Messages Sandbox](https://developer.vonage.com/en/messages/concepts/messages-api-sandbox)

To try the crew conversation, start `npm run demo:guest-visit` and open **Techniker-Handy öffnen**. Send “Hallo, ich übernehme den Einsatz” and “Ich bin in 30 bis 45 Minuten da.” Choose **Testvideo anhängen** to send the generated one-second repair clip, and describe the result in the caption or a separate message. The guest can confirm the repair in their chat. For the portal path, open **Crew-Portal öffnen**, choose **Bericht schreiben** and attach a video there. The training transport serves the fixture locally.

### WhatsApp AI call and staff takeover

The guest describes the issue in WhatsApp, then asks “Ich möchte die KI anrufen” for voice or “Ich möchte einen Videochat starten” to show the assistant the problem. Guests can send a photo directly in the WhatsApp chat. The photo stays with their case, and staff can see it on a work order when it supplies evidence for that task. Voice uses a private WhatsApp audio call. Video opens a separate, case-bound Gemini call from a single link in the chat. The guest can also start a separate issue by writing “Neues Anliegen: …” or “New issue: …”. Reply directly to the relevant message when several cases are open. A voice request can wait up to 30 minutes for the operator to prepare its WhatsApp call link.

1. On the Mac, open the case and choose **WhatsApp-Anruf mit KI öffnen**. Create a fresh official WhatsApp voice call link for that case and register it. Open the link as the backoffice participant. The guest taps the link on their phone and stays in WhatsApp.
2. Open **Tontab öffnen** and enable its sound. In the WhatsApp call, share that specific tab with its audio and mute the Mac microphone. In the call desk, select the WhatsApp participant tab with tab audio. Check the participant list, confirm the guest has agreed to Gemini’s use of the selected media, and select **KI annehmen lassen**. The direct Gemini Live adapter uses the live inspection configuration described above.
3. If the guest asks for a person, the bot flags an urgent issue, or it cannot resolve the question using the available case information and safe steps, the case appears at the desk for a colleague. The operator can also select **Mitarbeiter dazuholen**. A colleague opens the phone card in the case, chooses their transcription preference, and joins with their own microphone. The guest hears a handover announcement and can speak with the colleague on the same WhatsApp call. The assistant stops speaking when it hands over.
4. For notes, the guest replies directly to the call invitation with **Ja** or **Yes**, and the colleague independently enables transcription. A quoted **Nein** or **No** withdraws the guest’s permission. Install the local speech recognizer described above. The case records consented turns from the guest and the employee separately.

This operator-assisted route works with WhatsApp call links. The Mac must stay in the call with the return tab shared. Watch the WhatsApp participant list and end the bridge immediately when the guest leaves or another WhatsApp participant appears. Keep private call links within the booking chat and its staff desk.

New WhatsApp team calls default to operator approval. After a completed handover with consented speech from both participants, the case panel offers an editable draft when it is open. Staff can edit or discard it, request a draft themselves, or file a separate manual task. Selecting **Create ticket** files the work. The staff phone status exposes `ticketFiling: "operator"`. To enable automatic filing of confirmed agreements at hangup, set `ARBIO_WHATSAPP_CALL_TICKETS=automatic`. The desk saves the mode when each call opens.

Set `ARBIO_SERVICE_CALL_TICKETS=desk` to file agreed work as an open Guest Communications ticket when a guest and a staff member end a browser audio call. This also covers a WhatsApp call handed to staff and an audio handover from the guided camera. The desk stores the setting when the room opens. Both speakers must consent to transcription and clearly agree to the work. If the agreement is unclear, staff receive a review question.

The ticket contains the guest’s reported issue, the agreed task and the proposed field team. Staff can keep it open, close it, or select **Transfer team** in the ticket and choose the receiving team. A transfer to a field team starts the normal assignment process, including applicable access and cost checks. Leaving the setting empty uses the configured operator or automatic profile.

### Guest-requested phone callback

A guest on the paired WhatsApp handset can ask for a callback in their case. With telephone service configured, the guest receives a seven-digit case code valid for 30 minutes from the request. Replying to the invitation with those digits confirms the request. The guest can cancel in the chat until the operator starts dialling. Earlier invitations still accept the original command wording with the current unexpired code. An undelivered or expired code leaves the call button disabled.

The operator opens the phone card in that case, takes ownership and chooses whether to allow transcription. The Voice application calls the paired handset. The guest enters the same case code on the call, chooses whether to allow recording and then connects to the configured desk. The operator enters the desk code shown on the phone card. Both participants must choose recording for transcription and work extraction. A missed connection posts a case update. A submission with an uncertain provider response is held for review and cannot automatically dial again.

Telephone callbacks require a Voice-enabled number, **ARBIO_VOICE_NUMBER**, **ARBIO_BACKOFFICE_PHONE**, **PUBLIC_BASE_URL** on HTTPS, **VONAGE_API_KEY**, **VONAGE_APPLICATION_ID**, **VONAGE_PRIVATE_KEY_PATH** and **VONAGE_SIGNATURE_SECRET**. Both WhatsApp and Voice require signed inbound callbacks. Without telephone configuration the guest receives a private browser-audio link. The Messages Sandbox exercises messaging. A live telephone call requires a separately provisioned and funded Voice application. [Vonage outbound calls](https://developer.vonage.com/en/voice/voice-api/code-snippets/making-calls/make-an-outbound-call) · [Vonage Voice webhooks](https://developer.vonage.com/en/voice/voice-api/webhook-reference)

### Incoming calls from the WhatsApp call button

The guest taps the phone icon in the WhatsApp conversation on a provisioned business number. With Gemini Live enabled, the guest hears who will process their voice. Pressing **1** starts voice assistance. Pressing **2** or waiting reaches reception. During AI assistance, a request for a person, a safety issue or pressing **0** hands the same call to the authenticated staff desk. The case carries the handover reason. The guest can continue messaging in the same chat.

A reported safety issue goes straight to the desk while the guest stays on the line. The guest can opt into notes with **1** during that urgent call. For an ordinary handover, before reception joins the guest can press **1** to allow notes or **2** to decline. Silence keeps notes off. The colleague independently chooses whether to enable transcription. The guest can press **#** to withdraw. With both permissions, a confirmed agreement can create a ticket at hangup. The gateway timestamps speech as its audio arrives, before speech recognition. A delayed transcription of an earlier “yes” cannot confirm a later offer. Overlapping turns, a gap in audio or a connection drop before the end is confirmed leave the case with the desk for review. Gemini receives audio only during AI assistance. The staff stage uses the existing two-party audio relay and local speech recognition. The application's HTTPS reverse proxy must allow WebSocket upgrades on `/voice/whatsapp/media`. The service issues one single-use media credential per stage. [Vonage Voice WebSockets](https://developer.vonage.com/en/voice/voice-api/concepts/websockets)

With Gemini Live disabled, an incoming call rings the configured SIP desk or Vonage Client SDK user directly. In that mode the status changes to connected after the staff leg answers. The direct route does not record audio.

The handset must have exactly one open WhatsApp case linked to its current guest and apartment on an eligible booking before checkout. If the caller is unknown, the booking has expired or several cases match, the voice response directs the guest back to the WhatsApp chat. The service sends no guest details to the destination in the call-control instructions.

If the latest call ends without a confirmed agent connection, guest communications gets one follow-up question in that case. The desk links it to the booking's WhatsApp intake ticket when there is a single match. A new call can reach the team even if a previous end event went missing. The local calling status in **Guest WhatsApp** shows whether this desk is configured for incoming calls or running in the Messages Sandbox.

An operator must have Vonage provision Voice for the production WABA number and link that number to the Voice application. A number already vetted for Messages needs no second Meta review. Verify the handset's call button and the agent destination before enabling this transport. Configure its Answer URL as `POST /api/phone/answer` and Event URL as `POST /api/phone/events` on the service's HTTPS origin, with signed webhooks. The application verifies the account, signature, issue time and raw body hash, and checks the application ID when supplied. The server supplies its own HTTPS URL for desk connection events. [Vonage provisioning and incoming calls](https://developer.vonage.com/en/voice/voice-api/guides/whatsapp-business-calling-managing) · [Signed webhook claims](https://developer.vonage.com/en/getting-started/concepts/webhooks#decoding-signed-webhooks)

Once provisioning is confirmed, set `ARBIO_WHATSAPP_CALLING=1` in the production WhatsApp configuration and choose exactly one of `ARBIO_WHATSAPP_CALLING_APP_USER` and `ARBIO_WHATSAPP_CALLING_SIP_URI`. The destination must terminate with an authorized agent. Operators must verify that their SIP PBX or SDK client does not forward the call to a public telephone number. The native route never uses the PSTN callback destination. The existing Messages Sandbox has no provisioned native calling number; running the signed fixtures does not enable a handset call button. [Vonage WhatsApp Business Calling](https://developer.vonage.com/en/voice/voice-api/concepts/whatsapp-business-calling)

### Clean reference photos for live guest calls

Set `ARBIO_CLEANING_REFERENCE_DIR` to a private operator directory and restart the service. Put JPEGs and a `references.json` array in that directory. Each entry identifies the apartment, room and visible surface. Use a property photo staff have checked as clean and cleared for comparison.

```json
[{"unitId":"your-existing-unit-id","room":"kitchen","subject":"worktop","file":"kitchen-counter.jpg","takenAt":"2026-11-01T08:00:00Z","approvedCleanReference":true}]
```

Each JPEG must be at most 3 MiB. The service strips metadata, resizes larger photos locally with FFmpeg to fit the image screen, and imports the result into the private media store. Use a clear, tightly framed surface with a fixed landmark such as a sink edge. Personal items, people and readable text can cause the local image screen to withhold the comparison. The current image screen requires macOS. Build it with `npm run pilot:build-vision`. Set `PILOT_VISION_GUARD_BIN` if the executable lives elsewhere. Crew photos taken at the start of a visit document the condition when work began and belong to their job.
