import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EventPayload, KnowledgeId, NewEvent, QuestionId, ReservationId, RuleProposalId } from '@core/contracts'
import type { StaffAnswerDraft, StaffCaseView, StaffInboxView } from '@core/contracts'
import { body, createHarness, json, PASSCODE, type Harness } from './test-support'

const BACKOFFICE = { 'x-requested-with': 'backoffice' }

function system(payload: EventPayload): NewEvent {
  return { actor: { kind: 'system', component: 'test' }, payload }
}

async function openCase(h: Harness): Promise<CaseId> {
  return h.engine.openCase({ reservationId: asId<ReservationId>('r_now'), channel: 'web' })
}

async function staff(h: Harness, method: string, url: string, body?: unknown): Promise<Response> {
  const cookie = await h.staffCookie()
  return h.app.fetch(json(method, url, body, { cookie, ...(method === 'GET' ? {} : BACKOFFICE) }))
}

const lastPayload = (h: Harness): EventPayload | undefined => h.engine.events.at(-1)?.payload

async function askQuestion(h: Harness, caseId: CaseId): Promise<QuestionId> {
  const questionId = asId<QuestionId>('q_1')
  await h.engine.submit([system({
    type: 'question.asked',
    questionId,
    caseIds: [caseId],
    kind: 'knowledge',
    subject: { kind: 'unit_attribute', attributeKey: 'boiler.location', unitId: asId('u_a') },
    team: 'guest_comms',
    urgency: 'now',
    text: 'Where is the boiler?',
    why: 'The guest wants to reset it.',
    bundleKey: 'knowledge:boiler.location:u_a',
    knowledgeKey: 'boiler.location',
    scopeHint: { level: 'unit', unitId: asId('u_a'), buildingId: asId('b_north') },
  })])
  return questionId
}

describe('staff session', () => {
  it('refuses staff routes without a session', async () => {
    const h = createHarness()
    for (const url of ['/api/staff/me', '/api/staff/inbox', '/api/staff/knowledge', '/api/staff/stream']) {
      const response = await h.app.fetch(json('GET', url))
      expect(response.status).toBe(401)
    }
  })

  it('logs in with the passcode and sets a strict, HttpOnly cookie', async () => {
    const h = createHarness()
    const wrong = await h.app.fetch(json('POST', '/api/staff/login', { passcode: 'wrong' }, BACKOFFICE))
    expect(wrong.status).toBe(401)
    const noHeader = await h.app.fetch(json('POST', '/api/staff/login', { passcode: PASSCODE }))
    expect(noHeader.status).toBe(403)
    const ok = await h.app.fetch(json('POST', '/api/staff/login', { passcode: PASSCODE }, BACKOFFICE))
    expect(ok.status).toBe(200)
    const cookie = ok.headers.get('set-cookie') ?? ''
    expect(cookie).toMatch(/^arbio_staff=/)
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')
    expect(cookie).toContain('Path=/')
    expect(cookie).not.toContain('Secure')
    const me = await h.app.fetch(json('GET', '/api/staff/me', undefined, { cookie: cookie.split(';')[0] ?? '' }))
    expect(await me.json()).toEqual({ staffId: 's_1', name: 'Staff One' })
  })

  it('rate-limits login attempts per client address', async () => {
    const h = createHarness({ rateCapacity: 160 })
    const attempt = (address: string) => h.app.fetch(json('POST', '/api/staff/login', { passcode: 'wrong' }, { ...BACKOFFICE, 'x-forwarded-for': address }))
    const statuses: number[] = []
    for (let i = 0; i < 4; i += 1) statuses.push((await attempt('10.1.1.1')).status)
    expect(statuses).toEqual([401, 401, 401, 429])
    expect((await attempt('10.2.2.2')).status).toBe(401)
  })

  it('also limits login attempts overall, so rotating forwarded addresses does not give unlimited guesses', async () => {
    // Behind a local tunnel the forwarded header names the client, and a client can set it to anything.
    const h = createHarness({ rateCapacity: 160 })
    const statuses: number[] = []
    for (let i = 0; i < 20; i += 1) {
      const response = await h.app.fetch(json('POST', '/api/staff/login', { passcode: 'wrong' }, { ...BACKOFFICE, 'x-forwarded-for': `10.9.0.${i + 1}` }))
      statuses.push(response.status)
    }
    expect(statuses).toContain(429)
    expect(statuses.filter((status) => status === 401).length).toBeLessThan(20)
  })

  it('logs out and revokes the session', async () => {
    const h = createHarness()
    const cookie = await h.staffCookie()
    const out = await h.app.fetch(json('POST', '/api/staff/logout', undefined, { cookie, ...BACKOFFICE }))
    expect(out.status).toBe(200)
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0')
    expect((await h.app.fetch(json('GET', '/api/staff/inbox', undefined, { cookie }))).status).toBe(401)
  })

  it('refuses state-changing staff requests without the back-office header', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const cookie = await h.staffCookie()
    const before = h.engine.events.length
    const response = await h.app.fetch(json('POST', `/api/staff/cases/${caseId}/takeover`, {}, { cookie }))
    expect(response.status).toBe(403)
    expect(h.engine.events.length).toBe(before)
  })
})

