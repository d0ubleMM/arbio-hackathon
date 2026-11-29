import { describe, expect, it } from 'vitest'
import { asId, isoTime } from '@core/contracts'
import type { ContractorId, HttpDeps, NewEvent, QuestionId, ReservationId, StaffAnswerRequest, StaffCallSignal, StaffInboxView, TicketId } from '@core/contracts'
import { createMemoryAnalytics, createMemorySink } from '@adapters/mock'
import { bundleKey } from '@core/knowledge/bundle'
import { reconcilerApi } from '@core/reconciler'
import { bundle } from '@core/reconciler/questions'
import { ARBIO } from '@core/reconciler/test-support'
import { buildContext } from '@core/decision/context'
import { allowedActions } from '@core/decision/menu'
import { visibilityApi } from '@core/visibility'
import { createEngine } from '@server/engine'
import { deferred, fakeCore, testDeps } from '@server/engine/test-support'
import { createRateLimiter, createTokenService } from '@server/security'
import { createApp } from '@server/http/app'
import { loadConfig } from '@server/config'
import { seedReference } from '@data/seed'
import { createStaffVoiceNavRoutes } from './routes'
import { createStaffVoiceTotpVerifier, decodeStaffVoiceTotpSecret } from './totp'
import type { ConfirmPendingResponse, FocusedUiItem, VoiceNavResponse } from './types'

const PREFIX = '/api/staff/voice-nav'
const LOGIN = 'desk-fixture-login'
const ORIGIN = 'https://staff.example.test'
const RFC_KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const RFC_CODE = '287082'
const store = { as: 'none', scope: { level: 'case' } } as const
const approve: StaffAnswerRequest = { via: 'tap', decision: 'approve', answerText: 'Approve', understoodAs: 'Approve', store }
const system = (payload: NewEvent['payload']): NewEvent => ({ actor: { kind: 'system', component: 'sim' }, payload })

