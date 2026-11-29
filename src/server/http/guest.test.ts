import { createHash, randomUUID } from 'node:crypto'
import { openBrowserVideo } from './browser-video'
import { viewDeps } from './guards'
import { CLEAN_TINY_JPEG as JPEG } from '@adapters/gemini/media-samples'
import { describe, expect, it, vi } from 'vitest'
import { asId } from '@core/contracts'
import { ticketCreated } from '@core/state/fixtures'
import { visibilityApi } from '@core/visibility'
import type { CaseId, EventPayload, MediaId, NewEvent, PlanId, ReservationId } from '@core/contracts'
import type { ErrorResponse, GuestCaseView, GuestHomeView, GuestMediaResponse, VerificationPurpose } from '@core/contracts'
import { MAX_GUEST_MEDIA_PER_CASE, MAX_STREAMS_PER_RESERVATION, MAX_UPLOADS_IN_FLIGHT } from './guest'
import { asCase, body as bodyOf, createHarness, json, LOCAL_ENV, type Harness } from './test-support'


async function openCase(h: Harness, reservationId = 'r_now'): Promise<CaseId> {
  return h.engine.openCase({ reservationId: asId<ReservationId>(reservationId), channel: 'web' })
}

function system(payload: EventPayload): NewEvent {
  return { actor: { kind: 'system', component: 'test' }, payload }
}

const lastPayload = (h: Harness): EventPayload | undefined => h.engine.events.at(-1)?.payload

/** The agent asks the guest to prove who they are: the case now has an open check for this purpose. */
async function askForCode(h: Harness, caseId: CaseId, purpose: VerificationPurpose): Promise<void> {
  await h.engine.submit([{ actor: { kind: 'agent', component: 'decision' }, payload: { type: 'verification.requested', caseId, purpose, channel: 'sms', effectId: asId(`fx_${purpose}`) } }])
}

it('reports unavailable local voice before storing a guest recording and accepts typed intake', async () => {
  const h = createHarness()
  h.deps.localSpeechAvailable = false
  const id = await openCase(h)
  const path = '/api/g/' + h.guestToken('r_now') + '/cases/' + id
  const before = h.engine.events.length
  const voice = await h.app.fetch(new Request('http://localhost' + path + '/media', { method: 'POST',
    headers: { 'content-type': 'audio/wav', 'x-media-kind': 'audio', 'x-captured-live': '1' },
    body: new Uint8Array([1, 2, 3, 4]),
  }))
  expect(voice.status).toBe(503)
  expect(await voice.json()).toMatchObject({ error: { code: 'speech_unavailable' } })
  expect(h.engine.events).toHaveLength(before)
  const typed = await h.app.fetch(json('POST', path + '/messages', { text: 'The tap is dripping.' }))
  expect(typed.ok).toBe(true)
})

describe('guest token and scoping', () => {
  it('refuses an unknown token', async () => {
    const h = createHarness()
    const response = await h.app.fetch(json('GET', '/api/g/not-a-token'))
    expect(response.status).toBe(401)
    expect((await bodyOf<ErrorResponse>(response)).error.code).toBe('unauthorized')
  })

  it('shows the home view of the token reservation', async () => {
    const h = createHarness()
    await openCase(h)
    await openCase(h, 'r_south')
    const response = await h.app.fetch(json('GET', `/api/g/${h.guestToken('r_now')}`))
    expect(response.status).toBe(200)
    expect((await bodyOf<GuestHomeView>(response)).cases).toHaveLength(1)
  })

  it('gives another reservation\'s case the same 404 as an unknown or malformed case', async () => {
    const h = createHarness()
    const foreign = await openCase(h, 'r_south')
    const token = h.guestToken('r_now')
    const answers = await Promise.all([
      h.app.fetch(json('GET', `/api/g/${token}/cases/${foreign}`)),
      h.app.fetch(json('GET', `/api/g/${token}/cases/case_unknown`)),
      h.app.fetch(json('GET', `/api/g/${token}/cases/%3Cscript%3E`)),
      h.app.fetch(json('POST', `/api/g/${token}/cases/${foreign}/messages`, { text: 'hello' })),
    ])
    const bodies = await Promise.all(answers.map((response) => response.text()))
    expect(answers.map((response) => response.status)).toEqual([404, 404, 404, 404])
    expect(new Set(bodies).size).toBe(1)
    expect(h.engine.events.filter((event) => event.payload.type === 'guest.message_received')).toHaveLength(0)
  })

  it('gives another reservation\'s media the same 404 as unknown media', async () => {
    const h = createHarness()
    const foreign = await openCase(h, 'r_south')
    const stored = await h.deps.media.put({ bytes: JPEG, mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: false, caseId: foreign })
    await h.engine.submit([{
      actor: { kind: 'guest', reservationId: asId('r_south') },
      payload: { type: 'guest.media_received', caseId: foreign, mediaId: stored.id, kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: JPEG.byteLength, sha256: 'x', capturedLive: false },
    }])
    const own = await h.app.fetch(json('GET', `/api/g/${h.guestToken('r_south')}/media/${stored.id}`))
    expect(own.status).toBe(200)
    expect(new Uint8Array(await own.arrayBuffer())).toEqual(JPEG)
    expect(own.headers.get('content-disposition')).toContain('attachment')
    expect(own.headers.get('x-content-type-options')).toBe('nosniff')
    const token = h.guestToken('r_now')
    const other = await h.app.fetch(json('GET', `/api/g/${token}/media/${stored.id}`))
    const unknown = await h.app.fetch(json('GET', `/api/g/${token}/media/media_unknown`))
    expect(other.status).toBe(404)
    expect(await other.text()).toBe(await unknown.text())
  })

  it('rate-limits per guest token across addresses', async () => {
    const h = createHarness({ rateCapacity: 3 })
    const token = h.guestToken('r_now')
    const statuses: number[] = []
    for (let i = 0; i < 4; i += 1) {
      const response = await h.app.fetch(json('GET', `/api/g/${token}`, undefined, { 'x-forwarded-for': `10.0.0.${i + 1}` }))
      statuses.push(response.status)
    }
    expect(statuses).toEqual([200, 200, 200, 429])
  })
})

