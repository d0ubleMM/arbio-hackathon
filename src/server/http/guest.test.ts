import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EventPayload, MediaId, NewEvent, PlanId, ReservationId } from '@core/contracts'
import type { ErrorResponse, GuestCaseView, GuestHomeView, GuestMediaResponse } from '@core/contracts'
import { asCase, body as bodyOf, createHarness, json, type Harness } from './test-support'

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01])

async function openCase(h: Harness, reservationId = 'r_now'): Promise<CaseId> {
  return h.engine.openCase({ reservationId: asId<ReservationId>(reservationId), channel: 'web' })
}

function system(payload: EventPayload): NewEvent {
  return { actor: { kind: 'system', component: 'test' }, payload }
}

const lastPayload = (h: Harness): EventPayload | undefined => h.engine.events.at(-1)?.payload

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
    expect(h.engine.calls[0]).toEqual({ method: 'openCase', input: { reservationId: 'r_now', channel: 'web', source: 'guest', language: 'de' } })
    expect(view.caseId).toBe(h.engine.events[0]?.payload.type === 'case.opened' ? h.engine.events[0].payload.caseId : '')
    expect(view.messages[0]?.text).toBe('No hot water')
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

  it('accepts compensation only for an offer that was made', async () => {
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
    const base = `/api/g/${h.guestToken('r_now')}/cases/${caseId}/verification`
    expect(await (await h.app.fetch(json('POST', base, { purpose: 'entry_consent' }))).json()).toEqual({ ok: true })
    expect(await (await h.app.fetch(json('POST', `${base}/check`, { purpose: 'entry_consent', code: '000000' }))).json()).toEqual({ ok: false, reason: 'wrong_code' })
    expect(await (await h.app.fetch(json('POST', `${base}/check`, { purpose: 'entry_consent', code: '123456' }))).json()).toEqual({ ok: true })
    expect((await h.app.fetch(json('POST', `${base}/check`, { purpose: 'entry_consent', code: 'abc' }))).status).toBe(400)
    expect(h.engine.calls.map((call) => call.method)).toEqual(['openCase', 'startVerification', 'checkVerification', 'checkVerification'])
  })

  it('starts a live session and names the socket', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const response = await h.app.fetch(new Request(`http://localhost/api/g/${h.guestToken('r_now')}/cases/${caseId}/live`, { method: 'POST' }))
    expect(await response.json()).toEqual({ ok: true, sessionToken: 'live-token', socketPath: '/live/ws', pagePath: '/live/' })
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
    const response = await h.app.fetch(json('GET', `/api/g/${h.guestToken('r_now')}/cases/${caseId}/stream`))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    const buffer = { text: '' }
    const first = await readEvent(reader, buffer)
    expect(first.event).toBe('view')
    expect((JSON.parse(first.data) as GuestCaseView).headline).toBe('seq 1')
    expect(h.engine.listenerCount()).toBe(1)

    await openCase(h, 'r_south')
    await h.engine.submit([{ actor: { kind: 'guest', reservationId: asId('r_now') }, payload: { type: 'human.requested', caseId: asCase(caseId) } }])
    let next = await readEvent(reader, buffer)
    while (next.event === 'ping') next = await readEvent(reader, buffer)
    expect(next.event).toBe('view')
    expect((JSON.parse(next.data) as GuestCaseView).headline).toBe('seq 3')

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
