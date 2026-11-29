import { CLEAN_TINY_JPEG as JPEG } from '@adapters/gemini/media-samples'
/**
 * The HTTP layer on Arbio's real situations: the real engine, the real core modules, the seed reference and
 * playbooks and the mock adapters, driven only through app.fetch.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { asId, SIM_ROUTES } from '@core/contracts'
import type {
  CaseId,
  CoreModules,
  GuestCaseView,
  GuestHomeView,
  GuestMediaResponse,
  HttpDeps,
  ReservationId,
  SimDeps,
  SpeechToText,
  StaffCaseView,
  StaffInboxView,
} from '@core/contracts'
import { stateApi } from '@core/state'
import { ticketCreated } from '@core/state/fixtures'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { decisionApi } from '@core/decision'
import { reconcilerApi } from '@core/reconciler'
import { visibilityApi } from '@core/visibility'
import { signalsApi } from '@core/signals'
import { knowledgeApi } from '@core/knowledge'
import { proactiveApi } from '@core/proactive'
import { seedReference } from '@data/seed'
import { createMemoryAnalytics, createMemorySink, createMockMessaging } from '@adapters/mock'
import { createEngine } from '@server/engine'
import { createEngineWithIo } from '@server/engine/engine'
import { createEngineIoWith } from '@server/engine/io'
import { encodeWav } from '@adapters/gradium/audio'
import { createGradiumSpeechToText } from '@adapters/gradium/stt'
import { createLocalSpeechToText } from '@adapters/gradium/offline-stt'
import { localVoiceEmotion } from '@adapters/voice-emotion'
import { heldOutGerman, publicGermanEvaluationAudio } from '@adapters/voice-emotion/test-support'
import type { VoiceEmotionRecognizer } from '@core/contracts'
import { testDeps } from '@server/engine/test-support'
import { createRateLimiter } from '@server/security'
import { createSimRoutes, importSnapshot } from '@server/sim'
import { packEvent } from '@server/sim/test-support'
import { loadConfig } from '@server/config'
import { createApp } from './app'
import { createVoiceCallRoutes } from '../voice-handover/routes'
import { callLifecycle } from '../voice-handover/coordinator'

const S01_RESERVATION = 'rsv-3eeb36b503f1'
const S03_RESERVATION = 'rsv-02979f46a940'
const PASSCODE = 'situations-passcode-1234'

afterEach(() => vi.unstubAllGlobals())

const core: CoreModules = {
  state: stateApi,
  playbook: playbookApi,
  policy: policyApi,
  decision: decisionApi,
  reconciler: reconcilerApi,
  visibility: visibilityApi,
  signals: signalsApi,
  knowledge: knowledgeApi,
  proactive: proactiveApi,
}

async function rig(voiceEmotion?: VoiceEmotionRecognizer, guestSpeechFetch?: typeof fetch, local?: SpeechToText) {
  const base = testDeps({ core })
  const messaging = createMockMessaging({ clock: base.clock })
  const engineDeps = { ...base.deps, channels: { ...base.deps.channels, contractor: messaging } }
  if (guestSpeechFetch) {
    engineDeps.models.speechToText = createGradiumSpeechToText({ apiKey: 'fixture-gradium' }, { logger: base.logger, fetch: guestSpeechFetch })
  }
  if (voiceEmotion) {
    engineDeps.models.voiceEmotion = voiceEmotion
    engineDeps.models.localSpeechToText = local
  }
  const engine = voiceEmotion ? createEngineWithIo(engineDeps, createEngineIoWith(engineDeps, {
    mediaTools: {
      async extractAudio(input) { return { ok: true, bytes: input.bytes, mime: 'audio/wav' } },
      async stripVideo() { throw Error('Only audio is used by this fixture') },
    },
  })) : createEngine(engineDeps)
  await engine.start()
  const simDeps: SimDeps = {
    engine,
    directory: engineDeps.directory,
    clock: base.clock,
    core,
    contractorChannel: messaging,
    outbox: () => [],
    reset: async () => undefined,
    logger: base.logger,
  }
  const imported = await importSnapshot(simDeps)
  const config = loadConfig({ DEMO_MODE: '1', STAFF_PASSCODE: PASSCODE, APP_SECRET: 'a'.repeat(40), PSEUDONYM_SECRET: 'p'.repeat(40),
    ...(guestSpeechFetch && { GRADIUM_API_KEY: 'fixture-gradium' }) })
  const sink = createMemorySink()
  const tokens = engineDeps.security.tokens
  const deps: HttpDeps = {
    engine,
    core: { visibility: core.visibility, knowledge: core.knowledge },
    directory: engineDeps.directory,
    playbooks: engineDeps.playbooks,
    policyRules: engineDeps.policyRules,
    clock: base.clock,
    ids: engineDeps.ids,
    media: engineDeps.media,
    tokens,
    rateLimiter: createRateLimiter({ capacity: 10_000, refillPerSecond: 0, clock: base.clock }),
    uploadValidator: engineDeps.security.uploadValidator,
    contractorChannel: messaging,
    analytics: createMemoryAnalytics(sink),
    staff: seedReference.staff,
    logger: base.logger,
    config,
  }
  const app = createApp(deps, { webDistDir: '/nonexistent-web-dist' })
  return { app, engine, simDeps, tokens, imported, staffPasscode: '2468', voice: () => createVoiceCallRoutes(deps, engineDeps.security.redactor) }
}

it('accepts a current booking’s voice reply on a resolved case with an active follow-up and offers a callback', async () => {
  const cloud = vi.fn<typeof fetch>(async () => { throw new Error('Guest voice note must not leave the server') })
  const { app, engine, tokens } = await rig({ recognize: () => ({ label: 'upset', confidence: 0.93, model: 'fixture' }) }, cloud)
  try {
    const reservationId = asId<ReservationId>(S01_RESERVATION)
    const caseId = await engine.openCase({ reservationId, channel: 'web', language: 'en' })
    const token = tokens.issueGuestToken(reservationId).token
    const other = tokens.issueGuestToken(asId<ReservationId>(S03_RESERVATION)).token
    const actor = { kind: 'system', component: 'test' } as const
    const record = () => engine.eventsOfCase(caseId)
    const upload = (grant: string, kind: 'audio' | 'photo') => app.request(`/api/g/${grant}/cases/${caseId}/media`, {
      method: 'POST',
      headers: { 'content-type': kind === 'audio' ? 'audio/wav' : 'image/jpeg', 'x-media-kind': kind, 'x-captured-live': '1' },
      body: new Uint8Array(kind === 'audio' ? encodeWav(new Uint8Array(32_000), 16_000) : JPEG),
    })
    await engine.submit([{ actor, payload: { type: 'case.resolved', caseId, confirmedBy: 'staff' } }])
    expect(await (await upload(token, 'audio')).json()).toMatchObject({ ok: false })
    await engine.submit([{ actor, payload: { type: 'agent.message_sent', caseId, messageId: asId('m_follow_up'),
      kind: 'check', text: 'Is everything working now?', serviceFollowUp: { phase: 'awaiting_response' } } }])
    expect((await upload(other, 'audio')).status).toBe(404)
    expect(await (await upload(token, 'photo')).json()).toMatchObject({ ok: false })
    expect(await (await upload(token, 'audio')).json()).toMatchObject({ ok: true })
    expect(record().find(e => e.payload.type === 'guest.message_received')).toMatchObject({
      actor: { kind: 'guest', reservationId }, payload: { text: '', via: 'voice', voiceEmotion: { label: 'upset' } },
    })
    expect(engine.world().cases[caseId]).toMatchObject({ status: 'resolved', serviceFollowUp: { phase: 'callback_offered' } })
    expect(record().filter(e => e.payload.type === 'case.handed_over')).toHaveLength(0)
    expect(cloud).not.toHaveBeenCalled()
  } finally {
    await engine.stop()
  }
})

it.skipIf(!publicGermanEvaluationAudio || !process.env.LOCAL_WHISPER_MODEL)(
  'recognizes a guest voice note on-host with a raw Gradium adapter also configured', async () => {
    const cloud = vi.fn<typeof fetch>(async () => { throw Error('Guest voice note must not use cloud ASR') })
    vi.stubGlobal('fetch', cloud)
    const local = createLocalSpeechToText({ modelPath: process.env.LOCAL_WHISPER_MODEL!, executable: process.env.LOCAL_WHISPER_BIN },
      { logger: { info() {}, warn() {}, error() {} } })
    const { app, engine, tokens } = await rig(localVoiceEmotion, cloud, local)
    try {
      const reservationId = asId<ReservationId>(S01_RESERVATION)
      const caseId = await engine.openCase({ reservationId, channel: 'web', language: 'en' })
      const token = tokens.issueGuestToken(reservationId).token
      const response = await app.request(`/api/g/${token}/cases/${caseId}/media`, {
        method: 'POST', headers: { 'content-type': 'audio/wav', 'x-media-kind': 'audio', 'x-captured-live': '1' },
        body: new Uint8Array(heldOutGerman('anger', 24_000)),
      })
      expect(await response.json()).toMatchObject({ ok: true })
      expect(engine.eventsOfCase(caseId)).toContainEqual(expect.objectContaining({
        actor: { kind: 'guest', reservationId },
        payload: expect.objectContaining({ type: 'guest.message_received', via: 'voice',
          text: expect.stringMatching(/wochenenden|besucht/i) }),
      }))
      expect(cloud).not.toHaveBeenCalled()
    } finally { await engine.stop() }
  }, 90_000,
)

function request(method: string, path: string, init: { body?: unknown; headers?: Record<string, string> } = {}): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })
}

/** Nothing a guest sees may carry a secret value, a phone number or an e-mail address. */
function expectNoPersonalLeak(json: string): void {
  for (const secret of seedReference.secrets) {
    if (secret.value.length >= 4) expect(json, secret.name).not.toContain(secret.value)
  }
  expect(json).not.toMatch(/\+\d{8,}/)
  for (const guest of seedReference.guests) {
    if (guest.email !== undefined) expect(json).not.toContain(guest.email)
    if (guest.phoneE164 !== undefined) expect(json).not.toContain(guest.phoneE164)
  }
}