describe('guest routes append the documented events', () => {
  it('opens a case with the first message', async () => {
    const h = createHarness()
    const response = await h.app.fetch(json('POST', `/api/g/${h.guestToken('r_now')}/cases`, { text: 'No hot water', language: 'de' }))
    expect(response.status).toBe(200)
    const view = await bodyOf<GuestCaseView>(response)
    expect(h.engine.events.map((event) => event.payload.type)).toEqual(['case.opened', 'guest.message_received'])
    expect(h.engine.calls[0]).toEqual({ method: 'openCase', input: { reservationId: 'r_now', expectedGuestId: h.deps.directory.getReservation(asId<ReservationId>('r_now'))!.guestId, channel: 'web', source: 'guest', language: 'de' } })
    expect(view.caseId).toBe(h.engine.events[0]?.payload.type === 'case.opened' ? h.engine.events[0].payload.caseId : '')
    expect(view.messages[0]?.text).toBe('No hot water')
  })

  it('rejects a reply to a resolved service callback prompt after the booking withdraws service contact', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const token = h.guestToken('r_now')
    const getReservation = h.deps.directory.getReservation.bind(h.deps.directory)
    vi.spyOn(h.deps.directory, 'getReservation').mockImplementation(id => {
      const booking = getReservation(id)
      return booking && { ...booking, serviceContactAllowed: false }
    })
    await h.engine.submit([
      system({ type: 'case.resolved', caseId, confirmedBy: 'staff' }),
      system({ type: 'agent.message_sent', caseId, messageId: asId('m_service_callback'), kind: 'info',
        text: 'Would you like a callback?', serviceFollowUp: { phase: 'callback_offered' } }),
    ])
    const result = await h.app.fetch(json('POST', `/api/g/${token}/cases/${caseId}/messages`, { text: 'Please call me back.' }))
    expect(result.status).toBe(409)
    expect(h.engine.events.filter(({ payload }) => payload.type === 'guest.message_received')).toEqual([])
  })

  it('keeps an ordinary guest contact separate from a service callback prompt that opens in the writer queue', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const submit = h.engine.submit.bind(h.engine)
    vi.spyOn(h.engine, 'submit').mockImplementationOnce(async (...args) => {
      await submit([system({ type: 'agent.message_sent', caseId, messageId: asId('m_service_callback'), kind: 'info',
        text: 'Would you like a callback?', serviceFollowUp: { phase: 'callback_offered' } })])
      return submit(...args)
    })
    const response = await h.app.fetch(json('POST', `/api/g/${h.guestToken('r_now')}/cases/${caseId}/messages`, { text: 'Please call me back.' }))
    expect(response.status).toBe(200)
    const state = h.engine.world().cases[caseId]
    expect(state.serviceFollowUp).toMatchObject({ phase: 'callback_offered' })
    expect(state.serviceFollowUp?.reply).toBeUndefined()
    expect(h.engine.events.filter(({ payload }) => payload.type === 'human.requested')).toHaveLength(1)
    expect(lastPayload(h)).toMatchObject({ type: 'guest.message_received', text: 'Please call me back.', serviceReply: false })
  })

  it('keeps a repeated web callback request with the existing service desk task', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const sibling = await openCase(h)
    const cs = h.engine.world().cases[caseId]
    await h.engine.submit([system({
      type: 'question.asked', questionId: asId('q_existing_callback'), caseIds: [caseId], kind: 'other',
      subject: { kind: 'free' }, team: 'guest_comms', urgency: 'now', text: 'Return the guest’s call',
      why: 'Service callback', bundleKey: 'service/callback/' + cs.reservationId,
      scopeHint: { level: 'unit', unitId: cs.unitId, buildingId: cs.buildingId },
    })])
    const path = `/api/g/${h.guestToken('r_now')}/cases/${sibling}/messages`
    expect((await h.app.fetch(json('POST', path, { text: 'Please call me back.' }))).status).toBe(200)
    expect(h.engine.events.filter(({ payload }) => payload.type === 'human.requested' || payload.type === 'guest.message_received')).toEqual([])
    expect((await h.app.fetch(json('POST', path, { text: 'I want to speak to a person.' }))).status).toBe(200)
    expect(h.engine.events.filter(({ payload }) => payload.type === 'human.requested')).toHaveLength(1)
  })

  it('appends a guest message and answers with the guest view', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const response = await h.app.fetch(json('POST', `/api/g/${h.guestToken('r_now')}/cases/${caseId}/messages`, { text: 'Still cold' }))
    expect(response.status).toBe(200)
    expect(lastPayload(h)).toMatchObject({ type: 'guest.message_received', caseId, text: 'Still cold', via: 'chat', mediaIds: [] })
    expect(h.engine.events.at(-1)?.actor).toEqual({ kind: 'guest', reservationId: 'r_now' })
    expect((await bodyOf<GuestCaseView>(response)).headline).toBe(`seq ${h.engine.events.length}`)
  })

  it('does not accept browser-supplied acoustic evidence on the guest message route', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const response = await h.app.fetch(json('POST', `/api/g/${h.guestToken('r_now')}/cases/${caseId}/messages`, {
      text: 'I can see the display.', voiceSource: 'call',
      voiceEmotion: { label: 'upset', confidence: 1, model: 'fixture' },
    }))
    expect([200, 400]).toContain(response.status)
    expect(h.engine.world().cases[caseId].serviceRecovery).toBeUndefined()
    for (const { payload } of h.engine.eventsOfCase(caseId)) {
      if (payload.type !== 'guest.message_received') continue
      expect(payload.voiceSource).toBeUndefined()
      expect(payload.voiceEmotion).toBeUndefined()
    }
  })

  it('refuses invalid bodies without echoing them', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const response = await h.app.fetch(json('POST', `/api/g/${h.guestToken('r_now')}/cases/${caseId}/messages`, { text: '<b>x</b>', extra: 'SECRET-INPUT' }))
    expect(response.status).toBe(400)
    const text = await response.text()
    expect(text).not.toContain('SECRET-INPUT')
    expect((JSON.parse(text) as ErrorResponse).error.code).toBe('invalid_request')
  })

  it('stores a tapped fact answer as a structured guest message, only for a fact that was asked', async () => {
    let asked = false
    const h = createHarness({ pendingAsk: () => (asked ? { kind: 'answer', factKey: 'hot_water.status', question: 'Is there any hot water?' } : undefined) })
    const caseId = await openCase(h)
    const url = `/api/g/${h.guestToken('r_now')}/cases/${caseId}/answer`
    const body = { kind: 'fact', factKey: 'hot_water.status', value: 'none', label: 'No hot water at all' }
    expect((await h.app.fetch(json('POST', url, body))).status).toBe(409)
    asked = true
    expect((await h.app.fetch(json('POST', url, body))).status).toBe(200)
    expect(lastPayload(h)).toMatchObject({
      type: 'guest.message_received',
      text: 'No hot water at all',
      via: 'chat',
      structured: { factKey: 'hot_water.status', value: 'none' },
    })
  })

  it('records self-help results, resolution and human offer answers', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const url = `/api/g/${h.guestToken('r_now')}/cases/${caseId}/answer`
    expect((await h.app.fetch(json('POST', url, { kind: 'self_help_result', stepId: 'reset_boiler', worked: false }))).status).toBe(409)
    await h.engine.submit([system({ type: 'self_help.attempted', caseId, stepId: 'reset_boiler', attempt: 1, via: 'chat' })])
    expect((await h.app.fetch(json('POST', url, { kind: 'self_help_result', stepId: 'reset_boiler', worked: false }))).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'self_help.result', caseId, stepId: 'reset_boiler', worked: false, via: 'guest_report' })

    expect((await h.app.fetch(json('POST', url, { kind: 'resolution', worked: true, note: 'warm again' }))).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'resolution.reported', caseId, worked: true, note: 'warm again' })

    expect((await h.app.fetch(json('POST', url, { kind: 'human_offer', accepted: true }))).status).toBe(409)
    await h.engine.submit([system({ type: 'human.offered', caseId, reason: 'agent_choice' })])
    expect((await h.app.fetch(json('POST', url, { kind: 'human_offer', accepted: true }))).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'human.offer_answered', caseId, accepted: true })
  })

  it.each([false, true])('a pending self-help check with an open ticket is answerable only for its Wi-Fi remote check: %s', async remote => {
    const h = createHarness()
    h.deps.core.visibility = visibilityApi
    const caseId = await openCase(h)
    const ticketId = h.deps.ids.next('ticket')
    const url = `/api/g/${h.guestToken('r_now')}/cases/${caseId}`
    await h.engine.submit([
      system({ type: 'case.classified', caseId, playbookId: 'wifi', category: 'wifi', confidence: 1, model: { provider: 'test', model: 'test' } }),
      system({ type: 'resolution.check_sent', caseId, ticketIds: [] }),
      system(ticketCreated(ticketId, [caseId], remote ? { derivedFrom: { playbookId: 'wifi', playbookVersion: 1, workRuleId: 'remote_wifi_diagnosis' } } : {})),
    ])
    const view = await bodyOf<GuestCaseView>(await h.app.fetch(json('GET', url)))
    expect(view.pendingAsk?.kind === 'resolution').toBe(remote)
    if (remote) {
      expect((await h.app.fetch(json('POST', url + '/answer', { kind: 'resolution', worked: true }))).status).toBe(200)
    } else {
      for (const worked of [true, false]) {
        expect((await h.app.fetch(json('POST', url + '/answer', { kind: 'resolution', worked }))).status).toBe(409)
      }
    }
    expect(h.engine.eventsOfCase(caseId).some(event => event.payload.type === 'resolution.reported')).toBe(remote)
  })

  it('keeps mixed text as a new concern and refuses renewal while staff owns the case', async () => {
    const h = createHarness()
    h.deps.core.visibility = visibilityApi
    const caseId = await openCase(h)
    const ticketId = h.deps.ids.next('ticket')
    const [, , check] = await h.engine.submit([
      system(ticketCreated(ticketId, [caseId])),
      system({ type: 'ticket.work_reported', ticketId, contractorId: asId('crew'), outcome: 'done',
        details: {}, sourceMessageId: asId('report'), confidence: 1 }),
      system({ type: 'resolution.check_sent', caseId, ticketIds: [ticketId] }),
    ])
    const post = (text: string) => h.app.fetch(json('POST', '/api/g/' + h.guestToken('r_now') + '/cases/' + caseId + '/messages',
      { text, checkId: check!.id }))
    expect((await post('Ja, funktioniert wieder, aber der Wasserhahn tropft.')).status).toBe(200)
    expect(h.engine.eventsOfCase(caseId).some(e => e.payload.type === 'resolution.reported')).toBe(false)
    expect((await post('Ja, funktioniert wieder.')).status).toBe(409)
    await h.engine.submit([system({ type: 'case.taken_over', caseId, staffId: asId('operator') })])
    const blocked = await post('Abschlussfrage erneut stellen')
    expect(blocked.status).toBe(409)
    expect(await blocked.json()).toMatchObject({ error: { code: 'completion_unavailable' } })
    expect(h.engine.eventsOfCase(caseId).filter(e => e.payload.type === 'resolution.check_sent')).toHaveLength(1)
  })

  it('records a late typed rejection against a local work check even if a new assignment opens during submission', async () => {
    const h = createHarness()
    h.deps.core.visibility = visibilityApi
    const caseId = await openCase(h)
    const otherCase = await openCase(h)
    const ticketId = h.deps.ids.next('ticket')
    const [, , old, remote] = await h.engine.submit([
      system(ticketCreated(ticketId, [caseId])),
      system({ type: 'ticket.work_reported', ticketId, contractorId: asId('crew'), outcome: 'done',
        details: {}, sourceMessageId: asId('report'), confidence: 1 }),
      system({ type: 'resolution.check_sent', caseId, ticketIds: [ticketId] }),
      system({ type: 'resolution.check_sent', caseId: otherCase, ticketIds: [ticketId] }),
    ])
    const post = (checkId: string) => h.app.fetch(json('POST', '/api/g/' + h.guestToken('r_now') + '/cases/' + caseId + '/messages',
      { text: 'Nein, funktioniert immer noch nicht.', checkId }))
    for (const foreign of [remote!.id, 'unknown-check']) expect((await post(foreign)).status).toBe(409)
    const rawSubmit = h.engine.submit.bind(h.engine)
    const second = h.deps.ids.next('ticket')
    vi.spyOn(h.engine, 'submit').mockImplementationOnce(async (...args) => {
      await rawSubmit([system(ticketCreated(second, [caseId]))])
      return rawSubmit(...args)
    })
    expect((await post(old!.id)).status).toBe(200)
    const events = h.engine.eventsOfCase(caseId)
    expect(events.filter(e => e.payload.type === 'resolution.reported')).toEqual([])
    expect(events.filter(e => e.payload.type === 'guest.message_received' && e.payload.supersededWorkCheck).map(e => e.payload))
      .toMatchObject([{ text: 'Nein, funktioniert immer noch nicht.', supersededWorkCheck: 'resolution/' + old!.id }])
    const staff = visibilityApi.staffCase(h.engine.world(), caseId, events, viewDeps(h.deps))
    expect(staff.messages.filter(item => item.earlierWorkCheckFeedback)).toMatchObject([{ text: 'Nein, funktioniert immer noch nicht.' }])
    expect(h.engine.world().tickets[ticketId]?.status).toBe('done_unconfirmed')
    expect(h.engine.world().tickets[second]?.status).toBe('open')
  })

  it('binds repair answers to the current check and supports the first unambiguous legacy answer', async () => {
    const h = createHarness()
    h.deps.core.visibility = visibilityApi
    const caseId = await openCase(h)
    const ticketId = h.deps.ids.next('ticket')
    const url = `/api/g/${h.guestToken('r_now')}/cases/${caseId}/answer`
    const answer = (worked: boolean, checkId?: string) => h.app.fetch(json('POST', url, { kind: 'resolution', worked, checkId }))
    const sendCheck = async () => {
      const [check] = await h.engine.submit([system({ type: 'resolution.check_sent', caseId, ticketIds: [ticketId] })])
      return check!.id
    }
    await h.engine.submit([system(ticketCreated(ticketId, [caseId]))])
    expect((await answer(true)).status).toBe(409)
    await h.engine.submit([system({ type: 'ticket.work_reported', ticketId, contractorId: asId('test-contractor'), outcome: 'done',
      details: {}, sourceMessageId: asId('repair-done'), confidence: 1 })])
    const first = await sendCheck()
    expect((await answer(true, 'another-check')).status).toBe(409)
    expect((await answer(false)).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'resolution.reported', caseId, worked: false })
    const second = await sendCheck()
    expect((await answer(true, first)).status).toBe(409)
    expect((await answer(true)).status).toBe(409)
    expect((await answer(true, second)).status).toBe(200)
    expect((await answer(true, second)).status).toBe(409)
  })

  it('rechecks an outstanding repair answer if another assignment opens before the write', async () => {
    const h = createHarness()
    h.deps.core.visibility = visibilityApi
    const caseId = await openCase(h)
    const ticketId = h.deps.ids.next('ticket')
    const otherId = h.deps.ids.next('ticket')
    const [, , check] = await h.engine.submit([
      system(ticketCreated(ticketId, [caseId])),
      system({ type: 'ticket.work_reported', ticketId, contractorId: asId('test-contractor'), outcome: 'done',
        details: {}, sourceMessageId: asId('original-repair-done'), confidence: 1 }),
      system({ type: 'resolution.check_sent', caseId, ticketIds: [ticketId] }),
    ])
    const originalSubmit = h.engine.submit.bind(h.engine)
    const submit = vi.spyOn(h.engine, 'submit').mockImplementationOnce(async (...args) => {
      await originalSubmit([system(ticketCreated(otherId, [caseId]))])
      return originalSubmit(...args)
    })
    const url = `/api/g/${h.guestToken('r_now')}/cases/${caseId}/answer`
    const res = await h.app.fetch(json('POST', url, { kind: 'resolution', worked: true, checkId: check!.id }))
    expect(submit).toHaveBeenCalledOnce()
    expect(res.status).toBe(409)
    expect(h.engine.eventsOfCase(caseId).some(e => e.payload.type === 'resolution.reported')).toBe(false)
  })

  it('requires both a guest request and a live offer before accepting compensation', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const url = `/api/g/${h.guestToken('r_now')}/cases/${caseId}/answer`
    const money = { amountMinor: 2000, currency: 'EUR' as const }
    expect((await h.app.fetch(json('POST', url, { kind: 'compensation', ruleId: 'cold_night', accepted: true }))).status).toBe(409)
    await h.engine.submit([
      system({ type: 'compensation.proposed', caseId, ruleId: 'cold_night', kind: 'refund', requested: money, policy: { outcome: 'allow', ruleIds: [], reasons: [] } }),
      system({ type: 'compensation.decided', caseId, ruleId: 'cold_night', approved: true, amount: money, by: 'policy' }),
      system({ type: 'compensation.offered', caseId, ruleId: 'cold_night', amount: money }),
    ])
    expect((await h.app.fetch(json('POST', url, { kind: 'compensation', ruleId: 'cold_night', accepted: true }))).status).toBe(409)
    await h.engine.submit([system({ type: 'guest.message_received', caseId, messageId: asId('message_claim'), text: 'I would like a refund.', via: 'chat', mediaIds: [] })])
    // A later request starts a fresh assessment and never revives the old unsolicited price.
    expect((await h.app.fetch(json('POST', url, { kind: 'compensation', ruleId: 'cold_night', accepted: true }))).status).toBe(409)
    await h.engine.submit([
      system({ type: 'compensation.proposed', caseId, ruleId: 'cold_night', kind: 'refund', requested: money, policy: { outcome: 'allow', ruleIds: [], reasons: [] } }),
      system({ type: 'compensation.decided', caseId, ruleId: 'cold_night', approved: true, amount: money, by: 'policy' }),
      system({ type: 'compensation.offered', caseId, ruleId: 'cold_night', amount: money }),
    ])
    expect((await h.app.fetch(json('POST', url, { kind: 'compensation', ruleId: 'cold_night', accepted: true }))).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'compensation.answered', caseId, ruleId: 'cold_night', accepted: true })
  })

  it('confirms and corrects the current plan version only', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const planId = asId<PlanId>('plan_1')
    await h.engine.submit([system({
      type: 'plan.proposed',
      caseId,
      planId,
      version: 2,
      understanding: ['No hot water'],
      steps: [],
      asks: [{ id: 'entry', kind: 'entry_consent', question: 'May the plumber come in?' }],
      basedOnFacts: [],
      findingMediaIds: [],
    })])
    const base = `/api/g/${h.guestToken('r_now')}/cases/${caseId}/plan`
    expect((await h.app.fetch(json('POST', `${base}/confirm`, { planId, version: 1, answers: {} }))).status).toBe(409)
    expect((await h.app.fetch(json('POST', `${base}/confirm`, { planId, version: 2, answers: { other: 'x' } }))).status).toBe(409)
    expect((await h.app.fetch(json('POST', `${base}/confirm`, { planId, version: 2, answers: { entry: 'yes' } }))).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'plan.confirmed', caseId, planId, version: 2, answers: { entry: 'yes' } })
    expect((await h.app.fetch(json('POST', `${base}/correct`, { planId, version: 2, text: 'It is the kitchen tap' }))).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'plan.correction_requested', caseId, planId, version: 2, text: 'It is the kitchen tap' })
  })

  it('asks for a person', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const response = await h.app.fetch(new Request(`http://localhost/api/g/${h.guestToken('r_now')}/cases/${caseId}/human`, { method: 'POST' }))
    expect(response.status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'human.requested', caseId })
  })

  it('starts and checks a verification through the engine', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    await askForCode(h, caseId, 'entry_consent')
    const base = `/api/g/${h.guestToken('r_now')}/cases/${caseId}/verification`
    expect(await (await h.app.fetch(json('POST', base, { purpose: 'entry_consent' }))).json()).toEqual({ ok: true })
    expect(await (await h.app.fetch(json('POST', `${base}/check`, { purpose: 'entry_consent', code: '000000' }))).json()).toEqual({ ok: false, reason: 'wrong_code' })
    expect(await (await h.app.fetch(json('POST', `${base}/check`, { purpose: 'entry_consent', code: '123456' }))).json()).toEqual({ ok: true })
    expect((await h.app.fetch(json('POST', `${base}/check`, { purpose: 'entry_consent', code: 'abc' }))).status).toBe(400)
    expect(h.engine.calls.map((call) => call.method)).toEqual(['openCase', 'startVerification', 'checkVerification', 'checkVerification'])
  })

  it('opens a scoped browser camera from the booking without WhatsApp and rejects a revoked booking', async () => {
    const h = createHarness()
    const id = await openCase(h)
    const token = h.guestToken('r_now')
    const reservation = h.deps.directory.getReservation(asId('r_now'))!
    const digest = createHash('sha256').update(token).digest('hex')
    let current = true
    const rooms = openBrowserVideo(h.deps, ':memory:', hash => current && hash === digest
      ? { reservationId: reservation.id, guestId: reservation.guestId } : undefined, undefined, () => +h.clock.now())
    h.deps.guestBrowserVideo = rooms.issue
    try {
      const path = '/api/g/' + token + '/cases/' + id
      const view = async () => bodyOf<GuestCaseView>(await h.app.fetch(json('GET', path)))
      expect((await view()).browserVideoAvailable).toBe(true)
      expect((await h.app.fetch(json('POST', '/api/g/' + h.guestToken('r_south') + '/cases/' + id + '/live', {}))).status).toBe(404)
      const choice = await bodyOf<{step:string;url:string}>(await h.app.fetch(json('POST', path + '/live', {})))
      expect(choice.step).toBe('browser')
      expect(choice.url).not.toContain(token)
      const invite = new URLSearchParams(new URL(choice.url, 'https://test.invalid').hash.slice(1)).get('invite')
      expect(invite).toMatch(/^[a-zA-Z0-9_-]{43}$/)
      expect(h.engine.calls.filter(x => x.method === 'startLiveSession')).toHaveLength(0)
      const start = () => rooms.app.request('/api/guest-video/browser/start', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite, attempt: randomUUID() }) })
      expect(await (await start()).json()).toMatchObject({ok:true, sessionToken:'live-token'})
      const active = h.engine.calls.find(x => x.method === 'startLiveSession')!.input as {authorized(): boolean}
      expect(active.authorized()).toBe(true)
      current = false
      expect((await start()).status).toBe(403)
      expect(rooms.issue(token,id)).toBeUndefined()
      expect(active.authorized()).toBe(false)
      current = true
      await h.engine.submit([system({type:'case.taken_over',caseId:id,staffId:asId('operator')})])
      expect((await view()).browserVideoAvailable).toBeUndefined()
      expect(rooms.issue(token,id)).toBeUndefined()
      expect(active.authorized()).toBe(false)
      expect((await start()).status).toBe(403)
    } finally { rooms.close() }
  })

  it('returns a WhatsApp conversation for an eligible case only after the guest requests it', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const stay = asId<ReservationId>('r_now')
    const entry = { step: 'request' as const, url: 'https://wa.me/447700900100?text=Video' }
    const videoEntry = vi.fn(() => entry)
    h.deps.guestWhatsApp = { available: id => id === stay, invite: () => undefined, videoEntry }
    const home = '/api/g/' + h.guestToken(stay)
    const url = home + '/cases/' + caseId
    expect((await bodyOf<GuestHomeView>(await h.app.fetch(json('GET', home)))).cases[0]?.whatsappVideoAvailable).toBe(true)
    expect((await bodyOf<GuestCaseView>(await h.app.fetch(json('GET', url + '?live=1')))).whatsappVideoAvailable).toBe(true)
    expect(videoEntry).not.toHaveBeenCalled()
    const response = await h.app.fetch(json('POST', url + '/live', {}))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(entry)
    expect(videoEntry).toHaveBeenCalledExactlyOnceWith(stay, caseId)
    expect(h.engine.calls.map(call => call.method)).toEqual(['openCase'])
  })

  it('cannot start a camera or pair another case through a booking link, including old invitations', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const foreign = await openCase(h, 'r_south')
    const url = '/api/g/' + h.guestToken('r_now') + '/cases/'
    expect((await h.app.fetch(json('POST', url + caseId + '/live?live=1', {}))).status).toBe(503)
    const videoEntry = vi.fn(() => undefined)
    h.deps.guestWhatsApp = { available: () => true, invite: () => undefined, videoEntry }
    expect((await h.app.fetch(json('POST', url + foreign + '/live', {}))).status).toBe(404)
    await h.engine.submit([system({ type: 'case.resolved', caseId, confirmedBy: 'guest' })])
    expect((await h.app.fetch(json('POST', url + caseId + '/live', {}))).status).toBe(503)
    expect((await bodyOf<GuestCaseView>(await h.app.fetch(json('GET', url + caseId)))).whatsappVideoAvailable).toBeUndefined()
    expect(videoEntry).not.toHaveBeenCalled()
    expect(h.engine.calls.map(call => call.method)).toEqual(['openCase', 'openCase'])
  })
})