describe('staff routes append the documented events', () => {
  it('takes over, writes and returns a case', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    expect((await staff(h, 'POST', `/api/staff/cases/${caseId}/takeover`)).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'case.taken_over', caseId, staffId: 's_1' })
    expect(h.engine.events.at(-1)?.actor).toEqual({ kind: 'staff', staffId: 's_1' })
    expect(await (await staff(h, 'POST', `/api/staff/cases/${caseId}/messages`, { text: 'I am on it.' })).json()).toEqual({ ok: true })
    expect(lastPayload(h)).toMatchObject({ type: 'staff.message_sent', caseId, staffId: 's_1', text: 'I am on it.' })
    expect((await staff(h, 'POST', `/api/staff/cases/${caseId}/return`, { note: 'Plumber booked' })).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'case.returned_to_agent', caseId, staffId: 's_1', note: 'Plumber booked' })
    expect((await staff(h, 'POST', '/api/staff/cases/case_unknown/takeover')).status).toBe(404)
  })

  it('answers an open question once', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const questionId = await askQuestion(h, caseId)
    const answer = {
      via: 'text',
      answerText: 'In the bathroom cupboard',
      understoodAs: 'The boiler is in the bathroom cupboard.',
      value: 'bathroom cupboard',
      store: { as: 'fact', scope: { level: 'unit', unitId: 'u_a', buildingId: 'b_north' } },
    }
    expect((await staff(h, 'POST', `/api/staff/questions/${questionId}/answer`, answer)).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'question.answered', questionId, staffId: 's_1', ...answer })
    expect((await staff(h, 'POST', `/api/staff/questions/${questionId}/answer`, answer)).status).toBe(409)
    expect((await staff(h, 'POST', '/api/staff/questions/q_unknown/answer', answer)).status).toBe(404)
  })

  it('refuses an answer scope whose unit is not in the building', async () => {
    const h = createHarness()
    const questionId = await askQuestion(h, await openCase(h))
    const response = await staff(h, 'POST', `/api/staff/questions/${questionId}/answer`, {
      via: 'tap',
      answerText: 'yes',
      understoodAs: 'Yes.',
      store: { as: 'fact', scope: { level: 'unit', unitId: 'u_a', buildingId: 'b_south' } },
    })
    expect(response.status).toBe(400)
  })

  it('interprets typed and dictated answers without storing anything', async () => {
    const h = createHarness()
    const questionId = await askQuestion(h, await openCase(h))
    const before = h.engine.events.length
    const typed = await staff(h, 'POST', `/api/staff/questions/${questionId}/interpret`, { text: 'bathroom' })
    expect((await body<StaffAnswerDraft>(typed)).answerText).toBe('bathroom')
    const wav = new Uint8Array(64)
    wav.set(new TextEncoder().encode('RIFF'), 0)
    wav.set(new TextEncoder().encode('WAVEfmt '), 8)
    const cookie = await h.staffCookie()
    const dictated = await h.app.fetch(new Request(`http://localhost/api/staff/questions/${questionId}/interpret`, {
      method: 'POST',
      body: wav,
      headers: { cookie, ...BACKOFFICE, 'content-type': 'audio/wav' },
    }))
    expect(dictated.status).toBe(200)
    expect(h.engine.calls.filter((call) => call.method === 'interpretStaffAnswer').map((call) => call.input)).toEqual([
      { questionId, text: 'bathroom', audioBytes: undefined, mime: undefined },
      { questionId, text: undefined, audioBytes: 64, mime: 'audio/wav' },
    ])
    expect(h.engine.events.length).toBe(before)
  })

  it('stores, supersedes and retires knowledge', async () => {
    const h = createHarness()
    const scope = { level: 'building', buildingId: 'b_north' }
    expect((await staff(h, 'POST', '/api/staff/knowledge', { key: 'parking.info', value: 'Courtyard', scope })).status).toBe(200)
    const first = lastPayload(h)
    expect(first).toMatchObject({ type: 'knowledge.stored', kind: 'fact', key: 'parking.info', value: 'Courtyard', scope, author: { kind: 'staff', staffId: 's_1' }, trust: 'confirmed' })
    const firstId = first?.type === 'knowledge.stored' ? first.knowledgeId : asId<KnowledgeId>('none')
    await staff(h, 'POST', '/api/staff/knowledge', { key: 'parking.info', value: 'Street only', scope })
    const second = lastPayload(h)
    expect(second).toMatchObject({ type: 'knowledge.stored', supersedes: firstId })
    const secondId = second?.type === 'knowledge.stored' ? second.knowledgeId : asId<KnowledgeId>('none')
    expect(await (await staff(h, 'GET', '/api/staff/knowledge')).json()).toHaveLength(2)
    expect((await staff(h, 'POST', `/api/staff/knowledge/${firstId}/retire`, { reason: 'outdated' })).status).toBe(409)
    expect((await staff(h, 'POST', `/api/staff/knowledge/${secondId}/retire`, { reason: 'outdated' })).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'knowledge.retired', knowledgeId: secondId, staffId: 's_1', reason: 'outdated' })
    expect((await staff(h, 'POST', '/api/staff/knowledge', { key: 'x', value: 1, scope: { level: 'building', buildingId: 'b_nowhere' } })).status).toBe(400)
  })

  it('decides a proposed rule', async () => {
    const h = createHarness()
    const ruleProposalId = asId<RuleProposalId>('rule_1')
    await h.engine.submit([system({
      type: 'rule.proposed',
      ruleProposalId,
      basedOn: [],
      text: 'Shall I approve 20 EUR for a cold night myself?',
      effect: { kind: 'auto_approve_compensation', category: 'heating', max: { amountMinor: 2000, currency: 'EUR' } },
    })])
    expect((await staff(h, 'POST', `/api/staff/rules/${ruleProposalId}/decide`, { approved: true })).status).toBe(200)
    expect(lastPayload(h)).toEqual({ type: 'rule.decided', ruleProposalId, staffId: 's_1', approved: true })
    expect((await staff(h, 'POST', `/api/staff/rules/${ruleProposalId}/decide`, { approved: true })).status).toBe(409)
  })
})