async function rig(options: { demoMode?: boolean } = {}) {
  // Use the real store, fold, policy, visibility, effect delivery and quote reaction. Fixture tickets and
  // questions are explicitly opened in the tests, so suppress unrelated automatically derived tickets.
  const core = fakeCore({ reconcilerReact: reconcilerApi.react })
  core.visibility = visibilityApi
  const { deps, clock } = testDeps({ core })
  clock.set(new Date('2026-11-28T10:40:00Z'))
  deps.security.tokens = createTokenService({ appSecret: 'a'.repeat(40), staffPasscode: LOGIN, clock, directory: deps.directory })
  const engine = createEngine(deps)
  await engine.start()
  const opened = await engine.openCase({ reservationId: asId<ReservationId>(ARBIO.annaLoft31), channel: 'web', language: 'en' })
  const scenario = engine.world().cases[opened]
  const config = loadConfig({ DEMO_MODE: options.demoMode === false ? '0' : '1', STAFF_PASSCODE: LOGIN, APP_SECRET: 'a'.repeat(40), PSEUDONYM_SECRET: 'b'.repeat(40),
    PUBLIC_BASE_URL: ORIGIN, STAFF_VOICE_TOTP_SECRET: RFC_KEY })
  const factorClock = { now: () => new Date(59_000) }
  const phoneCalls: StaffCallSignal[] = []
  const httpDeps: HttpDeps = {
    phoneCallsWaiting: () => phoneCalls,
    engine, directory: deps.directory, playbooks: deps.playbooks, policyRules: deps.policyRules, clock,
    ids: deps.ids, media: deps.media, tokens: deps.security.tokens, uploadValidator: deps.security.uploadValidator,
    core: { visibility: core.visibility, knowledge: core.knowledge },
    rateLimiter: createRateLimiter({ capacity: 10_000, refillPerSecond: 0, clock }),
    contractorChannel: deps.channels.contractor, analytics: createMemoryAnalytics(createMemorySink()),
    staff: seedReference.staff, logger: deps.logger, config,
  }
  const recognition = deferred<string>()
  const audioStarted = deferred()
  const voiceQueued = deferred()
  const voiceEngine = { ...engine, submit: (...input: Parameters<typeof engine.submit>) => {
    if (input[2]?.atomic) voiceQueued.resolve()
    return engine.submit(...input)
  } }
  const voiceApp = createStaffVoiceNavRoutes({ ...httpDeps, engine: voiceEngine }, deps.security.redactor, {
    verifySecondFactor: createStaffVoiceTotpVerifier(decodeStaffVoiceTotpSecret(config.secrets.staffVoiceTotp!), factorClock),
    securityClock: factorClock,
    transcribe: async () => { audioStarted.resolve(); return recognition.promise },
  })
  const app = createApp({ ...httpDeps, mount: [{ path: PREFIX, app: voiceApp }] }, { webDistDir: '/nonexistent-web-dist' })
  function request(path: string, options: { body?: unknown; browser?: string; init?: RequestInit; native?: boolean } = {}) {
    const { body, browser, init, native } = options
    return app.fetch(new Request(`http://127.0.0.1${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...init,
      headers: {
        origin: ORIGIN,
        ...(native ? {} : { 'x-requested-with': 'backoffice' }),
        ...(browser === undefined ? {} : { cookie: browser }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...init?.headers,
      },
    }))
  }
  async function login() {
    const response = await request('/api/staff/login', { body: { passcode: LOGIN } })
    expect(response.status).toBe(200)
    return response.headers.get('set-cookie')!.split(';')[0]
  }
  function commandRequest(browser: string, text: string, focused: FocusedUiItem, pendingActionId?: string) {
    return request(`${PREFIX}/command`, { browser, body: {
      text, uiContext: { activeTab: focused.kind === 'question' ? 'questions' : 'cases', focused, language: 'en', pendingActionId },
    } })
  }
  async function command(browser: string, text: string, focused: FocusedUiItem, pendingActionId?: string): Promise<VoiceNavResponse> {
    const response = await commandRequest(browser, text, focused, pendingActionId)
    expect(response.status).toBe(200)
    return await response.json() as VoiceNavResponse
  }
  async function stage(browser: string, text: string, focused: FocusedUiItem) {
    const staged = await command(browser, text, focused)
    expect(staged.kind, JSON.stringify(staged)).toBe('stage_confirmation')
    if (staged.kind !== 'stage_confirmation') throw new Error(JSON.stringify(staged))
    return staged
  }
  function confirm(browser: string, pendingActionId: string, secondFactorPasscode?: string) {
    return request(`${PREFIX}/confirm`, { browser, body: { decision: 'confirm', pendingActionId, secondFactorPasscode } })
  }
  const caseFocus = { kind: 'case', id: opened } as const
  async function ask(id: string, values: Partial<Extract<NewEvent['payload'], { type: 'question.asked' }>> = {}) {
    const q = asId<QuestionId>(id)
    await engine.submit([system({ type: 'question.asked', questionId: q, kind: 'approval', caseIds: [opened],
      team: 'local_ops', urgency: 'now', subject: { kind: 'free' }, text: 'Approve the charge?',
      why: 'The office decides.', bundleKey: id, scopeHint: { level: 'building', buildingId: scenario.buildingId }, ...values })])
    return { kind: 'question', id: q } as const
  }
  async function openRepair(key: string) {
    const ticketId = asId<TicketId>(key)
    const contractorId = asId<ContractorId>(ARBIO.kowalczyk)
    const scope = { level: 'unit', unitId: scenario.unitId, buildingId: scenario.buildingId } as const
    await engine.submit([system({ type: 'ticket.created', ticketId, caseIds: [opened], scope,
      team: 'maintenance', skill: 'heating', category: 'heating', title: 'Heating repair', guestLabel: 'Heating repair',
      priority: 'high', needsAccess: false,
      brief: { problem: [], tried: [], equipment: [], evidence: [], access: { mode: 'unknown' }, missingEquipment: [], likelyParts: [] },
      derivedFrom: { playbookId: 'heating', playbookVersion: 1, workRuleId: 'repair_boiler_urgent' }, dedupeKey: key })])
    return { ticketId, contractorId, scope }
  }
  return { engine, deps, clock, request, login, command, stage, confirm, caseFocus, scenario, ask, recognition, audioStarted, voiceQueued, openRepair, phoneCalls }
}

describe('staff navigator through the mounted HTTP app and real engine writer', () => {
  it('authenticates both paths, preserves previews, and requires an independently provisioned, single-use authenticator code', async () => {
    const h = await rig()
    const left = await h.login()
    const right = await h.login()
    expect((await h.request(`${PREFIX}/capabilities`)).status).toBe(401)
    const caps = await h.request(`${PREFIX}/capabilities`, { browser: left })
    expect(caps.headers.get('cache-control')).toBe('private, no-store')
    expect(await caps.json()).toEqual({ localSttAvailable: true, commandsAvailable: true, secondFactorAvailable: true })
    expect((await h.request(`${PREFIX}/ranked`, { browser: left, init: { headers: { origin: 'https://elsewhere.test' } } })).status).toBe(403)
    const amount = { amountMinor: 40_000, currency: 'EUR' } as const
    const one = await h.ask('q_voice_factor', { amount })
    const staged = await h.stage(left, 'Approve', one)
    expect(staged).toMatchObject({ requiresSecondFactor: true, requiresTapOnly: true,
      effectPreview: { affectedCases: 1, amount, approvalTotal: amount, scopeLabel: expect.any(String) } })
    expect((await h.confirm(right, staged.pendingActionId, RFC_CODE)).status).toBe(403)
    expect((await h.confirm(left, staged.pendingActionId, LOGIN)).status).toBe(422)
    expect((await h.command(left, 'Yes', one, staged.pendingActionId)).kind).toBe('stage_confirmation')
    expect(h.engine.world().questions[one.id].status).toBe('open')
    const saved = await h.confirm(left, staged.pendingActionId, RFC_CODE)
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ committedEventTypes: ['question.answered'] })
    expect(h.engine.world().questions[one.id].answer?.via).toBe('voice')

    const two = await h.ask('q_voice_factor_again', { amount })
    const next = await h.stage(right, 'Approve', two)
    expect((await h.confirm(right, next.pendingActionId, RFC_CODE)).status).toBe(422)
    expect(h.engine.world().questions[two.id].status).toBe('open')
  })

  it('keeps another session of the same staff account usable after a failed-code lockout', async () => {
    const h = await rig()
    const first = await h.login()
    const second = await h.login()
    const amount = { amountMinor: 40_000, currency: 'EUR' } as const
    const one = await h.ask('q_factor_budget_one', { amount })
    const two = await h.ask('q_factor_budget_two', { amount })
    const failedFirst = await h.stage(first, 'Approve', one)
    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await h.confirm(first, failedFirst.pendingActionId, '000000')).status).toBe(422)
    }
    const failedAgain = await h.stage(first, 'Approve', one)
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await h.confirm(first, failedAgain.pendingActionId, '000000')).status).toBe(422)
    }
    expect((await h.confirm(first, failedAgain.pendingActionId, RFC_CODE)).status).toBe(429)
    const independent = await h.stage(second, 'Approve', two)
    expect((await h.confirm(second, independent.pendingActionId, RFC_CODE)).status).toBe(200)
    expect(h.engine.world().questions[one.id].status).toBe('open')
    expect(h.engine.world().questions[two.id].status).toBe('answered')
  })

  it('limits total guessing across new sessions of the shared authenticator account', async () => {
    const h = await rig()
    const amount = { amountMinor: 40_000, currency: 'EUR' } as const
    const question = await h.ask('q_aggregate_factor_budget', { amount })
    for (let session = 0; session < 5; session++) {
      const browser = await h.login()
      const first = await h.stage(browser, 'Approve', question)
      for (let attempt = 0; attempt < 3; attempt++) {
        expect((await h.confirm(browser, first.pendingActionId, '000000')).status).toBe(422)
      }
      const second = await h.stage(browser, 'Approve', question)
      for (let attempt = 0; attempt < 2; attempt++) {
        expect((await h.confirm(browser, second.pendingActionId, '000000')).status).toBe(422)
      }
    }
    const browser = await h.login()
    const staged = await h.stage(browser, 'Approve', question)
    const blocked = await h.confirm(browser, staged.pendingActionId, RFC_CODE)
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('retry-after')).toBe('300')
    expect(h.engine.world().questions[question.id].status).toBe('open')
  })

  it('leaves a valid code available when the queued approval loses its target', async () => {
    const h = await rig()
    const browser = await h.login()
    const amount = { amountMinor: 40_000, currency: 'EUR' } as const
    const one = await h.ask('q_factor_stale', { amount })
    const two = await h.ask('q_factor_available', { amount })
    const staged = await h.stage(browser, 'Approve', one)
    const range = deferred()
    const writer = h.engine.withMediaWriter(() => range.promise)
    const removal = h.engine.submit([system({
      type: 'question.withdrawn', questionId: one.id, reason: 'no_longer_needed',
    })])
    const conflicting = h.confirm(browser, staged.pendingActionId, RFC_CODE)
    await h.voiceQueued.promise
    range.resolve()
    await writer
    await removal
    expect((await conflicting).status).toBe(409)
    const current = await h.stage(browser, 'Approve', two)
    expect((await h.confirm(browser, current.pendingActionId, RFC_CODE)).status).toBe(200)
  })

  it('rejects a guest message from a resolved case route while another case is open', async () => {
    const h = await rig()
    const browser = await h.login()
    const openCase = await h.engine.openCase({ reservationId: asId<ReservationId>(ARBIO.sarahBalcony21), channel: 'web', language: 'en' })
    await h.engine.submit([system({ type: 'case.resolved', caseId: h.caseFocus.id, confirmedBy: 'staff' })])
    const command = await h.command(browser, 'Tell them the plumber comes at four', h.caseFocus)
    expect(command).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
    expect(h.engine.eventsOfCase(openCase).some(({ payload }) => payload.type === 'staff.message_sent')).toBe(false)
  })

  it('retains an actual staff-owned call when the same operator requests a desk handback', async () => {
    const h = await rig()
    const browser = await h.login()
    const staff = h.deps.security.tokens.verifyStaffSession(browser.split('=')[1])!
    await h.engine.submit([{ actor: { kind: 'staff', staffId: staff.staffId }, payload: {
      type: 'case.taken_over', caseId: h.caseFocus.id, staffId: asId(staff.sessionRef!),
    } }])
    const denied = await h.command(browser, 'Return to agent', h.caseFocus)
    expect(denied).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
    expect(await h.command(browser, 'Take over', h.caseFocus)).toMatchObject({ kind: 'no_op' })
    expect(h.engine.world().cases[h.caseFocus.id].owner.kind).toBe('staff')
  })

  it('keeps a newer desk call on its own controls when call presence changes after staging', async () => {
    const h = await rig()
    const browser = await h.login()
    const staged = await h.stage(browser, 'Take over', h.caseFocus)
    h.phoneCalls.push({ caseId: h.caseFocus.id, state: 'connected', kind: 'browser', since: isoTime(h.clock.now()) })
    expect((await h.confirm(browser, staged.pendingActionId)).status).toBe(409)
    expect(await h.command(browser, 'Take over', h.caseFocus)).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
    expect(h.engine.world().cases[h.caseFocus.id].owner.kind).toBe('agent')
  })

  it('keeps a building-management call question open for call review', async () => {
    const h = await rig()
    const browser = await h.login()
    const { ticketId } = await h.openRepair('t_contact_review')
    const ticket = h.engine.world().tickets[ticketId]
    const question = await h.ask('q_contact_review', { kind: 'exception', ticketId, text: 'Call the building manager',
      bundleKey: bundle({ knowledge: { bundleKey } }, ticket, 'exception', 'building_management_call') })
    const inboxResponse = await h.request('/api/staff/inbox', { browser })
    const inbox = await inboxResponse.json() as StaffInboxView
    expect(inbox.questions.find(({ questionId }) => questionId === question.id)?.contactCall?.kind).toBe('building_management')
    expect(await h.command(browser, 'Reject', question)).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
    expect(h.engine.world().questions[question.id].status).toBe('open')
  })

  it('rechecks the queued mutation against a colleague taking ownership and stores a redacted handoff without unblocking a question', async () => {
    const h = await rig()
    const browser = await h.login()
    const colleague = await h.login()
    const q = await h.ask('q_still_waiting')
    const staged = await h.stage(browser, 'Tell the guest the team is investigating', h.caseFocus)
    const range = deferred()
    const writer = h.engine.withMediaWriter(() => range.promise)
    const colleagueSession = h.deps.security.tokens.verifyStaffSession(colleague.split('=')[1])!
    const takeover = h.engine.submit([{ actor: { kind: 'staff', staffId: colleagueSession.staffId },
      payload: { type: 'case.taken_over', caseId: h.caseFocus.id, staffId: asId(colleagueSession.sessionRef!), via: 'chat' } }])
    const conflicting = h.confirm(browser, staged.pendingActionId)
    await h.voiceQueued.promise
    range.resolve()
    await writer
    await takeover
    const denied = await conflicting
    expect(denied.status).toBe(409)
    expect((await denied.json() as ConfirmPendingResponse)).toMatchObject({ reason: 'stale_state' })
    expect(h.engine.eventsOfCase(h.caseFocus.id).some(({ payload }) => payload.type === 'staff.message_sent')).toBe(false)
    expect(h.engine.world().cases[h.caseFocus.id].owner).toEqual({ kind: 'staff', staffId: colleagueSession.sessionRef })

    const guide = await h.stage(colleague, 'Ask the guest for a photo. Ask test@example.org first.', h.caseFocus)
    const guided = await h.confirm(colleague, guide.pendingActionId)
    expect(await guided.json()).toMatchObject({ ok: true, committedEventTypes: ['case.returned_to_agent'] })
    const after = h.engine.world()
    expect(after.cases[h.caseFocus.id].status).toBe('waiting_staff')
    expect(after.questions[q.id].status).toBe('open')
    expect(after.cases[h.caseFocus.id].notes.at(-1)).toMatchObject({ kind: 'staff_return', text: expect.stringContaining('request_media') })
    const context = buildContext(after, h.caseFocus.id, { ...h.deps, ...h.deps.core }, h.deps.security.redactor, [])
    expect(context.staffReturnNote).toContain('[EMAIL]')
    expect(context.staffReturnNote).not.toContain('@example.org')
    const action = { type: 'ask_guest', factKey: 'problem' } as const
    await h.engine.submit([system({ type: 'decision.recorded', caseId: h.caseFocus.id,
      decisionId: asId('decision_staff_handoff'), allowed: [action], chosen: action, confidence: 1,
      rationale: 'Fixture', model: { provider: 'fixture', model: 'local' },
      policy: { outcome: 'allow', ruleIds: [], reasons: [] }, executed: true })])
    const afterDecision = h.engine.world()
    expect(buildContext(afterDecision, h.caseFocus.id, { ...h.deps, ...h.deps.core }, h.deps.security.redactor, []).staffReturnNote).toBeUndefined()
    expect(afterDecision.cases[h.caseFocus.id].notes.some(({ kind }) => kind === 'staff_return')).toBe(true)
  })

  it('keeps a pending guest reply in place and carries the redacted note into the next agent turn', async () => {
    const h = await rig()
    const browser = await h.login()
    const caseId = h.caseFocus.id
    await h.engine.submit([{
      actor: { kind: 'agent', component: 'decision' },
      payload: { type: 'agent.message_sent', caseId, messageId: asId('message_waiting_for_guest'),
        text: 'Is the heating working?', kind: 'question' },
    }])
    expect(h.engine.world().cases[caseId].status).toBe('waiting_guest')
    const takeover = await h.stage(browser, 'Take over', h.caseFocus)
    expect((await h.confirm(browser, takeover.pendingActionId)).status).toBe(200)
    const guide = await h.stage(browser, 'Ask the guest for a photo. Avoid test@example.org.', h.caseFocus)
    expect((await h.confirm(browser, guide.pendingActionId)).status).toBe(200)
    const core = { ...h.deps, ...h.deps.core }
    const waiting = h.engine.world()
    expect(waiting.cases[caseId].status).toBe('waiting_guest')
    expect(allowedActions(waiting, caseId, core)).toEqual([])
    await h.engine.submit([{
      actor: { kind: 'guest', reservationId: h.scenario.reservationId },
      payload: { type: 'guest.message_received', caseId, messageId: asId('message_guest_reply'),
        text: 'It is still cold.', via: 'chat', mediaIds: [] },
    }])
    const due = h.engine.world()
    expect(allowedActions(due, caseId, core).length).toBeGreaterThan(0)
    const context = buildContext(due, caseId, core, h.deps.security.redactor)
    expect(context.staffReturnNote).toContain('[EMAIL]')
    expect(context.staffReturnNote).toContain('request_media')
  })

  it('supersedes a slower audio command before it can replace the newer preview', async () => {
    const h = await rig()
    const browser = await h.login()
    const previous = h.request(`${PREFIX}/command`, { browser, init: {
      method: 'POST', body: new Uint8Array([1]),
      headers: { 'content-type': 'audio/wav', 'x-ui-context': JSON.stringify({ activeTab: 'cases', focused: h.caseFocus, language: 'en' }) },
    } })
    await h.audioStarted.promise
    const current = await h.stage(browser, 'Tell the guest the team is on it', h.caseFocus)
    h.recognition.resolve('Take over')
    expect((await previous).status).toBe(409)
    expect((await h.confirm(browser, current.pendingActionId)).status).toBe(200)
    expect(h.engine.eventsOfCase(h.caseFocus.id).filter(({ payload }) => payload.type === 'staff.message_sent')).toHaveLength(1)
  })

  it('exposes the disabled navigator when a non-demo server has no Gemini model configured', async () => {
    const h = await rig({ demoMode: false })
    const browser = await h.login()
    const capabilities = await h.request(`${PREFIX}/capabilities`, { browser })
    expect(await capabilities.json()).toMatchObject({ commandsAvailable: false, localSttAvailable: false })
    const command = await h.request(`${PREFIX}/command`, { browser, body: {
      text: 'Approve', uiContext: { activeTab: 'questions', language: 'en' },
    } })
    expect(command.status).toBe(503)
  })

  it('requires a second factor for an unsolicited unpriced engagement and allows a decline during a quote wait', async () => {
    const h = await rig()
    const browser = await h.login()
    const { ticketId, contractorId } = await h.openRepair('ticket_voice_cancel_enquiry')
    const focus = await h.ask('q_hold_then_reject', { subject: { kind: 'external_contractor', ticketId, contractorId }, ticketId })
    const unpriced = await h.stage(browser, 'Approve', focus)
    expect(unpriced).toMatchObject({ requiresSecondFactor: true, requiresTapOnly: true,
      effectPreview: { note: 'No amount has been quoted.' } })
    expect((await h.command(browser, 'Yes', focus, unpriced.pendingActionId)).kind).toBe('stage_confirmation')
    expect((await h.command(browser, 'Do not approve', focus)).kind).toBe('no_op')
    const requestQuote = await h.stage(browser, 'Request a quote first', focus)
    expect((await h.confirm(browser, requestQuote.pendingActionId)).status).toBe(200)
    const requested = Object.values(h.engine.world().effects).find(({ request }) => request.purpose === 'availability_enquiry')!
    expect(requested.status).toBe('delivered')
    expect((await h.request(`/api/staff/questions/${focus.id}/answer`, { browser, body: approve })).status).toBe(409)
    const declined = await h.stage(browser, 'Reject', focus)
    expect((await h.confirm(browser, declined.pendingActionId)).status).toBe(200)
    const enquiry = { ticketId, effectId: requested.id, contractorId }
    await h.engine.submit([system({ type: 'external.message_received', messageId: asId('message_after_quote_decline'), availabilityEnquiry: enquiry,
      party: { name: 'Contractor', role: 'technician' }, channel: 'phone', text: 'Today at 16:00 for 180 EUR.', relatesTo: { ticketId }, mediaIds: [] })])
    expect(h.engine.world().questions[focus.id].answer?.decision).toBe('reject')
    expect(Object.values(h.engine.world().questions).some((q) => q.status === 'open' && q.ticketId === ticketId)).toBe(false)
    expect(h.engine.world().tickets[ticketId].status).toBe('open')

    const renewed = await h.ask('q_renew_quote_after_decline', { subject: { kind: 'external_contractor', ticketId, contractorId }, ticketId })
    const refreshed = await h.request('/api/staff/inbox', { browser })
    const newCard = (await refreshed.json() as StaffInboxView).questions.find((q) => q.questionId === renewed.id)
    expect(newCard).toMatchObject({ canRequestQuote: true })
    expect(newCard?.awaitingOffer).toBeUndefined()
    const renewedPreview = await h.stage(browser, 'Request a quote first', renewed)
    expect((await h.confirm(browser, renewedPreview.pendingActionId)).status).toBe(200)
    const enquiries = Object.values(h.engine.world().effects).filter(({ request }) => request.purpose === 'availability_enquiry')
    expect(enquiries).toHaveLength(2)
    expect(enquiries[1]).toMatchObject({ status: 'delivered', request: { relatesTo: { questionId: renewed.id } } })
  })

  it('keeps the roster call-out fee separate from the normal-rate option', async () => {
    const h = await rig()
    const browser = await h.login()
    const { ticketId, contractorId, scope } = await h.openRepair('ticket_voice_callout')
    const amount = { amountMinor: 40_000, currency: 'EUR' } as const
    const now = 'Now, with the listed €400 call-out fee'
    const regular = 'Monday at 08:00, the next working slot at the normal rate'
    const q = await h.ask('q_voice_callout', {
      subject: { kind: 'contractor_cost', ticketId, contractorId }, ticketId, amount, scopeHint: scope,
      options: [now, regular], proposal: { answer: regular, basis: 'Roster hours' },
      bundleKey: bundleKey({ kind: 'approval', topic: `contractor_cost_after_hours:${ticketId}`, scope }),
    })
    const immediate = await h.stage(browser, 'Select option one', q)
    expect(immediate).toMatchObject({ requiresSecondFactor: true, effectPreview: { amount, approvalTotal: amount } })
    expect(immediate.summary).toContain(now)
    const later = await h.stage(browser, 'Accept proposal', q)
    expect(later.requiresSecondFactor).toBe(false)
    expect(later.summary).toContain(regular)
    expect(later.effectPreview.amount).toBeUndefined()
    expect(later.effectPreview.approvalTotal).toBeUndefined()
    expect((await h.confirm(browser, later.pendingActionId)).status).toBe(200)
    const saved = h.engine.world().questions[q.id].answer
    expect(saved).toMatchObject({ value: regular, decision: 'approve', store })
    expect(saved?.amount).toBeUndefined()
  })

  it('requests a quote once without dispatch, then stages the contractor’s exact returned option and price', async () => {
    const h = await rig()
    const browser = await h.login()
    const { ticketId, contractorId } = await h.openRepair('ticket_voice_quote')
    const first = await h.ask('q_voice_quote', { subject: { kind: 'external_contractor', ticketId, contractorId }, ticketId })
    const requestQuote = await h.stage(browser, 'Ask availability and quote first', first)
    expect(requestQuote.effectPreview).toMatchObject({ affectedCases: 1, note: expect.stringMatching(/question stays open/i) })
    expect((await h.confirm(browser, requestQuote.pendingActionId)).status).toBe(200)
    expect((await h.request(`/api/staff/questions/${first.id}/request-quote`, { browser, init: { method: 'POST' } })).status).toBe(200)
    let state = h.engine.world()
    const enquiries = Object.values(state.effects).filter(({ request }) => request.purpose === 'availability_enquiry')
    expect(enquiries).toHaveLength(1)
    expect(enquiries[0].status).toBe('delivered')
    expect(state.questions[first.id].status).toBe('open')
    expect(state.tickets[ticketId].status).toBe('open')
    expect((await h.request(`/api/staff/questions/${first.id}/answer`, { browser, body: approve })).status).toBe(409)

    const receive = async (effectId: typeof enquiries[number]['id'], receiptId: string, text: string) => {
      const enquiry = { ticketId, effectId, contractorId }
      const messageId = asId<import('@core/contracts').MessageId>(receiptId)
      await h.engine.submit([system({ type: 'external.message_received', messageId, availabilityEnquiry: enquiry,
        party: { name: 'Contractor', role: 'technician' }, channel: 'phone', text, relatesTo: { ticketId }, mediaIds: [] })])
    }
    await receive(enquiries[0].id, 'message_incomplete_quote', 'I can check and reply shortly.')
    const incompleteResponse = await h.request('/api/staff/inbox', { browser })
    const incomplete = (await incompleteResponse.json() as StaffInboxView).questions.find((card) => card.quoteOptions !== undefined)!
    expect(incomplete).toMatchObject({ canRequestQuote: true, quoteOptions: [] })
    const manual = await h.stage(browser, 'option 1', { kind: 'question', id: incomplete.questionId })
    expect(manual.effectPreview).toMatchObject({ storeAs: 'none', storeScope: 'case' })
    expect(manual.effectPreview.amount).toBeUndefined()
    expect(manual.requiresTapOnly).toBe(false)
    expect(manual.summary).toContain(incomplete.options![0])
    await h.request('/api/staff/voice-nav/confirm', { browser, init: { method: 'POST', body: JSON.stringify({ pendingActionId: manual.pendingActionId, decision: 'cancel' }) } })

    expect((await h.request(`/api/staff/questions/${incomplete.questionId}/request-quote`, { browser, init: { method: 'POST' } })).status).toBe(200)
    const retry = Object.values(h.engine.world().effects).filter(({ request }) => request.purpose === 'availability_enquiry').at(-1)!
    expect(retry.id).not.toBe(enquiries[0].id)
    expect(retry.status).toBe('delivered')

    const amount = { amountMinor: 18_000, currency: 'EUR' } as const
    const from = isoTime(new Date('2026-11-28T15:00:00.000Z'))
    await receive(retry.id, 'message_voice_quote', 'Today at 16:00 for 180 EUR.')
    state = h.engine.world()
    expect(state.questions[first.id].status).toBe('withdrawn')
    const inboxResponse = await h.request('/api/staff/inbox', { browser })
    const inbox = await inboxResponse.json() as StaffInboxView
    const quote = inbox.questions.find((card) => card.quoteOptions !== undefined)!
    expect(quote.quoteOptions).toMatchObject([{ window: { from, to: from }, cost: amount }])
    const focus = { kind: 'question', id: quote.questionId } as const
    expect((await h.command(browser, 'Approve', focus)).kind).toBe('no_op')
    const selected = await h.stage(browser, 'Select option one', focus)
    expect(selected.effectPreview).toMatchObject({ amount, approvalTotal: amount, storeAs: 'none', affectedCases: 1 })
    expect(selected.summary).toContain(quote.quoteOptions![0].label)
    expect((await h.confirm(browser, selected.pendingActionId)).status).toBe(200)
    expect(h.engine.world().tickets[ticketId]).toMatchObject({ contractorId, window: { from, to: from } })
  })

  it.each(['after-hours call-out', 'external contractor'] as const)('allows retrying an unanswered one-hour-old %s enquiry without dispatch or blind approval', async (kind) => {
    const h = await rig()
    const browser = await h.login()
    const { ticketId, contractorId, scope } = await h.openRepair('ticket_no_quote_reply')
    const subject = kind === 'after-hours call-out'
      ? { kind: 'contractor_cost', ticketId, contractorId, awaitingOffer: true } as const
      : { kind: 'external_contractor', ticketId, contractorId } as const
    const focus = await h.ask('q_no_quote_reply', { subject,
      ticketId, bundleKey: bundleKey({ kind: 'approval', topic: `contractor_cost_after_hours:${ticketId}`, scope }) })
    const enquiries = () => Object.values(h.engine.world().effects).filter((effect) => effect.request.purpose === 'availability_enquiry')
    const readCard = async () => {
      const response = await h.request('/api/staff/inbox', { browser })
      expect(response.status).toBe(200)
      return (await response.json() as StaffInboxView).questions.find(({ questionId }) => questionId === focus.id)
    }
    const first = await h.stage(browser, 'Request a quote first', focus)
    expect((await h.confirm(browser, first.pendingActionId)).status).toBe(200)
    expect(enquiries()).toHaveLength(1)
    expect(await readCard()).toMatchObject({ awaitingOffer: true })
    expect((await readCard())?.canRequestQuote).toBeUndefined()
    const earlier = await h.stage(browser, 'Request a quote first', focus)
    expect(earlier.summary).toMatch(/already requested/i)
    h.clock.set(new Date(h.clock.now().getTime() + 60 * 60_000))
    expect((await h.confirm(browser, earlier.pendingActionId)).status).toBe(409)
    expect(await readCard()).toMatchObject({ awaitingOffer: true, canRequestQuote: true })
    expect((await h.request(`/api/staff/questions/${focus.id}/answer`, { browser, body: approve })).status).toBe(409)
    expect(await h.command(browser, 'Approve', focus)).toMatchObject({
      kind: 'no_op', reason: 'invalid_target', message: 'The business’s quote is still pending.',
    })
    expect(h.engine.world().questions[focus.id].status).toBe('open')

    const retried = await h.stage(browser, 'Request a quote first', focus)
    expect((await h.confirm(browser, retried.pendingActionId)).status).toBe(200)
    expect(enquiries()).toHaveLength(2)
    expect((await readCard())?.canRequestQuote).toBeUndefined()
    expect(h.engine.world().tickets[ticketId].status).toBe('open')
    expect(h.engine.eventsOfCase(h.caseFocus.id).some(({ payload }) => payload.type === 'ticket.dispatch_requested')).toBe(false)
  })

  it('requires the authenticator for a priced offer produced by the contractor quote workflow', async () => {
    const h = await rig()
    const browser = await h.login()
    const { ticketId, contractorId } = await h.openRepair('ticket_quote_authenticator')
    const focus = await h.ask('q_factor_quote', { subject: { kind: 'external_contractor', ticketId, contractorId }, ticketId })
    expect((await h.request(`/api/staff/questions/${focus.id}/request-quote`, { browser, init: { method: 'POST' } })).status).toBe(200)
    const effect = Object.values(h.engine.world().effects).find(({ request }) => request.purpose === 'availability_enquiry')!
    await h.engine.submit([system({ type: 'external.message_received', messageId: asId('message_high_quote'),
      availabilityEnquiry: { ticketId, effectId: effect.id, contractorId },
      party: { name: 'Contractor', role: 'technician' }, channel: 'phone', text: 'Today at 16:00 for 400 EUR.', relatesTo: { ticketId }, mediaIds: [] })])
    const inbox = await (await h.request('/api/staff/inbox', { browser })).json() as StaffInboxView
    const quote = inbox.questions.find(({ quoteOptions }) => quoteOptions?.length)!
    expect(quote.kind).toBe('approval')
    const selection = await h.stage(browser, 'Select option one', { kind: 'question', id: quote.questionId })
    expect(selection).toMatchObject({ requiresTapOnly: true, requiresSecondFactor: true,
      effectPreview: { amount: { amountMinor: 40_000, currency: 'EUR' } } })
    expect((await h.confirm(browser, selection.pendingActionId)).status).toBe(422)
    expect(h.engine.world().questions[quote.questionId].status).toBe('open')
    expect((await h.confirm(browser, selection.pendingActionId, RFC_CODE)).status).toBe(200)
    expect(h.engine.world().questions[quote.questionId].answer?.amount).toMatchObject({ amountMinor: 40_000 })
  })

  it('refuses an expired selection and allows one renewed enquiry on the same desk question', async () => {
    const h = await rig()
    let browser = await h.login()
    const { ticketId, contractorId } = await h.openRepair('ticket_expired_quote')
    const first = await h.ask('q_expired_quote', { subject: { kind: 'external_contractor', ticketId, contractorId }, ticketId })
    const enquiries = () => Object.values(h.engine.world().effects).filter(({ request }) => request.purpose === 'availability_enquiry')
    const requestQuote = (id: string) => h.request(`/api/staff/questions/${id}/request-quote`, { browser, init: { method: 'POST' } })
    expect((await requestQuote(first.id)).status).toBe(200)
    await h.engine.submit([system({
      type: 'external.message_received', messageId: asId('message_expiring_quote'),
      availabilityEnquiry: { ticketId, effectId: enquiries()[0]!.id, contractorId },
      party: { name: 'Contractor', role: 'technician' }, channel: 'phone',
      text: 'Today at 16:00 for 180 EUR call-out plus hours, or Monday at 08:00 at the normal rate.',
      relatesTo: { ticketId }, mediaIds: [],
    })])
    const currentCard = async () => {
      const response = await h.request('/api/staff/inbox', { browser })
      expect(response.status).toBe(200)
      return (await response.json() as StaffInboxView).questions.find(card => card.quoteOptions?.length)!
    }
    const quote = await currentCard()
    expect(quote.quoteOptions).toHaveLength(2)
    const option = quote.quoteOptions![0]!
    const next = quote.quoteOptions![1]!
    const target = { kind: 'question', id: quote.questionId } as const
    expect(quote.canRequestQuote).toBeUndefined()
    expect((await requestQuote(target.id)).status).toBe(409)
    const staged = await h.stage(browser, 'Select option one', target)

    h.clock.set(new Date(option.window.from))
    const answer = { ...approve, answerText: option.label, amount: option.cost }
    expect((await h.request(`/api/staff/questions/${target.id}/answer`, { browser, body: answer })).status).toBe(409)
    expect((await h.confirm(browser, staged.pendingActionId)).status).toBe(409)
    expect((await currentCard()).canRequestQuote).toBeUndefined()
    expect((await requestQuote(target.id)).status).toBe(409)
    const remaining = await h.stage(browser, 'Select option two', target)
    expect(remaining.summary).toContain(next.label)

    h.clock.set(new Date(next.window.from))
    browser = await h.login()
    expect((await currentCard()).canRequestQuote).toBe(true)
    const retried = await Promise.all([requestQuote(target.id), requestQuote(target.id)])
    expect(retried.map(response => response.status)).toEqual([200, 200])
    expect(enquiries()).toHaveLength(2)
    expect((await currentCard()).awaitingOffer).toBe(true)
    expect(h.engine.world().questions[target.id].status).toBe('open')
    expect(h.engine.world().tickets[ticketId]).toMatchObject({ status: 'open' })
    expect(h.engine.eventsOfCase(h.caseFocus.id).some(({ payload }) => payload.type === 'ticket.dispatch_requested')).toBe(false)
  })
})