describe('finding answers ("Ist es das?")', () => {
  /** A photo of the case with an analysis that lists the given number of findings. */
  async function analysedPhoto(h: Harness, caseId: CaseId, reservationId: string, findings = 2): Promise<MediaId> {
    const mediaId = asId<MediaId>(`media_of_${caseId}`)
    await h.engine.submit([
      {
        actor: { kind: 'guest', reservationId: asId(reservationId) },
        payload: { type: 'guest.media_received', caseId, mediaId, kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: JPEG.byteLength, sha256: 'x', capturedLive: true },
      },
      system({
        type: 'media.analyzed',
        caseId,
        mediaId,
        purpose: 'damage',
        verdict: 'significant',
        sameRoom: true,
        findings: Array.from({ length: findings }, (_, index) => ({ label: `Stain ${index}`, severity: 'defect' as const, mediaId, alsoInReference: false })),
        comparedWith: [],
        openPoints: [],
        model: { provider: 'test', model: 'test-1' },
      }),
    ])
    return mediaId
  }

  const answerUrl = (h: Harness, caseId: CaseId) => `/api/g/${h.guestToken('r_now')}/cases/${caseId}/answer`

  it('appends finding.confirmed for a finding of the case', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const mediaId = await analysedPhoto(h, caseId, 'r_now')
    const response = await h.app.fetch(json('POST', answerUrl(h, caseId), { kind: 'finding', mediaId, index: 1, confirmed: true }))
    expect(response.status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'finding.confirmed', caseId, mediaId, index: 1, confirmed: true })
    expect(h.engine.events.at(-1)?.actor).toEqual({ kind: 'guest', reservationId: 'r_now' })
    expect(h.engine.world().cases[caseId]?.media[0]?.analysis?.findings[1]?.confirmedByGuest).toBe(true)
    expect((await bodyOf<GuestCaseView>(response)).caseId).toBe(caseId)
  })

  it('gives media of another reservation, of a sibling case or unknown media the same 404', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const sibling = await openCase(h)
    const siblingMedia = await analysedPhoto(h, sibling, 'r_now')
    const foreignCase = await openCase(h, 'r_south')
    const foreignMedia = await analysedPhoto(h, foreignCase, 'r_south')
    const answers = await Promise.all(
      [foreignMedia, siblingMedia, 'media_unknown'].map((mediaId) =>
        h.app.fetch(json('POST', answerUrl(h, caseId), { kind: 'finding', mediaId, index: 0, confirmed: true })),
      ),
    )
    const bodies = await Promise.all(answers.map((response) => response.text()))
    expect(answers.map((response) => response.status)).toEqual([404, 404, 404])
    expect(new Set(bodies).size).toBe(1)
    const unknownCase = await h.app.fetch(json('GET', `/api/g/${h.guestToken('r_now')}/cases/case_unknown`))
    expect(await unknownCase.text()).toBe(bodies[0])
    expect(h.engine.events.some((event) => event.payload.type === 'finding.confirmed')).toBe(false)
  })

  it('refuses an index that is not a non-negative integer, and one the analysis does not have', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const mediaId = await analysedPhoto(h, caseId, 'r_now', 2)
    const send = (index: unknown) => h.app.fetch(json('POST', answerUrl(h, caseId), { kind: 'finding', mediaId, index, confirmed: false }))
    expect((await send(-1)).status).toBe(400)
    expect((await send(1.5)).status).toBe(400)
    expect((await send('0')).status).toBe(400)
    expect((await send(null)).status).toBe(400)
    expect((await send(2)).status).toBe(409)
    expect(h.engine.events.some((event) => event.payload.type === 'finding.confirmed')).toBe(false)
    expect((await send(0)).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'finding.confirmed', caseId, mediaId, index: 0, confirmed: false })
  })

  it('treats media without an analysis as nothing to confirm', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const mediaId = asId<MediaId>('media_plain')
    await h.engine.submit([{
      actor: { kind: 'guest', reservationId: asId('r_now') },
      payload: { type: 'guest.media_received', caseId, mediaId, kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: 16, sha256: 'x', capturedLive: false },
    }])
    expect((await h.app.fetch(json('POST', answerUrl(h, caseId), { kind: 'finding', mediaId, index: 0, confirmed: true }))).status).toBe(409)
  })
})

