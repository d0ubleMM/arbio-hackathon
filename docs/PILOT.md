# Arbio operating prototype

Start the guest service and operator inbox together with `npm ci` and `npm run pilot` on Node 24 or later. Open the local address printed at startup. On the first run the server creates a random operator passcode in `var/pilot/staff-passcode`. Set `PILOT_STAFF_PASSCODE` to use your own passcode of at least 12 characters. The staff session expires after eight hours. Guest links are limited to one reservation and expire after 24 hours.

## One case from report to resolution

1. Sign in, select a booking, open a case and copy the guest link to a second browser.
2. Report the actual issue by text or microphone. Local speech recognition requires whisper.cpp, FFmpeg and a readable `LOCAL_WHISPER_MODEL` file. Gradium reads assistant replies when the guest enables playback. Photos and short videos are stored privately with the case. The camera inspection lets a guest capture a still and state what they can see.
3. For a housekeeping request, the guest can approve the plan directly. An incoming call appears in the operator inbox and while viewing another case. Opening the call keeps the guest, operator and copilot in the same case. The operator sees previous attempts, response suggestions and supporting sources. When available, the copilot also shows which team was assigned in an earlier guest-confirmed case about the same issue in this apartment. After hanging up, the operator reviews the proposed steps, listens to the private readback if desired and approves or discards the proposal. Missing decisions appear as targeted questions.
4. Approved work goes to the ticket connector. In simulation it returns an external reference and an ETA, then reports the work done after the configured interval. The guest confirms whether the fix worked. Staff can close the browser or restart the process. Cases, approved work and pending confirmations persist in SQLite. Uploaded media lives outside the web root.

## Storage for a pilot deployment

Use a dedicated service-account directory for `DATA_DIR` and `PILOT_DATA_DIR` on an encrypted volume. The SQLite event history contains guest messages, and the media directory contains guest and technician recordings. New main data directories are owner-only. On an existing installation, check directory permissions and include the database, media files and backups in the volume encryption policy.

### Retiring a demonstration or pilot

For a fictional run, assign an owner and a disposal date when provisioning the environment. Keep the entire run in dedicated data directories and, if enabled, a dedicated ClickHouse database. Guest messages, notes, transcriptions and facts can remain in the event history after the media retention period. The automatic 30-day rule covers media on resolved cases. Text history has no automatic per-case expiry.

At the disposal date, the owner checks which installations, exports, recordings and backups belong to the run, stops its writers, then retires those dedicated data sets under the host's deletion procedure. Include the SQLite database and sidecars, pilot data, media, remote event and analytics tables, retained provider archives and backup copies. Record which copies were deleted and the expiry date for each retained backup. Check a subsequent restore in isolation so that expired data cannot re-enter service. The simulator reset clears the current main simulation. The pilot database and backups have separate lifecycles.

For real stays, the property operator sets retention periods for messages, structured facts, media and backups, including how holds and deletion requests will be handled. A deployment with mixed live cases needs a selective erasure process that preserves other guests' records and replay consistency. Verify volume and backup encryption on each deployment before storing guest data.

### ClickHouse for a simulation

Demo analytics use memory by default. For remote reports, configure a persistent `PSEUDONYM_SECRET` of at least 32 characters and a distinct `CLICKHOUSE_DEMO_DATABASE` for each independently resettable simulation. Grant the demo account access only to its own database. The schema initializer selects the same database when `DEMO_MODE=1`. Reset clears its analytics and event state before accepting the next queued guest action.

When ClickHouse is the event store, the main server keeps `clickhouse-checkpoint.sqlite` in `DATA_DIR`. It records the acknowledged sequence and fingerprints of the sealed rows. The first startup verifies the existing contiguous log and adopts that baseline. Use a trusted snapshot for this migration. Subsequent starts verify continuity against the local checkpoint. Keep the checkpoint on a persistent volume independent of the remote database. Stop the writer before taking a paired backup. For recovery, restore a matching pair and keep the checkpoint when diagnosing a mismatch. A simultaneous rollback of both stores requires an independent backup or off-host audit record to detect.

## Keeping the guest informed

The guest thread records dispatch, acceptance, a confirmed or moved appointment, a missing part, an access issue and completion as soon as the connector confirms each change. The operator sees the same time-stamped messages. Open pages refresh automatically, and messages are available when someone returns to the case.