describe('staff views', () => {
  it('serves inbox and case views from the visibility module', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    expect((await body<StaffInboxView>(await staff(h, 'GET', '/api/staff/inbox'))).counts.openCases).toBe(1)
    const view = await body<StaffCaseView>(await staff(h, 'GET', `/api/staff/cases/${caseId}`))
    expect(view.timeline.map((entry) => entry.type)).toEqual(['case.opened'])
    expect((await staff(h, 'GET', '/api/staff/cases/case_unknown')).status).toBe(404)
  })

  it('validates analytics report and range', async () => {
    const h = createHarness()
    expect((await staff(h, 'GET', '/api/staff/analytics/everything')).status).toBe(400)
    expect((await staff(h, 'GET', '/api/staff/analytics/coverage?from=2026-11-28T00:00:00Z&to=2026-11-01T00:00:00Z')).status).toBe(400)
    expect((await staff(h, 'GET', '/api/staff/analytics/coverage?from=yesterday')).status).toBe(400)
    expect((await staff(h, 'GET', '/api/staff/analytics/coverage?from=2020-01-01T00:00:00Z&to=2026-11-01T00:00:00Z')).status).toBe(400)
    const ok = await staff(h, 'GET', '/api/staff/analytics/punctuality?from=2026-11-01T00:00:00Z&to=2026-11-28T00:00:00Z')
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual([])
    expect(h.analytics.ranges).toEqual([{ from: '2026-11-01T00:00:00.000Z', to: '2026-11-28T00:00:00.000Z' }])
  })

  it('streams the inbox after every batch', async () => {
    const h = createHarness()
    const cookie = await h.staffCookie()
    const response = await h.app.fetch(json('GET', '/api/staff/stream', undefined, { cookie }))
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    const decoder = new TextDecoder()
    let text = ''
    while (!text.includes('\n\n')) text += decoder.decode((await reader.read()).value)
    expect(text).toContain('event: inbox')
    expect(text).toContain('"openCases":0')
    await openCase(h)
    while (!text.includes('"openCases":1')) text += decoder.decode((await reader.read()).value)
    await reader.cancel()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.engine.listenerCount()).toBe(0)
  })

  it('serves media to staff only', async () => {
    const h = createHarness()
    const stored = await h.deps.media.put({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: false })
    expect((await h.app.fetch(json('GET', `/api/staff/media/${stored.id}`))).status).toBe(401)
    const response = await staff(h, 'GET', `/api/staff/media/${stored.id}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/jpeg')
    const range = await h.app.fetch(json('GET', `/api/staff/media/${stored.id}`, undefined, { cookie: await h.staffCookie(), range: 'bytes=1-2' }))
    expect(range.status).toBe(206)
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(new Uint8Array([0xd8, 0xff]))
  })
})