describe('guest media upload', () => {
  const upload = (h: Harness, caseId: CaseId, body: Uint8Array, headers: Record<string, string>) =>
    h.app.fetch(new Request(`http://localhost/api/g/${h.guestToken('r_now')}/cases/${caseId}/media`, { method: 'POST', body, headers }))

  it('hands a valid photo to the engine with kind and capture flag', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const response = await upload(h, caseId, JPEG, { 'content-type': 'image/jpeg', 'x-media-kind': 'photo', 'x-captured-live': '1' })
    expect(response.status).toBe(200)
    const result = await bodyOf<GuestMediaResponse>(response)
    expect(result.ok).toBe(true)
    expect(typeof result.mediaId).toBe('string')
    const call = h.engine.calls.find((item) => item.method === 'ingestGuestMedia')
    expect(call?.input).toMatchObject({ caseId, declaredMime: 'image/jpeg', kind: 'photo', capturedLive: true })
    expect(lastPayload(h)?.type).toBe('guest.media_received')
  })

  it('refuses a body above the policy limit before the engine sees it', async () => {
    const h = createHarness({ maxUploadBytes: 64 })
    const caseId = await openCase(h)
    const big = new Uint8Array(200)
    big.set(JPEG)
    const declared = await upload(h, caseId, big, { 'content-type': 'image/jpeg', 'x-media-kind': 'photo' })
    expect(declared.status).toBe(413)
    expect((await bodyOf<ErrorResponse>(declared)).error.code).toBe('too_large')
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 10; i += 1) controller.enqueue(new Uint8Array(32))
        controller.close()
      },
    })
    const streamed = await h.app.fetch(new Request(`http://localhost/api/g/${h.guestToken('r_now')}/cases/${caseId}/media`, {
      method: 'POST',
      body: stream,
      headers: { 'content-type': 'image/jpeg', 'x-media-kind': 'photo' },
      duplex: 'half',
    } as RequestInit))
    expect(streamed.status).toBe(413)
    expect(h.engine.calls.some((item) => item.method === 'ingestGuestMedia')).toBe(false)
  })

  it('refuses bad headers and files that are not what they claim', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    expect((await upload(h, caseId, JPEG, { 'content-type': 'image/jpeg', 'x-media-kind': 'document' })).status).toBe(400)
    expect((await upload(h, caseId, JPEG, { 'content-type': 'image/jpeg', 'x-media-kind': 'photo', 'x-captured-live': 'yes' })).status).toBe(400)
    const html = new TextEncoder().encode('<html><script>alert(1)</script></html>')
    const response = await upload(h, caseId, html, { 'content-type': 'image/jpeg', 'x-media-kind': 'photo' })
    expect(await response.json()).toEqual({ ok: false, reason: 'type_not_allowed' })
    expect(h.engine.calls.some((item) => item.method === 'ingestGuestMedia')).toBe(false)
  })
})