describe('Arbio situations through the HTTP layer', () => {
  it.each(['message', 'photo'] as const)('renews a work check interrupted by a %s and only accepts the fresh answer', async interruption => {
    const { app, engine, tokens } = await rig()
    try {
      const reservationId = asId<ReservationId>(S01_RESERVATION)
      const caseId = await engine.openCase({ reservationId, channel: 'web', language: interruption === 'photo' ? 'de' : 'en' })
      const path = '/api/g/' + tokens.issueGuestToken(reservationId).token + '/cases/' + caseId
      const { unitId, buildingId } = engine.world().cases[caseId]
      const ticket = ticketCreated(asId('guest-check-job'), [caseId], { scope: { level: 'unit', unitId, buildingId } })
      const actor = { kind: 'system', component: 'fixture' } as const
      await engine.submit([
        { actor, payload: ticket },
        { actor, payload: { type: 'ticket.work_reported', ticketId: ticket.ticketId, contractorId: asId('worker'),
          outcome: 'done', details: {}, sourceMessageId: asId('work-note'), confidence: 1 } },
      ])
      const view = async () => (await app.fetch(request('GET', path))).json() as Promise<GuestCaseView>
      const send = (text: string, checkId?: string) => app.fetch(request('POST', path + '/messages', { body: { text, checkId } }))
      const answer = (checkId: string) => app.fetch(request('POST', path + '/answer', { body: { kind: 'resolution', checkId, worked: true } }))
      const original = (await view()).pendingAsk
      if (original?.kind !== 'resolution' || !original.checkId) throw new Error('missing initial work check')
      const interrupt = interruption === 'message' ? await send('Thank you, I will check later.') :
        await app.fetch(new Request('http://localhost' + path + '/media', { method: 'POST',
          headers: { 'content-type': 'image/jpeg', 'x-media-kind': 'photo' }, body: JPEG }))
      expect(interrupt.status).toBe(200)
      const interrupted = await view()
      expect(interrupted.pendingAsk?.kind).not.toBe('resolution')
      expect(interrupted.renewWorkCheckText).toBe(interruption === 'photo' ? 'Abschlussfrage erneut stellen' : 'Ask the completion question again')
      expect((await answer(original.checkId)).status).toBe(409)
      expect((await send('Ja, funktioniert wieder.', original.checkId)).status).toBe(409)
      expect((await send(interrupted.renewWorkCheckText!)).status).toBe(200)
      const renewed = await view()
      const current = renewed.pendingAsk
      if (current?.kind !== 'resolution' || !current.checkId) throw new Error('missing renewed work check')
      expect(current.checkId).not.toBe(original.checkId)
      expect(renewed.renewWorkCheckText).toBeUndefined()
      expect(renewed.resolved).toBe(false)
      expect(engine.world().cases[caseId].ticketIds).toEqual([ticket.ticketId])
      // Another tab can repeat the command with a different message id.
      expect((await send(interrupted.renewWorkCheckText!)).status).toBe(200)
      expect((await view()).pendingAsk).toEqual(current)
      const positive = await send('Ja, funktioniert wieder.', original.checkId)
      expect(positive.status).toBe(409)
      expect(await positive.json()).toMatchObject({ error: { code: 'completion_changed' } })
      const lateText = 'Nein, funktioniert immer noch nicht.'
      const late = await Promise.all([send(lateText, original.checkId), send(lateText, original.checkId)])
      expect(late.map(response => response.status)).toEqual([200, 200])
      const feedback = engine.eventsOfCase(caseId).filter(({payload}) => payload.type === 'guest.message_received' && payload.supersededWorkCheck)
      expect(feedback.map(event => event.payload)).toMatchObject([{ text: lateText, supersededWorkCheck: 'resolution/' + original.checkId }])
      expect(engine.eventsOfCase(caseId).some(({payload}) => payload.type === 'resolution.reported')).toBe(false)
      expect((await view()).pendingAsk).toEqual(current)
      expect(engine.world().tickets[ticket.ticketId].status).toBe('done_unconfirmed')
      expect((await answer(original.checkId)).status).toBe(409)
      const confirmed = interruption === 'photo' ? await send('Ja, funktioniert wieder.', current.checkId) : await answer(current.checkId)
      expect(confirmed.status).toBe(200)
      if (interruption === 'photo') expect(engine.world().cases[caseId].transcript.at(-2)?.text).toBe('Ja, funktioniert wieder.')
      const staleRequest = await send(interrupted.renewWorkCheckText!)
      expect(staleRequest.status).toBe(409)
      expect(await staleRequest.json()).toMatchObject({ error: { code: 'completion_unavailable' } })
      expect((await view()).resolved).toBe(true)
    } finally {
      await engine.stop()
    }
  })

  it('opens one human call on the guest’s case from the first or a later chat message', async () => {
    const { app, engine, tokens, voice } = await rig()
    try {
      const token = tokens.issueGuestToken(asId<ReservationId>(S01_RESERVATION)).token
      const base = `/api/g/${token}/cases`
      const opening = async (text: string) => {
        const response = await app.fetch(request('POST', base, { body: { text, language: 'de' } }))
        expect(response.status).toBe(200)
        return (await response.json() as GuestCaseView).caseId
      }
      const heating = 'Die Heizung ist kalt, die Therme zeigt F.28. Bitte ruf mich an.'
      const mixed = await opening(heating)
      const mixedEvents = engine.eventsOfCase(mixed)
      expect(mixedEvents.filter(e => e.payload.type === 'case.handed_over')).toHaveLength(1)
      expect(mixedEvents.filter(e => e.payload.type === 'guest.message_received' && e.payload.text === heating)).toHaveLength(1)
      const source = mixedEvents.find(e => e.payload.type === 'guest.message_received')!.id
      expect(engine.world().cases[mixed].facts['heating.error_code']).toMatchObject({ value: 'F.28', sourceEventId: source })
      expect(engine.world().cases[mixed].facts['heating.status']?.value).toBe('all_cold')
      expect(callLifecycle(mixedEvents).phase).toBe('waiting')

      const german = 'Kann mich jemand vom Team bitte anrufen?'
      const first = await opening(german)
      const later = await opening('Die Heizung ist kalt. Bitte nicht anrufen.')
      expect(engine.eventsOfCase(later).some(event => event.payload.type === 'human.requested')).toBe(false)
      const english = 'Could someone please give me a call?'
      expect((await app.fetch(request('POST', `${base}/${later}/messages`, { body: { text: english } }))).status).toBe(200)
      const room = voice()
      const staff = tokens.issueStaffSession(seedReference.staff[0].id)
      const headers = { cookie: 'arbio_staff=' + staff.sessionId, 'x-requested-with': 'backoffice' }
      for (const [id, line] of [[first, german], [later, english]] as const) {
        const events = engine.eventsOfCase(id)
        expect(events.filter(event => event.payload.type === 'guest.message_received' && event.payload.text === line)).toHaveLength(1)
        const handovers = events.filter(event => event.payload.type === 'case.handed_over')
        expect(handovers).toHaveLength(1)
        expect(callLifecycle(events)).toMatchObject({ phase: 'waiting', callId: handovers[0].id })
        // Pressing the header button after sending the request joins the same waiting conversation.
        expect((await app.fetch(request('POST', `${base}/${id}/human`, { body: {} }))).status).toBe(200)
        const after = engine.eventsOfCase(id)
        expect(after.filter(event => event.payload.type === 'case.handed_over')).toHaveLength(1)
        expect(callLifecycle(after).callId).toBe(handovers[0].id)
        expect(after.filter(event => event.payload.type === 'human.requested')).toHaveLength(1)
      }

      const send = (id: CaseId, text: string) => app.fetch(request('POST', `${base}/${id}/messages`, { body: { text } }))
      const text = 'Please call me back.'
      const { callId } = callLifecycle(engine.eventsOfCase(first))
      expect((await send(first, text)).status).toBe(200)
      const teamUrl = '/api/staff/cases/' + first + '/call'
      expect((await room.fetch(request('POST', teamUrl + '/join', { body: { callId }, headers }))).status).toBe(200)
      const owner = callLifecycle(engine.eventsOfCase(first)).owner
      expect(owner).toBeTruthy()
      expect((await send(first, text)).status).toBe(200)
      expect(callLifecycle(engine.eventsOfCase(first))).toMatchObject({ callId, owner, phase: 'staff' })
      expect((await room.fetch(request('POST', teamUrl + '/return', { body: { callId }, headers }))).status).toBe(200)
      expect((await send(first, text)).status).toBe(200)
      expect(callLifecycle(engine.eventsOfCase(first)).phase).toBe('assistant')
      await engine.submit([{ actor: { kind: 'system', component: 'test' }, payload: { type: 'case.resolved', caseId: first, confirmedBy: 'staff' } }])
      expect((await send(first, text)).status).toBe(200)
      // Main reopens a resolved case on any new guest text; it does not start another call.
      expect(engine.world().cases[first].status).toBe('open')
      expect(callLifecycle(engine.eventsOfCase(first)).callId).toBeUndefined()
      const kept = engine.eventsOfCase(first)
      expect(kept.filter(e => e.payload.type === 'guest.message_received' && e.payload.text === text)).toHaveLength(4)
      expect(kept.filter(e => e.payload.type === 'human.requested')).toHaveLength(1)
      expect(kept.filter(e => e.payload.type === 'case.handed_over')).toHaveLength(1)

      // Two tab submissions start on the same assistant-owned episode. Keep both guest lines.
      const concurrent = await opening('Die Heizung ist kalt.')
      const sent = await Promise.all([send(concurrent, text), send(concurrent, text)])
      expect(sent.map(r => r.status)).toEqual([200, 200])
      const history = engine.eventsOfCase(concurrent)
      expect(history.filter(e => e.payload.type === 'guest.message_received' && e.payload.text === text)).toHaveLength(2)
      expect(history.filter(e => e.payload.type === 'human.requested')).toHaveLength(1)
      expect(history.filter(e => e.payload.type === 'case.handed_over')).toHaveLength(1)

      // Main folds each stored event before its reactions. Drive the coordinator on that real engine.
      const fromTurn = await opening('Die Heizung ist kalt.')
      expect((await room.fetch(request('POST', `${base}/${fromTurn}/call/turn`, { body: {
        key: crypto.randomUUID(), text,
      } }))).status).toBe(200)
      const call = engine.eventsOfCase(fromTurn)
      expect(call.filter(e => e.payload.type === 'case.handed_over')).toHaveLength(1)
      const handover = call.findIndex(e => e.payload.type === 'case.handed_over')
      expect(call.slice(handover, handover + 3).map(e => e.payload.type)).toEqual(['case.handed_over', 'human.requested', 'guest.message_received'])
      expect(callLifecycle(call)).toMatchObject({ phase: 'waiting', callId: call[handover].id })
    } finally {
      await engine.stop()
    }
  })

  it('S01: the imported heating case is reachable by its guest only, the guest can write, staff can see it', async () => {
    const { app, engine, tokens, imported, staffPasscode } = await rig()
    expect(imported.casesOpened).toBeGreaterThanOrEqual(12)
    const token = tokens.issueGuestToken(asId<ReservationId>(S01_RESERVATION)).token

    const home = await app.fetch(request('GET', `/api/g/${token}`))
    expect(home.status).toBe(200)
    const homeText = await home.text()
    expectNoPersonalLeak(homeText)
    const homeView = JSON.parse(homeText) as GuestHomeView
    expect(homeView.cases.length).toBeGreaterThanOrEqual(1)
    const caseId = homeView.cases[0]?.caseId
    if (caseId === undefined) throw new Error('S01 has no case')

    const caseResponse = await app.fetch(request('GET', `/api/g/${token}/cases/${caseId}`))
    expect(caseResponse.status).toBe(200)
    const caseText = await caseResponse.text()
    expectNoPersonalLeak(caseText)
    const view = JSON.parse(caseText) as GuestCaseView
    expect(view.messages.some((message) => message.historical === true)).toBe(true)

    const before = engine.eventsOfCase(asId<CaseId>(caseId)).length
    const sent = await app.fetch(request('POST', `/api/g/${token}/cases/${caseId}/messages`, { body: { text: 'Still F.28 and the bedroom is 15 degrees.' } }))
    expect(sent.status).toBe(200)
    expectNoPersonalLeak(await sent.text())
    const after = engine.eventsOfCase(asId<CaseId>(caseId))
    expect(after.length).toBeGreaterThan(before)
    expect(after.some((event) => event.payload.type === 'guest.message_received' && event.payload.text.includes('F.28'))).toBe(true)

    // Another reservation's guest gets the same 404 as for an unknown case.
    const other = seedReference.reservations.find((reservation) => reservation.id !== S01_RESERVATION && reservation.status === 'in_house')
    if (other === undefined) throw new Error('no other reservation')
    const foreignToken = tokens.issueGuestToken(other.id).token
    const foreign = await app.fetch(request('GET', `/api/g/${foreignToken}/cases/${caseId}`))
    const unknown = await app.fetch(request('GET', `/api/g/${foreignToken}/cases/case_unknown`))
    expect(foreign.status).toBe(404)
    expect(await foreign.text()).toBe(await unknown.text())

    const login = await app.fetch(request('POST', '/api/staff/login', { body: { passcode: staffPasscode }, headers: { 'x-requested-with': 'backoffice' } }))
    expect(login.status).toBe(200)
    const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? ''
    const inbox = await app.fetch(request('GET', '/api/staff/inbox', { headers: { cookie } }))
    expect(inbox.status).toBe(200)
    expect((await inbox.json() as StaffInboxView).counts.openCases).toBeGreaterThanOrEqual(12)
    const staffCase = await app.fetch(request('GET', `/api/staff/cases/${caseId}`, { headers: { cookie } }))
    expect(staffCase.status).toBe(200)
    expect((await staffCase.json() as StaffCaseView).caseId).toBe(caseId)
  })

  it('every imported situation renders a guest view without personal data or secrets', async () => {
    const { app, engine, tokens } = await rig()
    const reservations = new Set(Object.values(engine.world().cases).map((item) => item.reservationId))
    let checked = 0
    for (const reservationId of reservations) {
      const { token } = tokens.issueGuestToken(reservationId)
      // Links of stays that ended some time ago are no longer valid; that is the token service's rule.
      if (tokens.verifyGuestToken(token) === undefined) continue
      checked += 1
      const home = await app.fetch(request('GET', `/api/g/${token}`))
      expect(home.status, reservationId).toBe(200)
      const view = JSON.parse(await home.text()) as GuestHomeView
      for (const item of view.cases) {
        const response = await app.fetch(request('GET', `/api/g/${token}/cases/${item.caseId}`))
        expect(response.status).toBe(200)
        expectNoPersonalLeak(await response.text())
      }
      expectNoPersonalLeak(JSON.stringify(view))
    }
    expect(checked).toBeGreaterThanOrEqual(8)
  })
})

