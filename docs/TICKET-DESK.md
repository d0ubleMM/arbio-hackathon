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
2. Open **Live zeigen** in the Web guest case, or ask for a video call in the WhatsApp test chat (for example, “Ich möchte einen Videochat starten” with natural guest replies enabled, or `VIDEO`). Follow the private case link. The page names Google Gemini Live before the guest starts the call. Share the microphone, optionally turn on the camera, show a generated colour panel and ask which colour is visible. The reply should name the colour in spoken audio. Recording has its own opt-in. The main test desk uses `FEATURE_LIVE_INSPECTION=1` and a server-side `GEMINI_API_KEY`. The default is `gemini-3.8-live`. Use `GEMINI_MODEL_REALTIME` for a different supported live model. `GEMINI_LIVE_ENABLED=0` selects the earlier guided inspection.
3. Write “Ich will mit einem Menschen sprechen”. The case goes to guest services and the colleague replies in the same chat. A guest who wants audio can choose the phone in the web chat header. On a WhatsApp number provisioned for Business Calling, the guest can use the phone in WhatsApp itself. The scoped browser room sends audio through the same authenticated HTTPS origin. The relay discards its short audio buffer when the call ends. Each participant controls consent to transcription. For browser speech capture, install `ffmpeg` and `whisper-cli` and set `LOCAL_WHISPER_MODEL` to the local model file. For a telephone-network bridge, configure a voice-enabled Vonage number in `ARBIO_VOICE_NUMBER`, the actual desk destination in `ARBIO_BACKOFFICE_PHONE`, and the signed Vonage Voice application hooks. Assign the public answer URL `/api/phone/answer` and event URL `/api/phone/events` to that application.
4. Agree on concrete work during the call. After hangup the assistant files supported, mutually confirmed work on the same case or reuses the relevant open ticket. Ambiguous commitments create an operator question. The crew sees its assigned task. The guest receives a short service update.
5. Confirm the visit or follow-up through the crew portal. Internal notes and spoken call transcripts stay within the case. An explicit guest request is required before the system can offer financial compensation. A withdrawn request no longer authorizes a queued offer.

For production, connect the actual PMS pack, WhatsApp business sender and voice number. The included data describes fictional stays. Use your operator's access, retention and backup arrangements for real guest data.

### Crew messages on the same ticket

An operator enrolls a verified business handset using `ARBIO_WHATSAPP_CREW_PHONES` (a private JSON object mapping contractor IDs to international numbers with a leading plus). Verify control of each number with its contractor first. Use a separate enrolled test handset for the guest. Remove the mapping and reload the service when a number changes hands. For the Messages Sandbox both participants must join that account's sandbox. Signed callbacks are required even there.

The assigned crew card offers **Auftrag in WhatsApp öffnen**. Sending the prefilled **AUFTRAG #CODE** selects that job. **AUFTRÄGE** lists assigned job references. When exactly one job is active, the worker can send a command directly. The shared crew action handler processes **ANNEHMEN**, **ABLEHNEN** and **Bericht teilweise: …**. A maintenance completion that requires video directs the technician to the existing reviewed upload. **In 30 bis 45 Minuten**, **Rückmeldung in 10 Minuten** and **Vor Ort** go through the portal's arrival command, including its guest notification and callback deadline.

**Frage: Wer bringt das Ersatzventil?** creates a local-operations question on the assigned ticket. The staff answer returns to the enrolled handset while the assignment and messaging window remain current. For a voice note, enable real speech recognition (local Whisper or the configured speech adapter). The system downloads validated provider audio, transcribes up to one minute, and shows the interpreted action. The technician sends **BESTÄTIGEN** with the displayed code to execute it. With speech unavailable, WhatsApp offers the text commands.