describe('guest case stream', () => {
  async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>, buffer: { text: string }): Promise<{ event: string; data: string }> {
    const decoder = new TextDecoder()
    for (;;) {
      const end = buffer.text.indexOf('\n\n')
      if (end >= 0) {
        const block = buffer.text.slice(0, end)
        buffer.text = buffer.text.slice(end + 2)
        const event = /^event: (.*)$/m.exec(block)?.[1] ?? ''
        const data = /^data: (.*)$/m.exec(block)?.[1] ?? ''
        return { event, data }
      }
      const { value, done } = await reader.read()
      if (done) throw new Error('stream ended')
      buffer.text += decoder.decode(value, { stream: true })
    }
  }

  it('sends the view at once, again after a batch touching the case, pings, and unsubscribes on disconnect', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const videoEntry = vi.fn(() => undefined)
    h.deps.guestWhatsApp = { available: () => true, invite: () => undefined, videoEntry }
    const response = await h.app.fetch(json('GET', `/api/g/${h.guestToken('r_now')}/cases/${caseId}/stream`))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    const buffer = { text: '' }
    const first = await readEvent(reader, buffer)
    expect(first.event).toBe('view')
    expect(JSON.parse(first.data)).toMatchObject({ headline: 'seq 1', whatsappVideoAvailable: true })
    expect(h.engine.listenerCount()).toBe(1)

    await openCase(h, 'r_south')
    await h.engine.submit([{ actor: { kind: 'guest', reservationId: asId('r_now') }, payload: { type: 'human.requested', caseId: asCase(caseId) } }])
    let next = await readEvent(reader, buffer)
    while (next.event === 'ping') next = await readEvent(reader, buffer)
    expect(next.event).toBe('view')
    expect(JSON.parse(next.data)).toMatchObject({ headline: 'seq 3', whatsappVideoAvailable: true })
    expect(videoEntry).not.toHaveBeenCalled()

    let ping = await readEvent(reader, buffer)
    while (ping.event !== 'ping') ping = await readEvent(reader, buffer)
    expect(ping.event).toBe('ping')

    await reader.cancel()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.engine.listenerCount()).toBe(0)
  })

  it('refuses another reservation\'s case', async () => {
    const h = createHarness()
    const foreign = await openCase(h, 'r_south')
    const response = await h.app.fetch(json('GET', `/api/g/${h.guestToken('r_now')}/cases/${foreign}/stream`))
    expect(response.status).toBe(404)
    expect(h.engine.listenerCount()).toBe(0)
  })
})