describe('S01 emergency availability before booking', () => {
  it('requests one quote, then routes the actual two slots and qualified fee to local operations', async () => {
    const { engine, simDeps } = await rig()
    const sim = createSimRoutes(simDeps)
    const enquiries = () => Object.values(engine.world().effects).filter(e => e.request.purpose === 'availability_enquiry')
    const enquiry = enquiries().find(e => e.request.to.kind === 'contractor' && e.request.to.contractorId === 'b70fe5232d0d2703da973a5d')
    expect(enquiry?.status).toBe('delivered')
    const ticketId = enquiry!.request.relatesTo.ticketId!
    expect(engine.world().tickets[ticketId].contractorId).toBeUndefined()
    for (const index of [0, 1]) {
      const event = packEvent('S01#' + index)
      expect((await sim.fetch(request('POST', SIM_ROUTES.clock.path, { body: { now: event.at } }))).status).toBe(200)
      expect(await (await sim.fetch(request('POST', SIM_ROUTES.event.path, { body: event }))).json()).toMatchObject({ ok: true })
    }
    const quotes = Object.values(engine.world().questions).filter(q => q.ticketId === ticketId && q.status === 'open' && q.subject.kind === 'external_contractor')
    expect(quotes).toHaveLength(1)
    const q = quotes[0]
    expect(q.team).toBe('local_ops')
    if (q.subject.kind !== 'external_contractor') throw Error('expected a contractor quote')
    expect(q.subject.quote?.enquiryEffectId).toBe(enquiry!.id)
    expect(q.subject.quote?.options).toMatchObject([
      { window: { from: '2026-11-28T15:00:00.000Z', to: '2026-11-28T15:00:00.000Z' }, cost: { amountMinor: 18000, currency: 'EUR' }, note: expect.stringContaining('plus hours') },
      { window: { from: '2026-11-30T07:00:00.000Z', to: '2026-11-30T07:00:00.000Z' } },
    ])
    expect(enquiries().filter(e => e.request.relatesTo.ticketId === ticketId)).toHaveLength(1)
    expect(engine.world().tickets[ticketId].contractorId).toBeUndefined()
    expect(engine.world().tickets[ticketId].window).toBeUndefined()
  })
})