After two hours without a new status, the guest receives one update for the outstanding work in the case. It identifies what the team is waiting for, based on the recorded status. A new guest-facing work update restarts the clock. Routine reminders pause while an operator is speaking to the guest and stop when all the work is reported done. Restarting the service catches up once even if several intervals elapsed while it was offline.

For a short demo, start the simulator with `PILOT_SIMULATED_UPDATE_SECONDS=10 PILOT_SIMULATED_DELAY_SECONDS=25 npm run pilot`. The guest can see an interim message before the simulator reports completion. The normal external connector uses the two-hour interval.

## Book a technician and verify unattended entry

1. Choose a reservation whose stay includes tomorrow afternoon, then open its guest link in a second browser. For the November 28 sample, Lindenhof Garden Flat 02 (`rsv-02979f46a940`) is one such booking.
2. Request a human in the guest call. After the operator joins, say “Morgen bin ich erst ab 16 Uhr wieder da.” Have the operator say “Bitte die Haustechnik beauftragen”, end the call and approve the work.
3. In the operator's simulated maintenance job, enter or record “Das Ersatzteil ist da. Ich könnte morgen um 14 Uhr oder um 17 Uhr kommen.” The simulator interprets each spoken start as a 30-minute visit in the apartment's time zone. The guest receives the matching option, can confirm it or ask for alternatives. The existing job and both case views show the confirmed visit after the connector acknowledges it.
4. On the guest page, select the separate permission for the team to enter while the guest is away. Request the six-digit code, enter it and explicitly grant permission. Open the operator's simulated handset for a local demonstration. Revoking permission preserves the appointment. Changing the appointment requires fresh verification.

### Vonage Verify

The local loopback simulator uses an expiring, random code when partner credentials are absent. This exercises both sides of the flow. A simulated ticket can only receive a demo entry permission. On a public host the service requires a real provider for verification.