describe('access-8: starting a phone verification', () => {
  const PURPOSES: VerificationPurpose[] = ['reveal_access_secret', 'accept_compensation', 'entry_consent', 'change_reservation']

  it('is refused on a case that asks for none: no event, no call to the engine, no code sent', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const base = `/api/g/${h.guestToken('r_now')}/cases/${caseId}/verification`
    const before = h.engine.events.length
    const statuses: number[] = []
    for (const purpose of [...PURPOSES, ...PURPOSES]) statuses.push((await h.app.fetch(json('POST', base, { purpose }))).status)
    expect(statuses).toEqual(Array.from({ length: 8 }, () => 409))
    expect(h.engine.events.length).toBe(before)
    expect(h.engine.calls.filter((call) => call.method === 'startVerification')).toEqual([])
  })

  it('is allowed only for the purpose the case asks for, and not again once that check has passed', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    await askForCode(h, caseId, 'entry_consent')
    const base = `/api/g/${h.guestToken('r_now')}/cases/${caseId}/verification`
    expect((await h.app.fetch(json('POST', base, { purpose: 'accept_compensation' }))).status).toBe(409)
    expect((await h.app.fetch(json('POST', base, { purpose: 'entry_consent' }))).status).toBe(200)
    // A check that failed (the code could not be sent, too many wrong codes) may be started again.
    await h.engine.submit([system({ type: 'verification.completed', caseId, purpose: 'entry_consent', ok: false, attempts: 3 })])
    expect((await h.app.fetch(json('POST', base, { purpose: 'entry_consent' }))).status).toBe(200)
    await h.engine.submit([system({ type: 'verification.completed', caseId, purpose: 'entry_consent', ok: true, attempts: 1 })])
    expect((await h.app.fetch(json('POST', base, { purpose: 'entry_consent' }))).status).toBe(409)
    expect(h.engine.calls.filter((call) => call.method === 'startVerification')).toHaveLength(2)
  })

  it('is throttled per case and purpose: with the production bucket three starts at once, not twenty-nine', async () => {
    const h = createHarness({ rateCapacity: 300 })
    const caseId = await openCase(h)
    const sibling = await openCase(h)
    for (const id of [caseId, sibling]) {
      await askForCode(h, id, 'entry_consent')
      await h.engine.submit([system({ type: 'guest.message_received', caseId: id, messageId: asId('message_' + id), text: 'I would like a refund.', via: 'chat', mediaIds: [] })])
      await askForCode(h, id, 'accept_compensation')
    }
    const start = (id: CaseId, purpose: VerificationPurpose) => h.app.fetch(json('POST', `/api/g/${h.guestToken('r_now')}/cases/${id}/verification`, { purpose }))
    const statuses: number[] = []
    for (let i = 0; i < 6; i += 1) statuses.push((await start(caseId, 'entry_consent')).status)
    expect(statuses).toEqual([200, 200, 200, 429, 429, 429])
    // Another purpose and another case have budgets of their own.
    expect((await start(caseId, 'accept_compensation')).status).toBe(200)
    expect((await start(sibling, 'entry_consent')).status).toBe(200)
    expect(h.engine.calls.filter((call) => call.method === 'startVerification')).toHaveLength(5)
  })
})

