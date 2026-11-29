import { jpegWithMetadata, marksIn } from '@adapters/gemini/media-samples'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { asId, isoTime } from '@core/contracts'
import type { CaseId, EventPayload, IsoTime, KnowledgeId, NewEvent, QuestionId, QuestionSubject, ReservationId, RuleProposalId } from '@core/contracts'
import type { StaffAnswerDraft, StaffCaseView, StaffInboxView } from '@core/contracts'
import { createRateLimiter } from '@server/security'
import { testClock } from '@server/security/test-support'
import { LOGIN_RATE } from './app'
import { MAX_STREAMS_PER_SESSION } from './staff'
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

it('reports the optional phone capability only for an authenticated, existing desk case', async () => {
  const h = createHarness()
  const id = await openCase(h)
  const path = '/api/staff/cases/' + id + '/phone'
  expect((await h.app.fetch(json('GET', path))).status).toBe(401)
  expect(await (await staff(h, 'GET', path)).json()).toEqual({ configured: false })
  expect((await staff(h, 'GET', '/api/staff/cases/unknown/phone')).status).toBe(404)
  expect((await h.app.fetch(json('GET', '/api/phone/web/unknown'))).status).toBe(404)

  const phone = new Hono().get('*', c => c.json({ configured: true }))
  const configured = createHarness({ mount: [{ path: '/api/staff/cases/:caseId/phone', app: phone }] })
  expect(await (await staff(configured, 'GET', path)).json()).toEqual({ configured: true })
})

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

  /** The login limiter of the composition root, on a clock the test moves. */
  function productionLogin() {
    const clock = testClock()
    const h = createHarness({ rateCapacity: 300, app: { loginLimiter: createRateLimiter({ ...LOGIN_RATE, clock }) } })
    const attempt = async (passcode: string, address: string): Promise<number> =>
      (await h.app.fetch(json('POST', '/api/staff/login', { passcode }, { ...BACKOFFICE, 'cf-connecting-ip': address }))).status
    return { h, clock, attempt }
  }

  it('rate-limits login attempts per client address: six at once, then one every ten seconds', async () => {
    const { clock, attempt } = productionLogin()
    const statuses: number[] = []
    for (let i = 0; i < 8; i += 1) statuses.push(await attempt('wrong', '10.1.1.1'))
    expect(statuses).toEqual([401, 401, 401, 401, 401, 401, 429, 429])
    // An address that has used up its attempts is refused before the passcode is looked at, right or wrong.
    expect(await attempt(PASSCODE, '10.1.1.1')).toBe(429)
    expect(await attempt('wrong', '10.2.2.2')).toBe(401)
    clock.advance(10_000)
    expect(await attempt(PASSCODE, '10.1.1.1')).toBe(200)
  })

  it('access-5: one IPv6 /64 is one client, however many addresses it uses', async () => {
    const { attempt } = productionLogin()
    const statuses: number[] = []
    for (let i = 0; i < 8; i += 1) statuses.push(await attempt('wrong', `2001:db8:5:5::${(i + 1).toString(16)}`))
    expect(statuses).toEqual([401, 401, 401, 401, 401, 401, 429, 429])
    expect(await attempt('wrong', '2001:db8:5:6::1')).toBe(401)
  })

  it('access-5: wrong passcodes from rotating addresses never lock out the right passcode', async () => {
    const { h, clock, attempt } = productionLogin()
    // The audit's run: 30 wrong attempts from fresh /64s, then one more every 2 s for a minute.
    const wrong: number[] = []
    for (let i = 0; i < 30; i += 1) wrong.push(await attempt('wrong', `2001:db8:${(i + 1).toString(16)}::1`))
    const right: number[] = []
    for (let second = 0; second < 60; second += 2) {
      clock.advance(2000)
      wrong.push(await attempt('wrong', `2001:db8:${(100 + second).toString(16)}::1`))
      right.push(await attempt(PASSCODE, `198.51.100.${second + 1}`))
    }
    expect(right).toEqual(Array.from({ length: 30 }, () => 200))
    // The guesser is told to slow down once wrong passcodes have used up their common budget, and the log says so
    // (once a minute at most, without an address).
    expect(wrong.slice(0, 12)).toEqual(Array.from({ length: 12 }, () => 401))
    expect(wrong.filter((status) => status === 429).length).toBeGreaterThan(30)
    expect(h.logger.calls.filter((call) => call.message === 'staff.login_guessing')).toEqual([{ level: 'warn', message: 'staff.login_guessing', fields: {} }])
  })

  it('charges a login to its own limiter and not to the shared bucket', async () => {
    const clock = testClock()
    const h = createHarness({ rateCapacity: 3, app: { loginLimiter: createRateLimiter({ ...LOGIN_RATE, clock }) } })
    const login = () => h.app.fetch(json('POST', '/api/staff/login', { passcode: PASSCODE }, { ...BACKOFFICE, 'cf-connecting-ip': '10.3.3.3' }))
    // The shared bucket holds three tokens here. Each request costs the address one read (apiGuard); the login
    // adds nothing to that, where it used to take fifty.
    expect((await login()).status).toBe(200)
    expect((await login()).status).toBe(200)
    expect((await login()).status).toBe(200)
    expect((await login()).status).toBe(429)
  })

  it('replays an acknowledged chat retry once, scoped to the case and owning session', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const path = '/api/staff/cases/' + caseId
    const mine = { cookie: await h.staffCookie(), ...BACKOFFICE }
    const other = { cookie: await h.staffCookie(), ...BACKOFFICE }
    const message = { text: 'The spare key is ready.', requestId: '66e45023-68df-4ee9-b63e-d576f29a7357' }
    const send = (headers: typeof mine, input = message) => h.app.fetch(json('POST', path + '/messages', input, headers))
    const control = async (headers: typeof mine) => (await (await h.app.fetch(json('GET', path, undefined, headers))).json() as StaffCaseView).staffControl
    expect(await control(mine)).toBe('available')
    expect((await send(mine)).status).toBe(409)
    expect((await h.app.fetch(json('POST', path + '/takeover', {}, mine))).status).toBe(200)
    expect(await control(mine)).toBe('mine')
    expect(await control(other)).toBe('other')
    const posts = await Promise.all([send(mine), send(mine)])
    expect(posts.map(response => response.status)).toEqual([200, 200])
    expect((await send(mine, { ...message, text: 'Different reply' })).status).toBe(409)
    expect((await send(other)).status).toBe(409)
    expect(h.engine.events.filter(event => event.payload.type === 'staff.message_sent')).toHaveLength(1)
  })

  it('returns an owned chat directly and rejects a stale handback after a call starts', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const path = '/api/staff/cases/' + caseId
    const headers = { cookie: await h.staffCookie(), ...BACKOFFICE }
    const post = (action: string) => h.app.fetch(json('POST', path + '/' + action, { via: 'chat' }, headers))
    const view = async () => (await (await h.app.fetch(json('GET', path, undefined, headers))).json()) as StaffCaseView
    expect((await post('takeover')).status).toBe(200)
    expect((await view()).canReturnChat).toBe(true)
    expect((await post('return')).status).toBe(200)
    expect((await view()).staffControl).toBe('available')
    expect((await post('takeover')).status).toBe(200)
    await h.engine.submit([system({ type: 'case.handed_over', caseId, reason: 'guest_requested', summary: [] })])
    expect((await view()).canReturnChat).toBeUndefined()
    expect((await post('return')).status).toBe(409)
    expect(lastPayload(h)?.type).toBe('case.handed_over')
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
    const quoteRequest = '/api/staff/questions/q_waiting/request-quote'
    expect((await h.app.fetch(json('POST', quoteRequest, {}, { cookie }))).status).toBe(403)
    expect((await h.app.fetch(json('POST', quoteRequest, {}, BACKOFFICE))).status).toBe(401)
    expect(h.engine.events.length).toBe(before)
  })
})