describe('S04 central heating maintenance across stays', () => {
  it('uses the dated notice, escalates after the estimate and informs both stays through one building ticket', async () => {
    const { engine, simDeps } = await rig()
    const sim = createSimRoutes(simDeps)
    async function deliver(index: number) {
      const event = packEvent('S04#' + index)
      expect((await sim.fetch(request('POST', SIM_ROUTES.clock.path, { body: { now: event.at } }))).status).toBe(200)
      const response = await sim.fetch(request('POST', SIM_ROUTES.event.path, { body: event }))
      expect(await response.json()).toMatchObject({ ok: true })
    }
    const centralTickets = () => Object.values(engine.world().tickets).filter(t => t.derivedFrom.workRuleId === 'call_building_management_hot_water')
    await deliver(0)
    expect(centralTickets()).toHaveLength(1)
    const ticket = centralTickets()[0]
    expect(ticket.scope).toEqual({ level: 'building', buildingId: 'bld-c4dd6b9eba2c' })
    const guests = ticket.caseIds.map(id => engine.world().cases[id])
    expect(guests.map(c => c.reservationId).sort()).toEqual(['rsv-03585cf0370c', 'rsv-198d6c3f0eda'])
    const sarah = guests.find(c => c.reservationId === 'rsv-03585cf0370c')!
    const morning = sarah.transcript.filter(m => m.from === 'agent').at(-1)?.text
    expect(morning).toMatch(/central heating.+16:00.+11:10/)
    expect(morning).not.toMatch(/shower mixer|thermostat/i)
    await deliver(2)
    expect(Object.values(engine.world().tickets).filter(t => t.derivedFrom.workRuleId === 'escalate_building_hot_water')).toHaveLength(1)
    await deliver(3)
    const leadQuestions = Object.values(engine.world().questions).filter(q => q.team === 'local_ops' && q.text.includes('Heizungsfirma aus der Ansage'))
    expect(leadQuestions).toHaveLength(1)
    for (const id of ticket.caseIds) {
      expect(engine.world().cases[id].transcript.filter(m => m.from === 'agent').at(-1)?.text).toMatch(/recording.+no confirmed time/)
    }
    await deliver(4)
    expect(centralTickets().map(t => t.caseIds)).toEqual([ticket.caseIds])
    expect(Object.values(engine.world().tickets).filter(t => t.derivedFrom.workRuleId === 'repair_shower_mixer')).toHaveLength(0)
  })
})