Run `npm run test:guest-visit` for the signed handset fixtures. They use synthetic numbers, a real Opus encoding and a deterministic transcript. [Vonage Messages Sandbox](https://developer.vonage.com/en/messages/concepts/messages-api-sandbox)

To try the crew conversation yourself, start `npm run demo:guest-visit` and open **Techniker-Handy öffnen** from the guest handset. Type **ANNEHMEN**, then **Ich bin in 30 bis 45 Minuten da**. The other tab shows the guest's arrival update. Reply there with **Ich muss um 15 Uhr los** to send the time conflict to guest communications. The two training handsets use separate conversations on the local server.

### Guest-requested phone callback

A guest on the paired WhatsApp handset can ask for a callback in their case. With telephone service configured, the guest receives a seven-digit case code valid for 30 minutes from the request. Replying to the invitation with those digits confirms the request. The guest can cancel in the chat until the operator starts dialling. Earlier invitations still accept the original command wording with the current unexpired code. An undelivered or expired code leaves the call button disabled.

The operator opens the phone card in that case, takes ownership and chooses whether to allow transcription. The Voice application calls the paired handset. The guest enters the same case code on the call, chooses whether to allow recording and then connects to the configured desk. The operator enters the desk code shown on the phone card. Both participants must choose recording for transcription and work extraction. A missed connection posts a case update. A submission with an uncertain provider response is held for review and cannot automatically dial again.

Telephone callbacks require a Voice-enabled number, **ARBIO_VOICE_NUMBER**, **ARBIO_BACKOFFICE_PHONE**, **PUBLIC_BASE_URL** on HTTPS, **VONAGE_API_KEY**, **VONAGE_APPLICATION_ID**, **VONAGE_PRIVATE_KEY_PATH** and **VONAGE_SIGNATURE_SECRET**. Both WhatsApp and Voice require signed inbound callbacks. Without telephone configuration the guest receives a private browser-audio link. The Messages Sandbox exercises messaging. A live telephone call requires a separately provisioned and funded Voice application. [Vonage outbound calls](https://developer.vonage.com/en/voice/voice-api/code-snippets/making-calls/make-an-outbound-call) · [Vonage Voice webhooks](https://developer.vonage.com/en/voice/voice-api/webhook-reference)

### Incoming calls from the WhatsApp call button

For a WhatsApp Business number with native calling enabled, the guest can tap the handset in their conversation. A signed inbound call from a paired handset can reach the team's configured SIP desk or Vonage Client SDK user. The guest and staff can continue messaging on the same case while the call is ringing or connected. Staff see a separate WhatsApp call status on the case. A call is shown as connected only after the staff leg answers. This path does not record audio.

The handset must have exactly one open WhatsApp case linked to its current guest and apartment on an eligible booking before checkout. If the caller is unknown, the booking has expired or several cases match, the voice response directs the guest back to the WhatsApp chat. The service sends no guest details to the destination in the call-control instructions.

If the latest call ends without a confirmed agent connection, guest communications gets one follow-up question in that case. The desk links it to the booking's WhatsApp intake ticket when there is a single match. A new call can reach the team even if a previous end event went missing. The local calling status in **Guest WhatsApp** shows whether this desk is configured for incoming calls or running in the Messages Sandbox.

An operator must have Vonage provision Voice for the production WABA number and link that number to the Voice application. A number already vetted for Messages needs no second Meta review. Verify the handset's call button and the agent destination before enabling this transport. Configure its Answer URL as `POST /api/phone/answer` and Event URL as `POST /api/phone/events` on the service's HTTPS origin, with signed webhooks. The application verifies the account, signature, issue time and raw body hash, and checks the application ID when supplied. The server supplies its own HTTPS URL for desk connection events. [Vonage provisioning and incoming calls](https://developer.vonage.com/en/voice/voice-api/guides/whatsapp-business-calling-managing) · [Signed webhook claims](https://developer.vonage.com/en/getting-started/concepts/webhooks#decoding-signed-webhooks)

Once provisioning is confirmed, set `ARBIO_WHATSAPP_CALLING=1` in the production WhatsApp configuration and choose exactly one of `ARBIO_WHATSAPP_CALLING_APP_USER` and `ARBIO_WHATSAPP_CALLING_SIP_URI`. The destination must terminate with an authorized agent. Operators must verify that their SIP PBX or SDK client does not forward the call to a public telephone number. The native route never uses the PSTN callback destination. The existing Messages Sandbox has no provisioned native calling number; running the signed fixtures does not enable a handset call button. [Vonage WhatsApp Business Calling](https://developer.vonage.com/en/voice/voice-api/concepts/whatsapp-business-calling)