describe('media-4: waiting uploads and media per case', () => {
  const HEADERS = { 'content-type': 'image/jpeg', 'x-media-kind': 'photo' }
  const upload = async (h: Harness, caseId: string, reservationId = 'r_now'): Promise<Response> =>
    h.app.fetch(new Request(`http://localhost/api/g/${h.guestToken(reservationId)}/cases/${caseId}/media`, { method: 'POST', body: JPEG, headers: HEADERS }))

  /** Makes the engine as busy as it is while it transcodes and analyses the upload in front. */
  function busyEngine(h: Harness): { waiting: () => number; finish: () => void } {
    const pending: (() => void)[] = []
    const ingest = h.engine.ingestGuestMedia
    h.engine.ingestGuestMedia = async (input) => {
      await new Promise<void>((resolve) => pending.push(resolve))
      return ingest(input)
    }
    return { waiting: () => pending.length, finish: () => pending.splice(0).forEach((resolve) => resolve()) }
  }

  it('holds only a few uploads of one link while the engine is busy; the next is refused before its body is read', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const engine = busyEngine(h)
    const parked = Array.from({ length: MAX_UPLOADS_IN_FLIGHT.perReservation }, () => upload(h, caseId))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(engine.waiting()).toBe(MAX_UPLOADS_IN_FLIGHT.perReservation)

    let bodyRead = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        bodyRead = true
        controller.enqueue(JPEG)
        controller.close()
      },
    }, { highWaterMark: 0 })
    const extra = await h.app.fetch(new Request(`http://localhost/api/g/${h.guestToken('r_now')}/cases/${caseId}/media`, {
      method: 'POST',
      body: stream,
      headers: HEADERS,
      duplex: 'half',
    } as RequestInit), LOCAL_ENV)
    expect(extra.status).toBe(429)
    expect(extra.headers.get('retry-after')).toBe('2')
    expect(bodyRead).toBe(false)
    expect(engine.waiting()).toBe(MAX_UPLOADS_IN_FLIGHT.perReservation)

    engine.finish()
    expect((await Promise.all(parked)).map((response) => response.status)).toEqual(parked.map(() => 200))
    // The places are free again.
    const after = upload(h, caseId)
    await new Promise((resolve) => setTimeout(resolve, 30))
    engine.finish()
    expect((await after).status).toBe(200)
  })

  it('holds only so many uploads over all links', async () => {
    const h = createHarness()
    const cases = { r_now: await openCase(h), r_south: await openCase(h, 'r_south'), r_next: await openCase(h, 'r_next') }
    const engine = busyEngine(h)
    const parked: Promise<Response>[] = []
    for (const [reservationId, caseId] of Object.entries(cases).slice(0, 2)) {
      for (let i = 0; i < MAX_UPLOADS_IN_FLIGHT.perReservation; i += 1) parked.push(upload(h, caseId, reservationId))
    }
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(engine.waiting()).toBe(MAX_UPLOADS_IN_FLIGHT.overall)
    expect((await upload(h, cases.r_next, 'r_next')).status).toBe(429)
    engine.finish()
    await Promise.all(parked)
  })

  it('gives a failed upload its place back', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    h.engine.ingestGuestMedia = async () => {
      throw new Error('engine down')
    }
    for (let i = 0; i < MAX_UPLOADS_IN_FLIGHT.perReservation + 2; i += 1) expect((await upload(h, caseId)).status).toBe(500)
  })

  it('stops accepting media for a case that already has the most a guest can add', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const received = (index: number, origin: 'guest' | 'live_session'): NewEvent =>
      system({ type: 'guest.media_received', caseId, mediaId: asId<MediaId>(`media_${origin}_${index}`), kind: 'photo', origin, mime: 'image/jpeg', bytes: 16, sha256: 'x', capturedLive: false })
    // Stills of a live session do not count against the guest's uploads.
    await h.engine.submit(Array.from({ length: 30 }, (_unused, index) => received(index, 'live_session')))
    await h.engine.submit(Array.from({ length: MAX_GUEST_MEDIA_PER_CASE - 1 }, (_unused, index) => received(index, 'guest')))
    const last = await upload(h, caseId)
    expect(await last.json()).toMatchObject({ ok: true })
    const tooMany = await upload(h, caseId)
    expect(tooMany.status).toBe(200)
    expect(await tooMany.json()).toEqual({ ok: false, reason: 'too_many' })
    expect(h.engine.calls.filter((call) => call.method === 'ingestGuestMedia')).toHaveLength(1)
    // Another case of the same guest is not affected.
    expect(await (await upload(h, await openCase(h))).json()).toMatchObject({ ok: true })
  })
})