describe('the guest stream on the real engine', () => {
  async function nextEvent(reader: ReadableStreamDefaultReader<Uint8Array>, buffer: { text: string }): Promise<{ event: string; data: string }> {
    const decoder = new TextDecoder()
    for (;;) {
      const end = buffer.text.indexOf('\n\n')
      if (end >= 0) {
        const block = buffer.text.slice(0, end)
        buffer.text = buffer.text.slice(end + 2)
        return { event: /^event: (.*)$/m.exec(block)?.[1] ?? '', data: /^data: (.*)$/m.exec(block)?.[1] ?? '' }
      }
      const { value, done } = await reader.read()
      if (done) throw new Error('stream ended')
      buffer.text += decoder.decode(value, { stream: true })
    }
  }

  it('S01: pushes the view at once and again after the guest writes', async () => {
    const { app, tokens } = await rig()
    const token = tokens.issueGuestToken(asId<ReservationId>(S01_RESERVATION)).token
    const home = (await (await app.fetch(request('GET', `/api/g/${token}`))).json()) as GuestHomeView
    const caseId = home.cases[0]?.caseId ?? ''
    const stream = await app.fetch(request('GET', `/api/g/${token}/cases/${caseId}/stream`))
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader()
    const buffer = { text: '' }
    const first = await nextEvent(reader, buffer)
    expect(first.event).toBe('view')
    const before = (JSON.parse(first.data) as GuestCaseView).messages.length
    await app.fetch(request('POST', `/api/g/${token}/cases/${caseId}/messages`, { body: { text: 'The radiators are cold now.' } }))
    let next = await nextEvent(reader, buffer)
    while (next.event !== 'view') next = await nextEvent(reader, buffer)
    expectNoPersonalLeak(next.data)
    expect((JSON.parse(next.data) as GuestCaseView).messages.length).toBeGreaterThan(before)
    await reader.cancel()
  })
})

