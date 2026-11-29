# Arbio Repository — Complete Cumulative QA, Security, Stubs & UI/UX Audit

> **Audit scope & revision note (2026-11-29):** Strictly read-only cumulative audit across Rounds 1–3 + 4 live Playwright browser verification passes (80+ views at `1440×900`, `390×844`, dark mode, DE & EN, and dual-operator sessions). Conducted as `main` evolved from `ad89dac` → `0df90d0` (PRs `#47`/`#48`) → `85ece64` (PRs `#49`–`#56` merged; PR `#57` open), plus inspection of the uncommitted `TicketSymbol` working-tree changes. All live tests ran on isolated ephemeral ports with temporary data directories and blanked provider keys.

## Recorded Product Decisions (2026-11-29)

1. **STT policy — always use `GRADIUM_API_KEY`:** [dictation.ts](../src/server/http/dictation.ts#L26), [contact-calls/index.ts](../src/server/contact-calls/index.ts#L163), [call-draft.ts](../src/server/ticketing/call-draft.ts#L405), and [phone-handoff/browser.ts](../src/server/phone-handoff/browser.ts#L79) must use Gradium STT (`GRADIUM_API_KEY` / `adapters.speechToText`) whenever configured rather than being gated solely on local `whisper-cli`.
2. **`TicketSymbol` polish — must be fixed before merge:** Fix `classifyTicketSymbol` precedence (`Reinigungspartner` matching broom before `Warmwasser`/`Heizung`), eliminate `503` console spam when Gemini image generation is off, fix `Cache-Control: private, no-store` defeating `?v=`, and add dark-mode-friendly symbol tile styling (instead of hardcoded `#F6F4F0`).
3. **Remaining PR `#48` Service Desk polish — bundle into a single follow-up PR:** Dark-mode `LiveDeskCoach` and ticket status pills, 64-char SHA-256 staff hashes in `Verlauf`, raw `bld-`/`unt-` IDs in Analytics, and 7 guest-facing formal `"Sie"` strings.

---

## 0. Delta Check: What PR `#48` (`0df90d0`) Fixed vs Still Open

| Item from Round 1 | Status on `origin/main` (`85ece64`) | Verification |
| --- | --- | --- |
| Text-only staff takeover handback button (`StaffCasePage`) | **Fixed in PR `#48`** | Verified live (`returnBtnVisibleAfterTakeover: 1`, `takeBtnRestoredAfterReturn: 1` via `view.canReturnChat`). |
| Staff mobile (`390px`) horizontal overflows (`677–710px`) | **Fixed in PR `#48`** | Verified live (`overflowPx: 0` across `/`, `/staff`, `/staff/tickets`, `/staff/case/:id`). |
| `RoleHome` (`/`) dark-mode contrast & unloaded font on staff | **Fixed in PR `#48`** | Self-hosted `DM Sans` loads cleanly; redesigned `/` renders cleanly in light & dark mode. *(Note: `pilot.css`, `handover.css`, `practice.css` still reference unloaded `Bricolage Grotesque`.)* |
| 14-line bold SOP walls on `/staff/tickets` list | **Partially fixed** | Clamped to 2 lines in queue rows (`ticket-workspace.css`), **but** still expands to 8-line SOP paragraphs in the Ticket Drawer and repeats inside `"Nächster Schritt"`, truncating the actual question before it can be read. |
| 64-char SHA-256 staff hash in `Verlauf` & raw `bld-`/`unt-` IDs in Analytics | **Still present** | Verified live on `0df90d0` (`StaffCasePage`, `AnalyticsPage`). |
| `LiveDeskCoach` white-on-white dark mode, 3-language Italian S14, `TicketDesk` multi-case redaction, formal `"Sie"`, wall-clock token expiry, `DEMO_MODE=0` Verify | **Still present** | Verified against `origin/main`. |
| **Uncommitted `TicketSymbol` feature** | **Partially polished, 4 issues still open** | Recent local iteration fixed `"error code"` false lock hits, moved `washer` above `cleaning`, added prewarm & pre-truncation redaction, **but** `cleaning` still precedes `heating`/`water` (giving hot-water outages a broom icon), dark mode tiles stay `#F6F4F0`, `503` spams on offline/no-key boots, and `Cache-Control: private, no-store` defeats `?v=`. |

---

## 1. Test & Live Verification Summary

| Suite / Check | Result | Notes |
| --- | --- | --- |
| `npm run typecheck`, `typecheck:web`, `live`, `sim` | **Pass** | Clean under Node `v24.17.0` |
| `npm run audit` (root, `live/`, `sim/`) | **Pass** | 0 vulnerabilities across all 3 lockfiles |
| Web Vitest (`web/vite.config.ts`) | **17/17 files (189 tests) Pass** | Includes untracked `staff-voice-nav` adapter tests |
| `live/` tests | **160/160 Pass** | — |
| `sim/` tests | **35/35 Pass** | — |
| Untracked `tests/staff-voice-nav/` | **4/4 files (38 tests) Pass** | — |
| Root Vitest (`npx vitest run`) | **313 pass, 5 fail (20 tests), 1 skipped** (`7,461/7,534`) | All 5 failing suites (`crew/visit-routes`, `pilot/live`, `pilot/media`, `pilot/realtime-routes`, `pilot/wifi-flow`) returned HTTP `503` because `ffmpeg`/`ffprobe` are missing from `PATH` on the test host. |
| Live Playwright E2E (Phases 1–4) | **80+ views audited** (`1440×900`, `390×844`, dark mode, DE & EN, second operator session) | Covered Main (pre- and post-PR `#48`), Pilot full E2E, Practice Call, Crew Portal + Visit Media, Live Inspection consent + `/dev/staff`, Sim Replayer, and untracked `staff-voice-nav`. |

### Host & Packaging Pitfalls
- **Missing native binaries on default `PATH`:** Repo requires Node `>=24` (default shell had `v22.17.0`), `ffmpeg`/`ffprobe` are missing from `PATH` (breaking photo/video sanitization and repair visual frame sampling with `503` / silent `unavailable`), and `var/pilot-realtime-vision` must be built with `npm run pilot:build-vision`.
- **macOS-only hard lock on frame privacy screening:** [realtime-privacy.ts](../src/server/pilot/realtime-privacy.ts#L14) rejects every frame when `process.platform !== 'darwin'` or `var/pilot-realtime-vision` is unbuilt — silently disabling Crew repair visual analysis and Pilot single-still/live vision screening on Linux/Docker servers and unbuilt macOS checkouts. Even when compiled on macOS, [realtime-privacy.swift](../src/server/pilot/realtime-privacy.swift#L7-L50) holds any image containing a barcode/QR sticker (nearly every router/boiler), a craftsman's upper body/shoulder, any brand outside 8 hardcoded names (rejecting FRITZ!Box, Telekom, Vodafone, Miele, Siemens, Nuki, Grohe, Junkers, etc.), or any text line with `>3` digits (e.g. `FRITZ!Box 7590`, 4-digit fault codes).
- **`@mediapipe/tasks-vision` packaging trap:** Installed only in `live/node_modules/` (not root `node_modules/`), so [assets.ts](../live/src/assets.ts#L63) returns `null` and silently disables hand tracking if `live/node_modules` is omitted from deployment.
- **Stale `web/dist` & halted CI:** Running `npm start` / `npm run tickets` without rebuilding `web/dist` silently serves outdated frontend code; GitHub Actions CI remains halted on the account billing limit ([STATUS.md](./STATUS.md#L21)).

---

## 2. Critical Bugs, Security & Privacy Leaks

### P0 — Active Breakages, Data/PII Leaks & Hard Disconnections

#### A. Live Inspection (`live/`) & Gemini Realtime
1. **Gemini Live sessions disconnect after 2 minutes of video (missing compression, resumption & `goAway`):**
   - [conversation.ts](../live/src/brain/conversation.ts#L36-L47), [realtime-provider.ts](../src/server/pilot/realtime-provider.ts#L118-L170)
   - Neither sets `contextWindowCompression: { slidingWindow: {} }` nor `sessionResumption`, and neither handles `goAway`. Per [verify-gemini.json](./research/verify-gemini.json#L108) (G6b), `gemini-3.8-live` audio+video sessions terminate hard at **2 minutes** without compression (audio-only at 15 min) and drop around 10 min without resumption.
   - `realtime-provider.ts:124` omits `Behavior` on `request_human`, while `conversation.ts:48-53` declares a `highlight` tool asking `gemini-3.8-live` for normalized `box: {x, y, w, h}` despite no documented spatial output on the Live API ([verify-gemini.json](./research/verify-gemini.json#L123)).
2. **Frozen-frame pointer/circle capture is 100% broken (`frozenImg.hidden` is always `true`):**
   - [index.html](../live/client/index.html#L64), [view.js](../live/client/view.js#L53-L56), [media.js](../live/client/media.js#L279)
   - `<img id="frozen" hidden>` is never unhidden when `frozen.src = hl.frozenUrl` is assigned, so `const useFrozen = !!(frozenImg && !frozenImg.hidden && frozenImg.naturalWidth)` is **always `false`**. Tapping or circling on a frozen highlight composites the guest's frozen-frame coordinates onto the **live** `<video>` frame instead and sends that mismatched JPEG to Gemini. `view.js` also leaves a dangling revoked `blob:` `src` after camera stop/expiry.
3. **Composed Gemini brain bypasses `redactGuest()` on ALL assistant tool outputs (camera PII leak):**
   - [session.ts](../live/src/session.ts#L939-L975) (contrast native Live at [session.ts](../live/src/session.ts#L724-L728))
   - Tool calls from the composed Gemini brain go directly to `this.apply()` without `this.redactGuest()`. Anything Gemini reads off camera frames (door codes, phone numbers, emails, names) is spoken via `say`, written to `report_fact`/`summary`/`highlight.label`, sent to the client, and persisted unredacted via `sink.completed()`.
4. **Silent `stubJoiner` fallback permanently mutes/blinds guests if `vendor/vonage-joiner.js` fails to load:**
   - [room.js](../live/client/room.js#L12-L55), [app.js](../live/client/app.js#L164-L229)
   - Any dynamic import error caches no-op `stubJoiner`; `app.js` still sets `room = joined; store.set({ inRoom: true })`, which disables WebSocket mic audio (`if (!sending || !conn || room) return`) with zero error or fallback.

#### B. Core Knowledge, Playbooks & Policy
5. **Confirmed staff knowledge is permanently shadowed by stale `unit_data`:**
   - [lookup.ts](../src/core/knowledge/lookup.ts#L37-L50), [answers.ts](../src/core/knowledge/answers.ts#L108)
   - `lookupAttribute()` returns `directory.getUnit(unitId)?.attributes[attributeKey]` **before** consulting `world.knowledge`. If a seed/directory unit attribute is wrong and staff saves a `confirmed` correction, the system ignores staff's confirmed correction forever and `waitingCases()` never propagates it to other open cases.
6. **Every bathroom & kitchen tap repair in the portfolio is blocked on missing attributes (`0/10` units):**
   - [tap.ts](../data/seed/playbooks/tap.ts#L212-L234), [dispatch.ts](../src/core/reconciler/dispatch.ts#L71-L75)
   - `repair_tap_bathroom` and `repair_tap_kitchen` set `blockOnMissingEquipment: true` for `equipment.{bathroom,kitchen}_tap.{brand,model}`, which exist on **0/10 units** in `units.json`, blocking dispatch on every tap ticket until staff manually answers two back-office questions.
7. **Broken appliance slugs & unpopulated `selfHelp` keys flood the inbox and kill playbook rules:**
   - [appliance.ts](../data/seed/playbooks/appliance.ts#L71-L76), [appliance.ts](../data/seed/playbooks/appliance.ts#L403-L405), [questions.ts](../src/core/reconciler/questions.ts#L335-L367): uses `coffee_machine` (dataset has `nespresso_machine`) and passes `other_device` / `other_device_with_error` into `equipmentOf()`, generating bogus keys like `equipment.other_device_with_error.brand` and spamming 4 nonsense back-office questions per ticket.
   - **6 `selfHelp` `requiresAttributes` keys are 0/10 in `data/arbio-pack`** (`heating.thermostat.location`, `location.directions`, `luggage.nearby`, `area.cafe_tip`, `parking.nearby`, `laundry.nearby_laundromat`), turning self-help moves into back-office questions — 3 of them missing from `KNOWLEDGE_QUESTION` ([messages.ts](../src/core/decision/messages.ts#L259-L267)) so staff see raw keys (`Was ist für „location.directions“ hinterlegt?`). Live boot confirms `parking.nearby` and `laundry.nearby_laundromat` flood the inbox immediately.
   - **Dead playbook rules:** `early_checkin.grant_early_checkin` ([early-checkin.ts](../data/seed/playbooks/early-checkin.ts#L171-L183)) is gated on `early_checkin.fee_rule` (0/10, never asked); 4 `parking` rules depend on stubbed `parking.booked`/`parking.paid`; **7 staff-answered `reservation` facts** (`double_booking.move_needed`, `stay_extension.same_unit_available`, `compensation_claim.problem_confirmed`, etc.) can **never** be asserted by back-office answers because [answers.ts](../src/core/knowledge/answers.ts#L84-L85) only matches `spec.attributeKey`.
8. **Zero affected/remaining nights silently clamped up to 1 full night refund + unclipped approval/precedent drift + unenforced 2FA:**
   - [compensation.ts](../src/core/policy/compensation.ts#L85-L88): `Math.min(Math.max(nights, 1), reservationNights)` clamps `0` nights (e.g., checkout day or `<12h` left in [lookup.ts](../src/core/decision/reactions/lookup.ts#L70-L73)) to `1`, granting a full-night refund.
   - [execute-office.ts](../src/core/decision/execute-office.ts#L297-L317), [answers.ts](../src/core/knowledge/answers.ts#L207-L214): ignores `verdict.clippedTo`, asking staff to approve (and storing as future precedent) the **unclipped** amount while execution silently clips it.
   - [money.ts](../src/core/policy/money.ts#L192-L250), [execute-office.ts](../src/core/decision/execute-office.ts#L220): `staffSecondFactorAbove` (`€300`) is stripped and **never enforced**.

#### C. WhatsApp, Phone Handoff, Crew & Redaction
9. **Crew job redaction completely bypassed when `caseIds` is empty (and other guests' PII + shield bypass in core redactor):**
   - [routes.ts](../src/server/crew/routes.ts#L119-L125): `t.caseIds.reduce(...)` executes zero times when `t.caseIds` is `[]` (unit/building tickets without a linked case), sending raw unredacted `title`/`brief.problem` to contractors (skipping even `redactor.generic` and `replacePeople`).
   - [redactor.ts](../src/server/security/redactor.ts#L143-L185), [patterns.ts](../src/server/security/patterns.ts#L125-L128): `reservationRules()` does not redact *other* guests in the directory (e.g., double-booking / prior-guest names in notes), and any uncatalogued 4–8 digit secret/OTP/code prefixed with `"error "` / `"fehler "` or followed by `" EUR"` triggers the shield regex and passes unredacted to the LLM.
10. **Simulated demo clock breaks ALL real Vonage voice webhooks in `DEMO_MODE=1` (HTTP 401):**
    - [phone-handoff/index.ts](../src/server/phone-handoff/index.ts#L187), [provider.ts](../src/server/phone-handoff/provider.ts#L109), [agent-room.ts](../src/server/phone-handoff/agent-room.ts#L93-L551), [browser.ts](../src/server/phone-handoff/browser.ts#L114-L390)
    - `phone-handoff` passes `deps.clock.now()` (pinned to Nov 28 snapshot) into `validWebhook` (`|now/1000 - iat| <= 300`), rejecting every live Vonage voice webhook with `401`. Meanwhile `agent-room.ts` uses wall-clock `Date.now()` while `browser.ts` uses `deps.clock.now()` against the same SQLite call rows.
11. **WhatsApp sandbox Basic-auth media downloads always 401 + infinite unredacted retry queue:**
    - [media.ts](../src/server/whatsapp/media.ts#L93-L115), [provider.ts](../src/server/whatsapp/provider.ts#L30-L90), [store.ts](../src/server/whatsapp/store.ts#L120-L135), [channel.ts](../src/server/whatsapp/channel.ts#L895-L907)
    - Sandbox config supports Basic auth (`apiKey + apiSecret` without `applicationId`), but `createWhatsAppMediaReader` sends only RSA JWTs (omitting `Authorization` in sandbox → `401`) and classifies `401`/`403` as `retry`. With zero max-attempt cap or TTL, failed rows retain raw unredacted JSON in SQLite forever, retry every 60s forever, and can starve the `LIMIT 16` inbox queue.
12. **Wall-clock guest token expiry time-bomb against Nov 28 snapshot (`DEMO_MODE=1`):**
    - [index.ts](../src/server/index.ts#L216-L231), [tokens.ts](../src/server/security/tokens.ts#L73-L77): `createTokenService` and `fixtureVerifyHandset` use `systemClock` instead of demo `clock`; active demo stays expire into immediate `401`/`409` errors starting Nov 29 through Dec 5.
13. **Real Vonage Verify SMS broken whenever `DEMO_MODE=0`:**
    - [index.ts](../src/server/index.ts#L227-L244): `handset` is `undefined` outside demo mode, yet `verificationRecipient: (id) => handset?.recipient(id)` is still injected, breaking all real OTPs with `unavailable`.
14. **`PilotMount` hijacks `"Open main case ↗"` (`/staff/case/:id`) to `/pilot/staff/case/:id` (404)** and new-tab pilot `/staff/:id` links also 404 ([PilotMount.tsx](../web/src/app/PilotMount.tsx#L161-L175)).
15. **Web Live Inspection unreachable when `ARBIO_WHATSAPP=0`** ([engine.ts](../src/server/engine/engine.ts#L77) advertises it, [guest.ts](../src/server/http/guest.ts#L408-L422) returns `503`); **conflicting live gates** disable WhatsApp AI voice when `LIVE_ROOM=vonage` ([index.ts](../src/server/index.ts#L166)) or omit `/voice/whatsapp/media` when `FEATURE_LIVE_INSPECTION=0` ([index.ts](../src/server/index.ts#L465-L480)).

---

### P1 — High-Impact Reliability, Privacy, Adapter & Logic Bugs

- **EXIF/COM metadata NOT stripped on `live/` frames, `point` frames, or `onStill` photos** (and JPEG magic bytes unvalidated on `frame`/`point`): [session.ts](../live/src/session.ts#L371-L381), [:819-838](../live/src/session.ts#L819-L838), [:1326-1350](../live/src/session.ts#L1326-L1350).
- **55-day Gemini retention leak in Pilot:** [perception-bridge.ts](../src/server/pilot/perception-bridge.ts#L27-L35) calls `:generateContent` without `store: false` ([verify-gemini.json](./research/verify-gemini.json#L185)).
- **Stale `locateBox` highlights & surviving `point` events in `live/`:** [gemini.ts](../live/src/brain/gemini.ts#L439) ignores the turn `AbortSignal`; [session.ts](../live/src/session.ts#L908) short-circuits `!visual` so stale highlights bypass `visualEpoch` and `listenOnly`; `cancelVisualTurn()` ([session.ts](../live/src/session.ts#L1450)) leaves queued `point` events alive after `cameraOff`; [app.js](../live/client/app.js#L389-L399) doesn't re-check `camera.on` after async blob encode.
- **Hand-tracking & compositor defects still on `main`:** [gesture.js](../live/client/gesture.js#L110-L117) misclassifies a closed fist as `'pinch'`; [compositor.js](../live/client/compositor.js#L323-L359) places Zoom Loupe on top of `#pip` and leaks `captureStream(30)` tracks on `stop()`; [ws.ts](../live/src/ws.ts#L33-L39) mutates private `ws._receiver._maxPayload`; [privacy.ts](../live/src/privacy.ts#L22) misses 3–8 digit codes split across two utterances.
- **Partner adapter bugs:**
  - **Tavily unhandled rejection on timeout:** [lookup.ts](../src/adapters/tavily/lookup.ts#L142-L148) races `work` without `.catch(() => {})` or `AbortSignal`.
  - **Vonage Video unbounded download & no-op `renew()`:** [vonage-video/index.ts](../src/adapters/vonage-video/index.ts#L341) downloads `a.url` with no timeout, no `redirect: 'error'`, up to 500 MB in RAM; [vonage-joiner.js](../src/adapters/vonage-video/browser/vonage-joiner.js#L188-L190) `renew()` is an empty no-op; `@vonage/server-sdk` leaks keys/headers under `DEBUG=vonage:*`.
  - **Gradium divergence & OOM risk:** [guest-speech.ts](../src/adapters/gradium/guest-speech.ts#L10-L159) hardcodes `https://eu.api.gradium.ai/api/speech/` (ignoring `config.baseUrl`/path overrides), omits `delay_in_frames`, and refuses Gradium STT unless normalized PCM matches `clearedPcmSha256`; voice IDs differ between `live/src/voice/gradium.ts` and `src/adapters/gradium/constants.ts`; [http.ts](../src/adapters/gradium/http.ts#L70-L78) buffers entire `arrayBuffer()` before checking `maxBytes`; [stt-stream.ts](../src/adapters/gradium/stt-stream.ts#L160) & [live/src/voice/gradium.ts](../live/src/voice/gradium.ts#L68) omit `followRedirects: false` & `maxPayload` (and `gradium.ts:112` leaks its reconnect timer).
  - **ClickHouse PII scrubber gap:** [rows.ts](../src/adapters/clickhouse/rows.ts#L27-L100) only detects contiguous `+\d{7,15}`, letting formatted/local phones (`+49 170 1234567`, `0170-1234567`) through `cleanText()`.
- **Local-Whisper-only STT cliff across 4 staff voice features (ignores `GRADIUM_API_KEY`):**
  - [dictation.ts](../src/server/http/dictation.ts#L26), [contact-calls/index.ts](../src/server/contact-calls/index.ts#L163), [call-draft.ts](../src/server/ticketing/call-draft.ts#L405), and [phone-handoff/browser.ts](../src/server/phone-handoff/browser.ts#L79) require `LOCAL_WHISPER_MODEL` (`whisper-cli`) and silently disable/503 transcription even when `GRADIUM_API_KEY` is configured.
  - Also in [contact-calls/provider.ts](../src/server/contact-calls/provider.ts#L144): `z.tuple([channel, channel])` + `sentence.min(1)` crashes transcript parsing if Vonage ever emits a single-channel or empty-sentence payload.
- **WhatsApp / Phone Handoff / Crew bugs:**
  - **Guest code masking corrupts ~1.25% of `START <invite>` and video-request tokens** containing 4+ consecutive digits: [guest-answer-turn.ts](../src/server/whatsapp/guest-answer-turn.ts#L12), [channel.ts](../src/server/whatsapp/channel.ts#L216-L250).
  - **HTTP 500 on concurrent guest hangup:** [browser.ts](../src/server/phone-handoff/browser.ts#L505-L510) throws unhandled `CallConflict` (no `onError` handler).
  - **Webhook/auth/DB gaps:** `/api/phone/:call/whisper` ([phone-handoff/index.ts](../src/server/phone-handoff/index.ts#L772-L775)) skips Vonage JWT and passes HMAC grant in NCCO query string; `:1144-1148` skips `validCase(s)` on failed transcript; [vonage/webhook.ts](../src/adapters/vonage/webhook.ts#L102-L119) omits `iss`/`api_key`/`application_id`/`jti`; [agent-room.ts](../src/server/phone-handoff/agent-room.ts#L411-L513) bypasses `staffGrant` rate limiting; [whatsapp/store.ts](../src/server/whatsapp/store.ts#L33) opens SQLite with 0 ms busy timeout; [crew/routes.ts](../src/server/crew/routes.ts#L38-L67) leaks a 15s `setInterval`, engine subscriber, and non-WAL unclosed `crew/access.sqlite`; [crew/store.ts](../src/server/crew/store.ts#L10) defaults Web Push VAPID subject to the GitHub repo URL.
  - **PhoneHandoff API/UI mismatches:** [browser.ts](../src/server/phone-handoff/browser.ts#L442) returns `['filed', ...ids]` vs PSTN `ids` ([PhoneHandoff.tsx](../web/src/voice/PhoneHandoff.tsx#L26)); callback dial-out failure returns HTTP `200 { staffCode }` ([phone-handoff/index.ts](../src/server/phone-handoff/index.ts#L654-L664)); [desk.ts](../src/server/ticketing/desk.ts#L138) sends English-only cancellation notices to German/Polish/Russian/Romanian contractors.
- **Core state, reconciler & proactive bugs:**
  - **Outage recovery fails to clear `repair.expected_fix`:** [external.ts](../src/core/decision/reactions/external.ts#L188-L213) emits `value: null` with `provenance: 'inferred'`, which `forgetsKnown()` ([case-events.ts](../src/core/state/case-events.ts#L150-L156)) silently drops, leaving `repair.expected_fix = 'not_today'` stuck after the outage ends.
  - **Unkept promises falsely resolved:** [detect-promises.ts](../src/core/proactive/detect-promises.ts#L9-L19) treats *any* non-`holding` agent message (including `importIntro` or clarifying questions) as staff follow-up.
  - **Orphaned proactive issues & missed cleaning overlaps:** [proactive/react.ts](../src/core/proactive/react.ts#L171-L251) leaves `<10 min` unclassified cases permanently stuck in `world.issues` if never classified; [detect-cleaning.ts](../src/core/proactive/detect-cleaning.ts#L75) misses overlaps where `next.checkIn < departing.checkOut`.
  - **Duplicate building tickets after merge:** [ticket-events.ts](../src/core/state/ticket-events.ts#L233) upgrades `survivor.scope` to `building` without updating `dedupeKey`, and [incidents.ts](../src/core/reconciler/incidents.ts#L38) skips `withinHours` once a survivor exists.
  - **State fold / race / time bugs:** [reactions/questions.ts](../src/core/decision/reactions/questions.ts#L101) same-ms duplicate re-trigger; [case-events.ts](../src/core/state/case-events.ts#L510-L530) allows `compensation.decided`/`offered` to overwrite `'accepted'` grants; [heating-notice.ts](../src/core/decision/reactions/heating-notice.ts#L27-L31) inspects only the last guest turn; [reconciler/tick.ts](../src/core/reconciler/tick.ts#L135) adds fixed `24h` across DST; [tokens.ts](../src/server/security/tokens.ts#L66-L126) leaks unbounded RAM guest token maps and caches plaintext tokens that desync from durable SQLite `guestLinks`.
- **Wi-Fi public outage lookup is Germany-only:** [public-reports.ts](../src/server/wifi/public-reports.ts#L96-L109) hardcodes Google News `hl=de&gl=DE` and `tagesschau.de` with German query terms.
- **Additional server & frontend reliability bugs:**
  - **Pilot proxies strip voice-handover security headers:** [pilot-proxy.ts](../src/server/http/pilot-proxy.ts#L54-L75) & [pilotProxyRules.ts](../web/src/app/pilotProxyRules.ts#L22-L43) strip `x-call-owner`, `x-transcription-revision`, `x-turn-capture-from`, `x-turn-capture-until`, bypassing the cross-tab mic guard.
  - **Multi-unit ticket notes redacted with only `caseIds[0]`:** [desk.ts](../src/server/ticketing/desk.ts#L119-L133).
  - **Crew arrival ETAs ignore web-only guests:** [arrival.ts](../src/server/crew/arrival.ts#L44).
  - **`arbio-desk.mjs` `.env` collision & `arbio-workload-demo.ts` env leakage:** [arbio-desk.mjs](../scripts/arbio-desk.mjs#L9) inherits `DATA_DIR=./var` and `PORT=8787`; [arbio-pilot.ts](../scripts/arbio-pilot.ts#L130) defaults `WIFI_PUBLIC_LOOKUP` ON; [arbio-workload-demo.ts](../scripts/arbio-workload-demo.ts#L225-L241) leaks `PILOT_REALTIME_GEMINI_API_KEY`, `TAVILY_API_KEY`, `WIFI_PUBLIC_LOOKUP`, `ARBIO_WHATSAPP`.
  - **Demo reset / Day Replayer race:** `POST /api/dev/reset` ([dev.ts](../src/server/http/dev.ts#L97-L102)) bypasses `sim/routes.ts` lock & `delivered` map and skips clearing auxiliary SQLite DBs; [sim/src/engine.ts](../sim/src/engine.ts#L115) `setInterval` stacks ticks past `pause()`/`asking`.
  - **Missing timeouts/limits/predicates & UI crashes:** [pilot-proxy.ts](../src/server/http/pilot-proxy.ts#L297) (no non-camera timeout); [pilot/app.ts](../src/server/pilot/app.ts#L622) (no `bodyLimit` on `/jobs/:ticketId/offer`); [sse.ts](../src/server/http/sse.ts#L85-L87) (stream slot leak on `writeSSE` reject); [staff.ts](../src/server/http/staff.ts#L214-L232) & [guest.ts](../src/server/http/guest.ts#L329-L355) (missing `when` predicates); [AnalyticsPage.tsx](../web/src/staff/AnalyticsPage.tsx#L38-L39) (`RangeError` on cleared date); `Escape` submits audio in [PushToTalkButton.tsx](../web/src/capture/PushToTalkButton.tsx#L48-L50) & [CallTicketPanel.tsx](../web/src/staff/components/CallTicketPanel.tsx#L58-L62); [GuestCasePage.tsx](../web/src/guest/GuestCasePage.tsx#L241) drops voice upload errors; [call-draft.ts](../src/server/ticketing/call-draft.ts#L274) returns `503` instead of falling back to `createRuleTicketDrafter()`, and serializes dictations by shared `staffId`.
- **In-progress `TicketSymbol` working-tree issues (uncommitted on top of `0df90d0`):**
  - `classifyTicketSymbol` in `web/src/staff/components/TicketSymbol.tsx` still checks `/reinig.../i` (line 80) **before** `heizung` (line 83) and `wasser`/`warmwasser` (line 89), so emergency hot-water outages mentioning `"Reinigungspartner"` still receive a **cleaning broom** icon; `ticket.team === 'central_ops'` (line 74) still turns any `central_ops` ticket into a **bed**.
  - Fires HTTP `503` per ticket on every page mount/navigation when Gemini is unconfigured (no client-side unavailability latch).
  - `src/server/ticketing/symbols.ts` sends `Cache-Control: private, no-store`, defeating `?v=` cache-busting on browser navigation.
  - Hardcoded light `#F6F4F0` tiles clash starkly on dark-mode cards and hero headers; `MODEL_DEFAULTS.image` in `src/server/config.ts` is unused by `gemini(env)`.

---

## 3. Stub Data, Silent Mock Fallbacks & Pre-Recorded / "Dubbed" Assets

| Category | Location | What Is Fake / Dubbed / Stubbed |
| --- | --- | --- |
| **25 dubbed macOS-`say` MP3s + regex state machine** | `web/src/practice/audio/S05-*.mp3`, `S09-*.mp3`, [guests.ts](../web/src/practice/guests.ts) | Practice Call (`/practice`) plays pre-rendered synthetic TTS clips driven by keyword regexes — zero live AI guest. |
| **2 pre-recorded WhatsApp handover `.ogg` clips** | [WhatsAppCallOutput.tsx](../web/src/voice/WhatsAppCallOutput.tsx) | Handover announcements are static audio files rather than dynamic context-aware TTS. |
| **Silent mock fallbacks in production paths** | [crew-language.ts](../src/server/whatsapp/crew-language.ts#L3-L143) | Silently imports and falls back to `@adapters/mock/contractor` keyword regexes (`"ok"` → `accept` 0.75, `"fertig"` → `done` 0.80) on model errors, mutating live ticket state. |
| **Mock adapters rebranded as `real: true`** | [adapters.ts](../src/server/adapters.ts#L86-L200), [c2pa.ts](../src/adapters/authenticity/c2pa.ts) | Allows mock verification when `DEMO_MODE=0`; rebrands mock services as `real: true` in `ARBIO_TICKET_DESK=1`; C2PA logs `real: true` while `@contentauth/c2pa-node` is not installed. |
| **No-op & silent-output stubs** | [system-actions.ts](../src/core/decision/system-actions.ts#L200-L201), [vonage-joiner.js](../src/adapters/vonage-video/browser/vonage-joiner.js#L188-L190), [room.js](../live/client/room.js#L12-L26) | `send_unit_info` is a complete no-op stub; Vonage Video `renew()` is an empty stub; `stubJoiner` silently no-ops audio/video on import error; [live/src/voice/mock.ts](../live/src/voice/mock.ts) & [src/adapters/mock/voice.ts](../src/adapters/mock/voice.ts) emit silent PCM/WAV and fixed scripts; [src/adapters/mock/media.ts](../src/adapters/mock/media.ts) hashes `byteLength` for fake bounding boxes. |
| **Zero-AI canned regex engines** | `LiveDeskCoach` (`desk-guidance.ts`, `copilot.ts`), `Pilot` (`intelligence.ts`), `contact-calls` (`proposal.ts`) | `LiveDeskCoach` is 100% hardcoded regex + canned replies; Pilot uses regex + canned replies (Gemini only picks 1 of 9 enum cues); [scripts/evals/run.ts](../scripts/evals/run.ts#L130-L136) is hardcoded to `@adapters/mock` (never runs against real Gemini). |
| **Unimplemented facts, fictional fallbacks & unconfirmed money rules** | [lookup.ts](../src/core/decision/reactions/lookup.ts#L137-L138), [policy.ts](../data/seed/policy.ts), [messages.ts](../src/core/decision/messages.ts) | `parking.booked` / `parking.paid` explicitly stubbed as `'nobody yet'`; `nightPhone()` falls back to fictional pack phone numbers; all Euro caps/thresholds in `data/seed/policy.ts` and playbooks are unconfirmed mentor assumptions; `/demo` and `?demo=` ship unconditionally in production builds. |

---

## 4. Open, Unmerged, Parked & Untracked Work

| Item | Location / Branch | Status & What's Missing |
| --- | --- | --- |
| **Craftsman invoice upload & cleaning structured answers** | Delegated to Codex ([PILOT-HANDOFF.md](./PILOT-HANDOFF.md#L502)) | **Not built on `main`.** [submit-action.ts](../src/server/crew/submit-action.ts#L16-L28) lacks invoice upload, invoice-vs-quote check, and structured cleaning answers. |
| **Night lockout after handover (S02)** | `origin/fix/lockout-after-handover` (`18a9b49`, parked) | **Still broken on `main`:** once `handed_over`, [menu.ts](../src/core/decision/menu.ts#L35) & [react.ts](../src/core/decision/reactions/react.ts#L90) block `send_backup_key_code`. |
| **Staff Voice Navigator** | Untracked locally (`src/server/staff-voice-nav/`, `web/src/staff-voice-nav/`, `scripts/staff-voice-nav-demo.ts`) | 58 passing tests, **0 references in tracked files**. Exposes developer label `"Arbio Back-Office · Jev-Style Voice Navigator"` and raw mock telemetry; `STAFF_NAV_DEMO_LANGUAGE=de` only translates the bottom bar while inbox stays English; `case.returned_to_agent` still discards `payload.note` ([case-events.ts](../src/core/state/case-events.ts#L429-L434)). |
| **Live gesture hardening & return-stream fixes** | Unmerged local worktrees `agy/gesture-client`, `agy/gesture-hardening`, `agy/return-stream-fixes` | Contains fixes for EXIF stripping on `point`, aborting stale `locateBox`, dropping queued `point` on camera-off, fist-as-pinch, and PiP/loupe overlap — **all still broken on `main`**. |
| **Technician close-out call & receipt OCR** | Unmerged worktree `agy/technician-closeout` | Prototype for DoD close-out calls, receipt OCR, and cost proposals in `live/`. |
| **PR `#21` Wi-Fi & security/ops leftovers** | [wifi.ts](../src/core/wifi.ts#L24-L69), [STATUS.md](./STATUS.md#L39-L111) | Room-lamp false positive; `"Nein, alles wieder gut"` read as failed; `attest-2`/`4`/`x1`; `sessions-4` (no revocation on re-login); `engine.liveRecordingsOf` unwired; context redactor without reservation; Vonage archive auto-deletion; real-model eval run; physical-device & live-provider verification (Vonage SMS/WABA/Calling, Web Push, TURN, ClickHouse, real Wi-Fi probe). |

---

## 5. Arbio Challenge Gaps (`S01–S14` & `HOW_WE_WORK.md`)

1. **Single playbook per case ([perceive-text.ts](../src/core/decision/perceive-text.ts#L251-L256)):** Multi-topic messages (`S05`, `S06`, `S14`) collapse to one playbook and drop secondary topics.
2. **Italian (`it`) broken end-to-end (`S14`):** [format.ts](../web/src/app/format.ts#L3-L10) maps `it` → `de`, [i18n.ts](../src/shared/i18n.ts#L4-L10) maps `it` → `en`, Gradium TTS lacks Italian → guest gets **3 languages simultaneously on one screen**.
3. **External messages cannot open cases (`S10`, `S13`) or assert `mould.owner_disputes_cause` (`S03`).**
4. **Post-checkout & cancelled guest links expire after 24h (`S12`, `S13`):** [tokens.ts](../src/server/security/tokens.ts#L20-L77).
5. **Hard 30% compensation cap clips valid hotel/full-night reimbursements (`S11`, `S12`):** [money.ts](../src/core/policy/money.ts#L65-L70).
6. **Per-situation blind spots:** `S02` lockout after handover blocked; `S03`/`S11`/`S13` `mould.history`, `owner.entry_conditions`, `pets.building_forbidden` never mapped in `to-reference.ts`; `S06` doesn't check competing `early_checkin`; `S07` no live availability check; `S08` no auto check-in suppression hook; `S10` zero post-checkout damage / security-deposit workflow; `S11` owner veto doesn't block dispatch ([dispatch.ts](../src/core/reconciler/dispatch.ts#L86-L101)) and `arrivalFacts` returns `[]` for `pests`; full E2E integration tests exist only for `S01`, `S03`, `S04`.
7. **Formal `"Sie"` leaks in German guest copy** (violating `"du"` rule — **7 locations**): [desk.ts](../src/server/ticketing/desk.ts#L147), [phone-handoff/browser.ts](../src/server/phone-handoff/browser.ts#L423) *(note literal match in [channel.ts](../src/server/whatsapp/channel.ts#L1004))*, [filing.ts](../src/server/phone-handoff/filing.ts#L270), and [phone-handoff/index.ts](../src/server/phone-handoff/index.ts#L795), [:826](../src/server/phone-handoff/index.ts#L826), [:841](../src/server/phone-handoff/index.ts#L841), [:896](../src/server/phone-handoff/index.ts#L896) (clashing with `"du"` right before it at `:1026`). Minor German word-order typos in [electricity.ts](../data/seed/playbooks/electricity.ts#L151) (`"benutz bitte sie nicht"`) and [water-leak.ts](../data/seed/playbooks/water-leak.ts#L183) (`"Dreh bitte es im Uhrzeigersinn"`).

---

## 6. Crude UI/UX Audit (Verified Live in Chromium — Phases 1–4)

1. **Dark-mode failures:**
   - `LiveDeskCoach` ([desk-coach.css](../web/src/voice/desk-coach.css#L1-L12)) renders unreadable white text on `#f8faf6`/`#e9f2e9`.
   - `/staff/tickets` dark mode renders stark bright-white `• offen`/`• angefragt` status pills (and hardcoded `#F6F4F0` `TicketSymbol` squares on `#242723` cards in the uncommitted symbol work).
   - Visiting `/pilot`, `/workload`, or `/t/:token` permanently injects `:root { color-scheme: light }` ([pilot.css](../web/src/pilot/pilot.css#L1-L3)) for the entire SPA session.
2. **Mixed languages, raw developer dumps & misleading copy:**
   - **64-char SHA-256 staff hash** shown as actor name in `StaffCasePage` `Verlauf`; raw `bld-`/`unt-` IDs fill [AnalyticsPage.tsx](../web/src/staff/AnalyticsPage.tsx#L116); raw English `key=value` handover dumps (`heating.status=all_cold; heating.boiler_display=error_code...`) fill `Anliegen` and `Verlauf`.
   - **`StaffCasePage` `Fakten` table mixes English labels/values with German booleans & provenance chips** on every row; `Entscheidungen` shows `1 Optionen` + English rationale; Ticket rows show English `(Front building)` / `(this stay)` / `Heating not working` inside German UI.
   - **Switching Back Office to `EN` ignores server-generated content:** 100% of ticket titles, rationales, and open questions remain German because [to-reference.ts](../data/arbio/to-reference.ts#L134) hardcodes `building.operatingLanguage = 'de'`.
   - **Giant SOP walls break scanning:** Ticket Drawer displays an 8-line SOP paragraph as the heading, and the `"Nächster Schritt"` box embeds the entire SOP title before the actual question so `-webkit-line-clamp` cuts off what staff is being asked.
   - **Contradictory guest status card & literal `[DOOR_CODE]`/`[WIFI_PASSWORD]` tokens** in guest history; [workload-api.ts](../src/server/pilot/workload-api.ts#L139-L140) labels every building incident `"Warmwasser im Gebäude prüfen"`; Crew Visit Media disables `"Nachher"` with zero explanation that `"Vor Beginn"` is required first.
3. **Unstyled prototype surfaces, console noise & navigation traps:**
   - Unstyled native controls remain on [WhatsAppAgentDesk.tsx](../web/src/voice/WhatsAppAgentDesk.tsx#L227-L383), [WhatsAppCallOutput.tsx](../web/src/voice/WhatsAppCallOutput.tsx#L104-L114), [PhoneHandoff.tsx](../web/src/voice/PhoneHandoff.tsx#L150-L289), [ReleasedCode.tsx](../web/src/guest/components/ReleasedCode.tsx#L10-L44) (empty `<h2>`, `busy={false}`), and embedded `TechnicianView` in [Portal.tsx](../web/src/crew/Portal.tsx#L194).
   - **Console error spam:** `503` per ticket card on `/api/staff/tickets/:id/symbol` whenever Gemini is unconfigured; `404` every 15s from [WhatsAppInvite.tsx](../web/src/staff/components/WhatsAppInvite.tsx#L22-L36) when WhatsApp is off; `404` on `/favicon.ico` on `/`.
   - **Dead ends & missing guards:** `/practice`, `/phone/:grant`, `live/` `#ended`/`#unavailable`, `KnowledgePage`/`AnalyticsPage` missing `onSignedOut`, single-tap unconfirmed crew `"Ablehnen"`, `StaffCasePage` ticket card `"Fall öffnen"` linking back to the current case, `sim/` `610px` mobile overflow, and Pilot `/workload` → `"← Posteingang"` stranding users in `/pilot`.

---

## 7. Master Priority Fix Order

1. **Environment & build hygiene:** Install `ffmpeg`/`ffprobe` + Node 24 on `PATH`, rebuild `web/dist`, build `var/pilot-realtime-vision` on macOS (or add a Linux-compatible fallback for `localFrameScreen`), and ship `live/node_modules` with deployments.
2. **P0 security & privacy leaks:**
   - Add `redactGuest()` to the composed Gemini brain in [live/src/session.ts](../live/src/session.ts#L939-L975) and strip EXIF/COM metadata on `frame`/`point`/`onStill`.
   - Fix empty-`caseIds` redaction bypass in [crew/routes.ts](../src/server/crew/routes.ts#L119-L125), multi-case redaction in [desk.ts](../src/server/ticketing/desk.ts#L119), `store: false` in [perception-bridge.ts](../src/server/pilot/perception-bridge.ts#L27-L35), and other-guest + shield bypasses in [redactor.ts](../src/server/security/redactor.ts#L143-L185)/[patterns.ts](../src/server/security/patterns.ts#L125-L128).
3. **P0 live-breakage & demo-day time-bombs:**
   - Fix demo wall-clock guest token expiry ([index.ts](../src/server/index.ts#L216)), `DEMO_MODE=0` real Vonage Verify ([index.ts](../src/server/index.ts#L244)), and `phone-handoff` demo-clock Vonage webhook 401s ([phone-handoff/index.ts](../src/server/phone-handoff/index.ts#L187)).
   - Add `contextWindowCompression` + `sessionResumption` + `goAway` to both Gemini Live clients (`live/src/brain/conversation.ts`, `src/server/pilot/realtime-provider.ts`), fix frozen-frame `hidden` check ([live/client/media.js](../live/client/media.js#L279)), and stop `stubJoiner` from muting guests ([live/client/room.js](../live/client/room.js#L12-L55)).
   - Fix WhatsApp sandbox media auth + bounded inbound retry queue ([whatsapp/media.ts](../src/server/whatsapp/media.ts#L93-L115), [store.ts](../src/server/whatsapp/store.ts#L120-L135)) and `PilotMount` `/staff/case/` 404 hijack.
4. **P0/P1 core engine, playbooks & policy correctness:**
   - Let confirmed `world.knowledge` override stale `directory` attributes ([knowledge/lookup.ts](../src/core/knowledge/lookup.ts#L37-L50)).
   - Fix 0/10 tap `blockOnMissingEquipment`, `appliance.ts` `coffee_machine`/`other_device` slugs, 6 missing `selfHelp` keys, 7 unassertable `reservation` facts, `0 → 1` night refund clamping ([compensation.ts](../src/core/policy/compensation.ts#L85-L88)), unclipped approval/precedent drift, `staffSecondFactorAbove`, and `repair.expected_fix` clearing on outage recovery.
5. **P1 voice/adapter unification & Service Desk + `TicketSymbol` polish:**
   - Wire Gradium STT (`GRADIUM_API_KEY` / `adapters.speechToText`) into `dictation.ts`, `contact-calls`, `call-draft.ts`, and `phone-handoff/browser.ts`; fix `guest-speech.ts` hardcoded EU URL and `crew-language.ts` silent mock fallback; merge `agy/gesture-*` & `agy/return-stream-fixes` hardening.
   - Fix `TicketSymbol` classifier precedence, `Cache-Control`, `503` spam, and dark-mode tiles; bundle PR `#48` remaining polish (`LiveDeskCoach` & status-pill dark mode, `Verlauf` SHA hashes, `Analytics` raw IDs, 7 `"Sie"` → `"du"` leaks, and Italian `S14` fallback).
