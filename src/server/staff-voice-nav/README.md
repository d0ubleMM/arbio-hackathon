# Staff voice navigator

The signed-in back office mounts `StaffVoiceDock` on the shared staff layout. Type a command in English or German, or use push-to-talk when local whisper.cpp is configured. Navigation uses one Gemini Decisions API request with parallel choice questions and no generated tokens. Demo mode provides an in-process alternative. The queue ranker blends open questions, cases, tickets, notices, incidents and automation proposals and keeps urgent safety entries visible across team filters.

## Running the back office

Start the repository server and web app as described in [SCOPE.md](../../../SCOPE.md). The API mount uses the same staff cookie and reservation redactor as the main application.

| Environment variable | Purpose |
| --- | --- |
| `GEMINI_API_KEY`, `GEMINI_MODEL_DECISION` | Optional Gemini Decisions API key and model override. The navigator uses `gemini-decision-1` by default when the key is set. Outside demo mode, commands require a configured model. |
| `LOCAL_WHISPER_MODEL`, `LOCAL_WHISPER_BIN` | Local whisper.cpp model path and optional executable path. The default executable is `whisper-cli`. |
| `GRADIUM_API_KEY`, `GRADIUM_VOICE_ID` | Optional redacted briefing playback. |
| `STAFF_PASSCODE` | Staff login credential. |
| `STAFF_VOICE_TOTP_SECRET` | Separate unpadded Base32 key for an authenticator that supplies six-digit approval codes. |

Enroll the current back-office account by generating at least 20 random bytes in a trusted secret manager and encoding them as unpadded Base32. Add the same key to the operator’s authenticator using the time-based SHA-1 profile with six digits and a 30-second step. Put the server copy in the existing secret configuration and keep the authenticator separate from the login credential. To rotate, enroll a fresh random key, update the server secret and restart the server, then remove the old authenticator entry. The current application signs staff in as one configured back-office account. The code replay record lives inside the server process. Use of a sensitive voice approval requires a configured authenticator and explicit confirmation in the dock. [TOTP specification](https://www.rfc-editor.org/rfc/rfc6238.html)

## Requests and confirmation

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/staff/voice-nav/capabilities` | Whether commands, local microphone transcription and authenticator checks are available. |
| GET | `/api/staff/voice-nav/ranked?team=<team>` | Ranked inbox rows. |
| POST | `/api/staff/voice-nav/command` | Typed JSON, multipart recording or raw audio with `x-ui-context`. |
| POST | `/api/staff/voice-nav/confirm` | Confirm or cancel a staged action. `secondFactorPasscode` carries the current authenticator code when required. |
| POST | `/api/staff/voice-nav/brief-speech` | Play a briefing through Gradium after server-side redaction. |
| POST | `/api/staff/questions/:questionId/request-quote` | Ask the named contractor for availability and terms and retain the open question. |

All mutations are previewed with their target, scope and affected case count. The preview includes the amount and total when known, and whether the answer will be stored. Voice confirmations expire after 45 seconds and belong to the exact session that staged them. The serialized engine checks the current question, case, ticket or rule before checking the code and writing. A change can require a fresh preview. Sensitive approvals and unpriced contractual commitments accept only the active authenticator code from the confirmation form. Invalid codes return 422. Within five minutes, one session can make five failed attempts and all sessions can make 25 combined. A successfully used code cannot approve a second action in that time step. The authenticator requirement applies to the voice confirmation path.

Say “Ask availability and quote first” while focused on an eligible question to stage a quote request. The same choice is available on the question card. The enquiry asks about availability and price and does not book work or give the contractor job access. A repeat request reuses an outstanding enquiry. Staff can retry an unanswered request one hour after it was sent or after a reply without verified terms. The booking stays on hold while the request is open. Staff may decline while waiting, which ends that booking request. A verified reply replaces the provisional card with its selectable slots and charges. The selected option is validated again before dispatch and still passes the existing contractor and owner-consent policy.

When staff send a message and hand the case back, or return a handed-over case with guidance, the note is stored on the case and redacted for the next eligible substantive decision. A pending guest reply, open staff question or contractor booking can keep the case waiting. The guidance remains available when the case can act again. The case still uses the ordinary playbook menu and policy.

A voice takeover from the ticket desk records the chat channel. The case detail then offers the regular hand-back action. An active call or pending call review keeps its existing desk controls. Building-management and on-call questions use the contact call panel to review the result. The writer rechecks these conditions at confirmation.

## Standalone fixture

Run `npx tsx scripts/staff-voice-nav-demo.ts` for a loopback fixture with a one-use join link and a short-lived process-specific demo session. The launcher creates a fictional demo code by default. Set `STAFF_NAV_DEMO_CODE` to supply a separate demo value, `STAFF_NAV_DEMO_PORT` to override port 8799 or `STAFF_NAV_DEMO_LANGUAGE=de` to switch language. With no local transcription model, use typed commands.

## Regression coverage

Run `npx vitest run src/server/staff-voice-nav tests/staff-voice-nav` for the server, controller and integration regressions. Run the web tests and `tests/staff-voice-nav/staff-shell.browser.mjs` for the mounted staff navigation interactions.

| Review findings | Change and coverage |
| --- | --- |
| SEC-1, SEC-7 | The shared redactor combines current and linked directory records, scrubs staff and guest context before Decisions, staff-answer restatement and Gradium, and treats display fields and option criteria as untrusted. Regression tests spy on the provider inputs. |
| SEC-2, SEC-12 | The browser uses local microphone capture without browser speech providers, and clears the six-digit authenticator input after confirmation, cancel, expiry and errors. Demo stdout excludes configured codes. |
| SEC-3, SEC-5, LOG-2–4, LOG-13 | Routing rejects stale and ambiguous targets or options. Amount checks apply to exact option costs and bundled payouts. Storage and effects match the confirmation preview. Controller and mounted tests exercise the resulting actions. |
| SEC-4, SEC-6, SEC-11, LOG-5, LOG-11, LOG-18 | Confirmation checks the session, owner, clock and target at engine admission, and protects the separate authenticator and pending action from reuse. Real-engine tests cover the queued ownership race and internal handoff notes. |
| SEC-8, SEC-9 | Demo routes use a single-use bootstrap and share CSP, no-store and cross-origin resource guards. Demo tests are collected by the root suite. |
| SEC-10, LOG-9, LOG-15 | Concurrency slots are reserved before body reads. An older command cannot supersede a newer request. Decisions timeouts race the transport and reject incomplete output. |
| LOG-1, LOG-6, LOG-8, LOG-10, LOG-12 | Browser tests exercise shared history, push-to-talk cleanup, native button activation and usable disambiguation. |
| LOG-7, LOG-14, LOG-16, LOG-17 | Offline bilingual commands, team-aware ranking and spoken grammar are covered by mock navigator and ranking tests. Mounted HTTP tests cover real contracts, writes and quote outcomes. |