describe('access-7: case streams per guest link', () => {
  it('are bounded: one more than the bound ends the oldest, so one link cannot make every event cost a hundred renders', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const other = await openCase(h, 'r_south')
    const open = async (reservationId: string, id: CaseId) => {
      const response = await h.app.fetch(json('GET', `/api/g/${h.guestToken(reservationId)}/cases/${id}/stream`))
      expect(response.status).toBe(200)
      return (response.body as ReadableStream<Uint8Array>).getReader()
    }
    const ended = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<boolean> => {
      const deadline = Date.now() + 500
      while (Date.now() < deadline) {
        const result = await Promise.race([reader.read(), new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 100))])
        if (result !== 'timeout' && result.done) return true
      }
      return false
    }
    const foreign = await open('r_south', other)
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = []
    for (let i = 0; i < 100; i += 1) readers.push(await open('r_now', caseId))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.engine.listenerCount()).toBe(MAX_STREAMS_PER_RESERVATION + 1)
    expect(await ended(readers[0] as ReadableStreamDefaultReader<Uint8Array>)).toBe(true)
    expect(await ended(readers[99 - MAX_STREAMS_PER_RESERVATION] as ReadableStreamDefaultReader<Uint8Array>)).toBe(true)
    expect(await ended(readers[99] as ReadableStreamDefaultReader<Uint8Array>)).toBe(false)
    expect(await ended(foreign)).toBe(false)
    for (const reader of [...readers, foreign]) await reader.cancel().catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.engine.listenerCount()).toBe(0)
  })
})

describe('access-6: ids named like members of Object.prototype, on the guest routes', () => {
  it('stay unknown cases and append nothing', async () => {
    const h = createHarness()
    await openCase(h)
    const token = h.guestToken('r_now')
    const before = h.engine.events.length
    for (const id of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect((await h.app.fetch(json('GET', `/api/g/${token}/cases/${id}`))).status, id).toBe(404)
      expect((await h.app.fetch(json('GET', `/api/g/${token}/cases/${id}/stream`))).status, id).toBe(404)
      expect((await h.app.fetch(json('POST', `/api/g/${token}/cases/${id}/messages`, { text: 'Hello' }))).status, id).toBe(404)
      expect((await h.app.fetch(json('POST', `/api/g/${token}/cases/${id}/verification`, { purpose: 'entry_consent' }))).status, id).toBe(404)
    }
    expect(h.engine.events.length).toBe(before)
  })
})