For a real test SMS using the bundled fictional pack, put `VONAGE_API_KEY`, `VONAGE_API_SECRET` and `PILOT_VERIFY_TEST_PHONE` (your own number in international format) into the ignored `.env`, then restart the pilot. It prints the fixture reservation ID bound to that handset. Optionally set `PILOT_VERIFY_TEST_RESERVATION` to choose a specific eligible stay. The guest presses the send button to request delivery. JWT authentication uses `VONAGE_APPLICATION_ID` and `VONAGE_PRIVATE_KEY_PATH` instead of the API key pair. The existing Verify v2 adapter requests SMS with a voice fallback, checks the code server-side and uses the language of the guest case. [Official Vonage Verify API](https://developer.vonage.com/en/api/verify.v2)

An external ticket deployment uses its explicitly configured reservation directory and the guest phone on that booking. Test-phone overrides disable external entry authorization. The partner can read `GET /api/pilot/integrations/jobs/{externalId}/entry-consent` using its existing integration webhook bearer. The result includes `consented` and `mayEnterNow`. Check the latter at the time of entry. It is true only during this job's authorized visit. Revocation or rescheduling invalidates the grant. The service does not operate a door lock.

A partner can send `status: "offered"` to the job receipt endpoint with `externalId`, `receiptId` and `windows` containing two to six explicit UTC `{from,to}` pairs. A guest selection produces an update of the existing external job with `patch.appointment = {offerReceiptId, window}`. Declining the options sends `{offerReceiptId, requestAlternatives:true}`. The connector must validate the referenced offer, save the idempotency key atomically and acknowledge a selection only after booking it. The agent retries unacknowledged work. A newer offer supersedes the previous choice.

## Narrated technician reports

New approved maintenance jobs in the simulator appear in the assigned technician’s crew inbox when the directory has a local provider with the required trade. For example, a dripping tap in Berlin goes to Haustechnik Kowalczyk. A simulated assignment is recorded in the ticket history. If the trade or area has no match, the job stays with the maintenance queue. An external connector continues to process jobs through the configured provider.

Older jobs already registered to the simulated team queue keep their existing technician links and evidence permissions. Staff can use **Share technician link** on that job. To rehearse the named crew login, start a new case and approve its work.

On a dispatched field job, choose **Share technician link** in the service desk. The link opens a mobile job page for 24 hours and stops working after reissue, reassignment, closure or transfer to the main service. The technician can record with camera and microphone or choose an MP4/WebM up to 30 seconds and 16 MiB. Use the configured HTTPS pilot origin for a phone.

The pilot uses FFmpeg and FFprobe to strip location and device metadata from guest uploads and technician evidence before storage. Speech recognition runs locally with whisper.cpp. Reusing identical uploaded or normalized footage across jobs is rejected. A replacement technician link invalidates the prior link immediately. It drafts the work performed, cause, component, next step and outcome. The technician can edit every field before confirming. An unclear or silent recording can still be documented manually. The private clip is available to authorized staff, while the guest receives a status update. Only a guest-confirmed resolution closes the normal work flow. By default, the pilot removes media 30 days after resolution of all linked cases. Reopening before the cutoff keeps it available. After deletion, the timeline and the original evidence receipt remain. Old accepted files are sanitized for playback and expire under the same retention setting.

A reported failed attempt or a guest-disputed fix can inform a subsequent job for the same unit and issue. Only recognized repair actions and bounded instructions are carried over. If a technician corrected a falsely inferred success, a later matching draft requires an explicit outcome selection. These are case-based adjustments; model weights stay fixed.

## Workload, handoffs and meetings

Open **Einsatzplanung / Workload** from the operator inbox. **Fälle & Aufgaben** shows open jobs, communal incidents and meeting follow-ups. **Auslastung** shows team and member queues, arrivals, completed jobs and historical handling times. Estimates use recorded work reports, queue times, shifts, priority and similar cases. Automatic simulator completions are excluded from training history. Forecasted capacity, an assigned individual, an arrival appointment and the estimated completion are separate fields.

**Nächster Schritt** identifies the human team or the agent. Delegate **Prognose aktualisieren** to recalculate open work, apply any material changes and record the hand-back to the responsible team. The timeline records who requested and completed the step. Reassigning work, approving a decision, completing a follow-up or importing meeting actions leaves an audit entry. Source cases remain separate when a building incident groups several reports.

Guest updates arrive in the case conversation. Each affected guest gets the initial estimate and a new message for a cumulative change of at least `PILOT_FORECAST_UPDATE_MINUTES` (default 30). If a part, access or overdue visit prevents a reliable estimate, the message explains the wait. The existing two-hour progress update also runs during periods without changes. Authorized external job adapters receive a `planning` patch with the responsible team, estimated completion, confidence and waiting reason. Apply only planning revisions newer than the last accepted one for that job. Lifecycle commands are delivered independently of this optional metadata. These estimates do not grant entry or authorize purchases.

For a repeatable local walkthrough, run `npm run demo:workload`. Open `http://127.0.0.1:8802/workload` and use the demo password `arbio-workload-demo`. The demo has six fictional completed jobs, three current reports of a building issue and a shift handover. It uses `var/workload-demo`, loopback and the ticket simulator. The normal pilot continues to use its own operator login, data and integrations.

### Importing meeting notes

An operator can import reviewed minutes in the dashboard. For a meeting-agent connector, configure a dedicated `PILOT_MEETING_IMPORT_TOKEN` (at least 24 characters) server-side, then POST to `/api/pilot/integrations/meetings` with that Bearer token. Reusing a meeting ID and identical contents is safe across retries. To correct minutes, send a new request ID and the meeting’s current `expectedRevision`. A stale revision returns HTTP 409. Only an authenticated operator can explicitly reserve capacity with `reserveCapacity: true`. Machine-imported minutes are historical records. Corrections preserve completed or manually reassigned actions. The connector can create tasks from reviewed minutes and link them to existing tickets. An authenticated staff member handles ownership changes, completions and decisions in the dashboard. Only categorical decisions and approved operational details are retained from the import. Receipt fields include the accepted meeting revision, the current meeting revision, the ordered task IDs belonging to the accepted import and their item revisions. In a correction, identify established actions with `sourceTaskId` and include the reviewed `expectedItemRevisions` for each changed item. After a successful import, guest forecasting can resume independently when routing is available.

```json
{
  "kind": "meeting",
  "requestId": "shift-28-import",
  "meetingId": "maintenance-shift-28",
  "startedAt": "2026-11-28T09:00:00Z",
  "endedAt": "2026-11-28T09:15:00Z",
  "participants": [{"team": "maintenance"}, {"team": "local_ops"}],
  "minutes": ["capacity_reviewed"],
  "actions": [{"taskKind": "contact_building_management", "team": "local_ops"}]
}
```

`PILOT_TEAM_CAPACITY` accepts a JSON object such as `{"maintenance":2,"cleaning":3}` representing simultaneous work slots. A named member's working hours and outstanding jobs also affect the forecast. Cases without sufficient history display a rough estimate, the available evidence and its basis.

## Source data

The bundled sample provides invented apartments, guests, reservations, conversations, work schedules and smart locks. The staff view can show existing work-plan entries for the selected booking. The pack is read-only. Supply a directory in the same pack format through `ARBIO_PACK_DIR` to use your own reference data. [Arbio source repository](https://github.com/arbiogroup/arbio-bbh-2026)

## External ticket connector

The default connector creates work in Arbio’s own field queues. Crew acceptance, visit windows and completion come from crew actions. Setting `PILOT_SIMULATED_JOBS=1` explicitly enables the separate simulator. Its normal ETA is 20 minutes. For a short demonstration set `PILOT_SIMULATED_DELAY_SECONDS=10` **before starting the server**. The guest and team views label updates from this mode. An ETA is a scheduled time. A later work report is separate from the guest’s confirmation.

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
| `PILOT_MAIN_EVENT_DB` | Path to the main SQLite event database on this host. Integrated mode checks it before opening a case or dispatching a new job. If the booking already has a main case, staff continue in the main inbox. In integrated mode the default is `DATA_DIR/events.sqlite` (normally `var/events.sqlite`). If main intake opens a case later, the pilot desk links to the authoritative case, stops guest updates and requests cancellation of known external jobs. If the connector lost the initial acknowledgement, staff get a reconciliation task. The isolated demo uses its own SQLite file. With a ClickHouse main event store, use standalone mode on a separate intake. Integrated SQLite mode stops dispatch if it cannot read the authoritative store. |
| `PILOT_SHARE_BASE_URL` | A different public origin generates integrated guest links under `/pilot/g/`. The standalone origin uses `/g/`. Both serve technician links under `/t/`. |
| `PILOT_LOGIN_PROXY_KEY` | Local processes share the pilot’s generated private `login-proxy-key` in `PILOT_DATA_DIR`. Set this variable to the same independent random secret (at least 32 characters) when the pilot and main or Vite proxy run on separate hosts or cannot share that directory. A proxy login requires a valid signed socket peer. Clients sharing the same first-hop IP address share a rate limit. |
| `PILOT_TURN_URLS`, `PILOT_TURN_SECRET` | Comma-separated TURN URLs and a TURN REST shared secret for WebRTC calls. Clients receive short-lived credentials. When TURN is unconfigured, the main booking page and staff case page carry two-way audio over the desk’s existing HTTPS connection after both participants join. |
| `PILOT_MEDIA_RETENTION_DAYS` | Days after all related cases resolve before media is retired. The default is 30. Zero disables new scheduled retirements. Pending deletions retry after a restart. |
| `PILOT_DATA_DIR` | Persistent, service-owned directory for SQLite, evidence and local credentials. Defaults to `var/pilot`. |

Run `npm run test:pilot` for the operational flow tests. The standalone `npm run demo:voice` still opens the smaller, in-memory voice demonstration.

## WLAN-Ferndiagnose

Meldet ein Gast einen WLAN-Ausfall, bekommt er einen kurzen Verbindungstest. Ein erfolgloser Versuch im Chat oder über die Antwortschaltfläche eröffnet einen Fernprüfauftrag bei Central Ops. Ein bereits erfolglos durchgeführter Versuch kann direkt zur Diagnose führen. Eine bestätigte Wiederherstellung schließt den Auftrag. Ein positives Messergebnis allein lässt ihn offen.

Der Auftrag zeigt die Zahl weiterer betroffener Aufenthalte im Gebäude oder PLZ-Gebiet in 24 Stunden und sieben Tagen. Die öffentliche Suche liest datierte regionale Presseberichte über Google News und die Tagesschau-Suche. Sie braucht keinen API-Schlüssel und berücksichtigt alle Anbieter. Mit `FEATURE_EXTERNAL_LOOKUP=1` und `TAVILY_API_KEY` durchsucht der Agent zusätzlich das Web. `WIFI_PUBLIC_LOOKUP=0` schaltet die öffentliche WLAN-Suche aus. Eine regionale Meldung ist ein Hinweis. Die Ursache am Anschluss bleibt offen, bis es dafür eigene Belege gibt.

**Tickets bearbeiten.** Ohne externen Connector landen WLAN-Aufträge dauerhaft im Arbio-Pilot. Das zentrale Serviceteam öffnet den Fall im Posteingang und klickt auf „WLAN-Ticket übernehmen“. Der Fall zeigt die zuständige Sitzung. „Gast um Bestätigung bitten“ setzt den Auftrag auf „Bestätigung ausstehend“. Meldet der Gast weiterhin einen Ausfall, erscheint derselbe Auftrag wieder als offen. Neue Prüfungen aktualisieren das Ticket alle 30 Minuten. Bei konfiguriertem externen Connector werden neue WLAN-Aufträge wie bisher mit diesem System synchronisiert.

**Optionalen Messpunkt koppeln.** Auf dem Arbio-Server erzeugt dieser Befehl ein eigenes Gerätepaket. Die Wohnungs-ID steht im Buchungsverzeichnis. Die Serveradresse muss vom Gäste-WLAN erreichbar sein.

```sh
npm run wifi:pair -- --unit unt-DEINE_WOHNUNGS_ID --server https://arbio.example.org --out ./var/probe-bundles
```

Ersetze beide Platzhalter vor dem Aufruf. Hauptanwendung, Pilot und Kopplungsbefehl verwenden dasselbe private `WIFI_STATE_DIR` (Vorgabe `DATA_DIR/wifi` oder `var/wifi`). Übertrage das erzeugte Paket auf ein verwaltetes Gerät im WLAN der Wohnung. Der Agent empfängt alle 60 Sekunden einen DNS- und einen HTTPS-Test. Nach drei Minuten ohne frische Messung zeigt das Ticket „Messpunkt nicht erreichbar“. Eine Totalunterbrechung und ein abgeschaltetes Gerät lassen sich dann aus der Ferne nicht unterscheiden.

Auf einem Gerät mit Node 24 oder neuer startet `node --env-file=probe.env wifi-probe.mjs` den Messpunkt im Vordergrund. Für einen Linux-Dauerbetrieb führe im übertragenen Paket aus:

```sh
sudo install -d -o root -g root -m 0755 /opt/arbio-wifi
sudo install -o root -g root -m 0644 wifi-probe.mjs /opt/arbio-wifi/
sudo install -o root -g root -m 0600 probe.env /opt/arbio-wifi/
sudo install -o root -g root -m 0644 wifi-probe.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now wifi-probe.service
```

Der Dienst braucht Node im Systempfad und eine synchronisierte Uhr. Das Gerät verbindet sich ausgehend per HTTPS. Zum Ersetzen eines Geräts erzeugt derselbe Kopplungsbefehl mit `--replace` einen neuen Schlüssel und verwirft alte Messwerte. `npm run wifi:pair -- --unit WOHNUNGS_ID --revoke` sperrt den Schlüssel.

Bereits eingerichtete Messpunkte mit einem verwalteten HTTPS-Zugang auf `/health` können weiterhin über `WIFI_PROBES` abgefragt werden. Beispiel mit Platzhaltern:

```json
{"unt-<Wohnungs-ID>":{"url":"https://messpunkt.example.org/health","token":"<eigenes-Token-dieser-Wohnung>"}}
```

**Kamera.** Bei konfigurierter Gemini-Bildanalyse kann der Gast im Pilot ein Routerfoto zur Auswertung senden oder ein Standbild aus der Kameraprüfung mitsenden. Die Hauptanwendung unterstützt außerdem die bestehende Live-Inspektion mit `FEATURE_LIVE_INSPECTION=1`. Erkennbare Leuchten werden erklärt. Bleibt das Bild unklar, kann der Gast den Ablauf ohne weitere Aufnahme fortsetzen.