describe('staff routes append the documented events', () => {
  it('takes over, writes and returns a case', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    const cookie = await h.staffCookie()
    const post = (suffix: string, data: unknown = {}) => h.app.fetch(json('POST', `/api/staff/cases/${caseId}/${suffix}`, data, { cookie, ...BACKOFFICE }))
    expect((await post('takeover')).status).toBe(200)
    expect(lastPayload(h)).toMatchObject({ type: 'case.taken_over', caseId, staffId: expect.any(String) })
    expect(h.engine.events.at(-1)?.actor).toEqual({ kind: 'staff', staffId: 's_1' })
    expect((await staff(h, 'POST', `/api/staff/cases/${caseId}/takeover`)).status).toBe(409)
    expect((await staff(h, 'POST', `/api/staff/cases/${caseId}/messages`, {text:'Other session'})).status).toBe(409)
    expect((await staff(h, 'POST', `/api/staff/cases/${caseId}/return`)).status).toBe(409)
    expect(await (await post('messages', {text:'I am on it.'})).json()).toEqual({ok:true})
    expect(lastPayload(h)).toMatchObject({ type: 'staff.message_sent', caseId, staffId: 's_1', text: 'I am on it.' })
    expect((await post('return', {note:'Plumber booked'})).status).toBe(200)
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

  it.each([
    { kind: 'contractor_cost', ticketId: asId('t_quote'), awaitingOffer: true },
    {
      kind: 'external_contractor', ticketId: asId('t_quote'),
      quote: {
        enquiryEffectId: asId('e_quote'), messageId: asId('msg_quote'),
        receivedAt: isoTime(new Date('2026-11-28T10:00:00Z')),
        source: 'Thursday at 15:00 for 65 EUR.',
        options: [{
          label: 'Thursday',
          window: {
            from: isoTime(new Date('2026-12-03T15:00:00Z')),
            to: isoTime(new Date('2026-12-03T16:00:00Z')),
          },
          cost: { currency: 'EUR', amountMinor: 6500 },
        }],
      },
    },
  ] satisfies QuestionSubject[])('keeps a $kind quote decision scoped to its case', async (subject) => {
    const h = createHarness()
    const caseId = await openCase(h)
    const questionId = asId<QuestionId>('q_quote_decision')
    await h.engine.submit([system({
      type: 'question.asked',
      questionId,
      caseIds: [caseId],
      kind: 'approval',
      subject,
      team: 'local_ops',
      urgency: 'now',
      text: 'Approve this contractor?',
      why: 'The desk is handling this availability request.',
      bundleKey: 'quote-decision',
      scopeHint: { level: 'building', buildingId: asId('b_north') },
    })])
    const path = `/api/staff/questions/${questionId}/answer`
    const answer = { via: 'tap', answerText: 'Decline this request', understoodAs: 'Decline this request', decision: 'reject' }
    const building = { level: 'building', buildingId: 'b_north' }
    const originalCount = h.engine.events.length
    expect((await staff(h, 'POST', path, { ...answer, store: { as: 'precedent', scope: building } })).status).toBe(409)
    expect((await staff(h, 'POST', path, { ...answer, store: { as: 'none', scope: building } })).status).toBe(409)
    expect(h.engine.events).toHaveLength(originalCount)

    const store = { as: 'none', scope: { level: 'case' } }
    expect((await staff(h, 'POST', path, { ...answer, store })).status).toBe(200)
    expect(lastPayload(h)).toMatchObject({ type: 'question.answered', questionId, decision: 'reject', store })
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

  it('adds calls to the inbox only when calling is configured, with staff paths and no guest contact', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    expect('calls' in await body<StaffInboxView>(await staff(h, 'GET', '/api/staff/inbox'))).toBe(false)
    h.deps.phoneCallsWaiting = () => []
    expect((await body<StaffInboxView>(await staff(h, 'GET', '/api/staff/inbox'))).calls).toEqual([])
    const reads: number[] = []
    h.deps.phoneCallsWaiting = () => {
      reads.push(h.engine.events.length)
      return [
        { caseId, kind: 'browser', state: 'connected', since: '2026-11-28T11:58:00.000Z' as IsoTime },
        { caseId: asId<CaseId>('case_unknown'), kind: 'browser', state: 'waiting', since: '2026-11-28T11:59:30.000Z' as IsoTime },
        { caseId, kind: 'whatsapp_ai', state: 'waiting', since: '2026-11-28T11:59:00.000Z' as IsoTime },
      ]
    }
    expect((await h.app.fetch(json('GET', '/api/staff/inbox'))).status).toBe(401)
    expect(reads).toEqual([])
    const before = h.engine.events.length
    const view = await body<StaffInboxView>(await staff(h, 'GET', '/api/staff/inbox'))
    expect(view.calls).toEqual([{
      caseId, unitLabel: 'Flat A', buildingName: 'North House', guestName: 'Guest One',
      kind: 'browser', state: 'connected', since: '2026-11-28T11:58:00.000Z', joinPath: '/staff/case/' + caseId + '#call',
    }])
    expect(JSON.stringify(view.calls)).not.toContain('+49')
    expect(h.engine.events.length).toBe(before)
    h.deps.phoneCallsWaiting = () => [{ caseId, kind: 'whatsapp_ai', state: 'waiting', since: '2026-11-28T11:59:00.000Z' as IsoTime }]
    expect((await body<StaffInboxView>(await staff(h, 'GET', '/api/staff/inbox'))).calls?.[0]?.joinPath).toBe('/staff/case/' + caseId + '/whatsapp-call')
    h.deps.phoneCallsWaiting = () => { throw new Error('unavailable') }
    const failed = await staff(h, 'GET', '/api/staff/inbox')
    expect(failed.status).toBe(200)
    expect('calls' in await body<StaffInboxView>(failed)).toBe(false)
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

  it('enriches analytics repeats and punctuality rows with human building, unit and contractor names', async () => {
    const h = createHarness()
    const { createPseudonymizer } = await import('@server/security')
    const [building] = h.deps.directory.listBuildings()
    const [unit] = h.deps.directory.listUnitsInBuilding(building.id)
    const [contractor] = h.deps.directory.listContractors()
    const contractorKey = createPseudonymizer(h.deps.config.secrets.pseudonym).pseudonym('contractor', contractor.id)
    h.deps.analytics.repeatReports = async () => [{ buildingId: building.id, unitId: unit.id, category: 'heating', cases: 3, reopened: 1 }]
    h.deps.analytics.contractorPunctuality = async () => [{ contractorKey, jobs: 4, medianMinutesToAccept: 12, onTimeShare: 0.75, reopenedShare: 0 }]

    const repeats = await staff(h, 'GET', '/api/staff/analytics/repeats?from=2026-11-01T00:00:00Z&to=2026-11-28T00:00:00Z')
    expect(repeats.status).toBe(200)
    expect(await repeats.json()).toEqual([
      expect.objectContaining({ buildingId: building.id, unitId: unit.id, buildingName: building.name, unitLabel: unit.label }),
    ])

    const punctuality = await staff(h, 'GET', '/api/staff/analytics/punctuality?from=2026-11-01T00:00:00Z&to=2026-11-28T00:00:00Z')
    expect(punctuality.status).toBe(200)
    expect(await punctuality.json()).toEqual([
      expect.objectContaining({ contractorKey, contractorName: contractor.name }),
    ])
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

  it('serves a cold gallery of legacy photos concurrently with metadata stripped from each response', async () => {
    const h = createHarness()
    const cookie = await h.staffCookie()
    const photo = await h.deps.media.put({ bytes: jpegWithMetadata(), mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: false })
    const responses = await Promise.all(Array.from({ length: 8 }, () =>
      h.app.fetch(json('GET', `/api/staff/media/${photo.id}`, undefined, { cookie })),
    ))
    for (const response of responses) {
      expect(response.status).toBe(200)
      expect(marksIn(new Uint8Array(await response.arrayBuffer()))).toEqual([])
    }
  })

  it('serves media to staff only', async () => {
    const h = createHarness()
    const stored = await h.deps.media.put({ bytes: jpegWithMetadata(), mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: false })
    expect((await h.app.fetch(json('GET', `/api/staff/media/${stored.id}`))).status).toBe(401)
    const response = await staff(h, 'GET', `/api/staff/media/${stored.id}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/jpeg')
    const displayed = new Uint8Array(await response.arrayBuffer())
    expect(marksIn(displayed)).toEqual([])
    const range = await h.app.fetch(json('GET', `/api/staff/media/${stored.id}`, undefined, { cookie: await h.staffCookie(), range: 'bytes=1-2' }))
    expect(range.status).toBe(206)
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(new Uint8Array([0xd8, 0xff]))
  })
})

describe('access-6: ids named like members of Object.prototype', () => {
  const INHERITED = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf']

  it('are unknown cases to every case route, and nothing is appended', async () => {
    const h = createHarness()
    await openCase(h)
    const before = h.engine.events.length
    for (const id of INHERITED) {
      expect((await staff(h, 'GET', `/api/staff/cases/${id}`)).status, id).toBe(404)
      expect((await staff(h, 'POST', `/api/staff/cases/${id}/takeover`, {})).status, id).toBe(404)
      expect((await staff(h, 'POST', `/api/staff/cases/${id}/return`, {})).status, id).toBe(404)
      expect((await staff(h, 'POST', `/api/staff/cases/${id}/messages`, { text: 'Hello' })).status, id).toBe(404)
    }
    expect(h.engine.events.length).toBe(before)
  })

  it('are unknown questions, knowledge entries and rule proposals', async () => {
    const h = createHarness()
    const caseId = await openCase(h)
    await askQuestion(h, caseId)
    const before = h.engine.events.length
    const answer = { via: 'text', answerText: 'Under the sink', understoodAs: 'Under the sink.', store: { as: 'none', scope: { level: 'case' } } }
    for (const id of INHERITED) {
      expect((await staff(h, 'POST', `/api/staff/questions/${id}/interpret`, { text: 'Under the sink' })).status, id).toBe(404)
      expect((await staff(h, 'POST', `/api/staff/questions/${id}/answer`, answer)).status, id).toBe(404)
      expect((await staff(h, 'POST', `/api/staff/knowledge/${id}/retire`, { reason: 'outdated' })).status, id).toBe(404)
      expect((await staff(h, 'POST', `/api/staff/rules/${id}/decide`, { approved: true })).status, id).toBe(404)
    }
    expect(h.engine.events.length).toBe(before)
    expect(h.engine.calls.filter((call) => call.method === 'interpretStaffAnswer')).toEqual([])
  })

  it('never reach a mounted app as a path parameter', async () => {
    const reached: string[] = []
    const voice = new Hono()
    voice.all('/api/staff/cases/:caseId/call', (c) => {
      reached.push(c.req.param('caseId'))
      return c.json({ ok: true })
    })
    voice.all('/api/staff/cases/:caseId/call/*', (c) => c.json({ ok: true }))
    const h = createHarness({ mount: [{ path: '/api/staff/cases/:caseId/call', app: voice }] })
    for (const id of INHERITED) {
      expect((await h.app.fetch(json('GET', `/api/staff/cases/${id}/call`))).status, id).toBe(404)
      expect((await h.app.fetch(json('POST', `/api/staff/cases/${id}/call/turns`, {}))).status, id).toBe(404)
    }
    expect((await h.app.fetch(json('GET', '/api/staff/cases/case_1/call'))).status).toBe(200)
    expect(reached).toEqual(['case_1'])
  })
})

describe('access-7: inbox streams per staff session', () => {
  it('are bounded: one more than the bound ends the oldest, and another session is not affected', async () => {
    const h = createHarness()
    const cookie = await h.staffCookie()
    const other = await h.staffCookie()
    const open = async (session: string) => {
      const response = await h.app.fetch(json('GET', '/api/staff/stream', undefined, { cookie: session }))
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
    const otherReader = await open(other)
    const readers = []
    for (let i = 0; i < MAX_STREAMS_PER_SESSION + 3; i += 1) readers.push(await open(cookie))
    await new Promise((resolve) => setTimeout(resolve, 30))
    // 100 streams from one session would be 100 subscriptions and 100 renders per batch; now it is the bound.
    expect(h.engine.listenerCount()).toBe(MAX_STREAMS_PER_SESSION + 1)
    expect(await ended(readers[0] as ReadableStreamDefaultReader<Uint8Array>)).toBe(true)
    expect(await ended(readers[2] as ReadableStreamDefaultReader<Uint8Array>)).toBe(true)
    expect(await ended(readers.at(-1) as ReadableStreamDefaultReader<Uint8Array>)).toBe(false)
    expect(await ended(otherReader)).toBe(false)
    // A stream that ends gives its place back.
    for (const reader of [...readers, otherReader]) await reader.cancel().catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(h.engine.listenerCount()).toBe(0)
  })
})