describe('S03 mould through the HTTP layer', () => {
  it('takes a photo, shows its finding to the guest only and records "Ist es das?"', async () => {
    const { app, engine, tokens } = await rig()
    const token = tokens.issueGuestToken(asId<ReservationId>(S03_RESERVATION)).token
    const home = (await (await app.fetch(request('GET', `/api/g/${token}`))).json()) as GuestHomeView
    const caseId = home.cases[0]?.caseId
    if (caseId === undefined) throw new Error('S03 has no case')
    expect(home.cases[0]?.pendingAsk?.kind).toBe('media')

    const upload = await app.fetch(new Request(`http://localhost/api/g/${token}/cases/${caseId}/media`, {
      method: 'POST',
      body: JPEG,
      headers: { 'content-type': 'image/jpeg', 'x-media-kind': 'photo', 'x-captured-live': '1' },
    }))
    const uploaded = (await upload.json()) as GuestMediaResponse
    expect(uploaded.ok).toBe(true)
    const mediaId = uploaded.mediaId ?? ''
    const media = engine.world().cases[asId<CaseId>(caseId)]?.media.find((item) => item.mediaId === mediaId)
    expect(media?.analysis?.findings.length).toBeGreaterThan(0)

    const own = await app.fetch(request('GET', `/api/g/${token}/media/${mediaId}`))
    expect(own.status).toBe(200)
    expect(own.headers.get('content-type')).toBe('image/jpeg')
    const s01Token = tokens.issueGuestToken(asId<ReservationId>(S01_RESERVATION)).token
    expect((await app.fetch(request('GET', `/api/g/${s01Token}/media/${mediaId}`))).status).toBe(404)

    const answer = await app.fetch(request('POST', `/api/g/${token}/cases/${caseId}/answer`, { body: { kind: 'finding', mediaId, index: 0, confirmed: true } }))
    expect(answer.status).toBe(200)
    expectNoPersonalLeak(await answer.text())
    const confirmed = engine.world().cases[asId<CaseId>(caseId)]?.media.find((item) => item.mediaId === mediaId)?.analysis?.findings[0]?.confirmedByGuest
    expect(confirmed).toBe(true)
  })
})
