import { describe, expect, it } from 'vitest'
import {
  asId,
  type AgentAction,
  type AgentActionType,
  type CaseId,
  type CaseState,
  type Money,
  type PolicyInput,
  type PolicyRules,
  type PolicySubject,
  type PolicyVerdict,
  type SystemActionType,
  type Team,
  type TicketId,
} from '@core/contracts'
import { isPolicyRuleId, policyApi } from './index'
import { T0, caseFixture, compensationEntry, deepFreeze, eur, inputFixture, minutesAfter, rulesFixture, verificationEntry, type InputOptions } from './policy.fixtures'

// ---------------------------------------------------------------------------------------------------
// agent_action
// ---------------------------------------------------------------------------------------------------

/** One example of every move the agent has. The Record type forces a new action type to be added here. */
const ACTIONS: Record<AgentActionType, AgentAction> = {
  ask_guest: { type: 'ask_guest', factKey: 'hot_water.status' },
  request_media: { type: 'request_media', purpose: 'damage' },
  offer_live_session: { type: 'offer_live_session' },
  instruct_guest: { type: 'instruct_guest', stepId: 'reset_boiler' },
  run_system_action: { type: 'run_system_action', ruleId: 'resend_code' },
  propose_plan: { type: 'propose_plan' },
  check_resolution: { type: 'check_resolution' },
  ask_backoffice: { type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: 'boiler.model' },
  propose_compensation: { type: 'propose_compensation', ruleId: 'comp_rule' },
  offer_human: { type: 'offer_human' },
  handover: { type: 'handover', reason: 'always_human' },
  resolve: { type: 'resolve' },
  wait: { type: 'wait', on: 'guest' },
}

const ALL_ACTIONS = Object.values(ACTIONS)
const CLOSED_WHEN_ALWAYS_HUMAN: AgentActionType[] = ['instruct_guest', 'run_system_action', 'propose_compensation', 'propose_plan', 'resolve']

function act(action: AgentAction, category: string | null, options: InputOptions = {}): PolicyVerdict {
  return policyApi.evaluate(inputFixture({ kind: 'agent_action', action }, { ...options, case: options.case ?? caseFixture({ category }) }))
}

describe('agent_action: categories a person always handles', () => {
  it.each(ALL_ACTIONS)('decides on $type in such a category', (action) => {
    const verdict = act(action, 'gas_or_fire')
    if (CLOSED_WHEN_ALWAYS_HUMAN.includes(action.type)) {
      expect(verdict).toMatchObject({ outcome: 'deny', ruleIds: ['action.always_human'] })
    } else {
      expect(verdict).toMatchObject({ outcome: 'allow', ruleIds: [] })
    }
  })

  it('closes exactly five moves: instructing, system actions, compensation, plans and resolving', () => {
    const denied = ALL_ACTIONS.filter((action) => act(action, 'gas_or_fire').outcome === 'deny').map((action) => action.type)
    expect(denied.sort()).toEqual([...CLOSED_WHEN_ALWAYS_HUMAN].sort())
    expect(ALL_ACTIONS).toHaveLength(13)
  })

  it('applies to every listed category', () => {
    expect(act(ACTIONS.propose_plan, 'double_booking').outcome).toBe('deny')
    expect(act(ACTIONS.resolve, 'double_booking').outcome).toBe('deny')
  })

  it('leaves the agent what it needs to gather facts and to hand over', () => {
    for (const type of ['ask_guest', 'request_media', 'offer_live_session', 'ask_backoffice', 'offer_human', 'handover', 'wait', 'check_resolution'] as const) {
      expect(act(ACTIONS[type], 'gas_or_fire').outcome).toBe('allow')
    }
  })
})

describe('agent_action: all other cases', () => {
  it.each(ALL_ACTIONS)('allows $type in an ordinary category', (action) => {
    expect(act(action, 'hot_water')).toMatchObject({ outcome: 'allow', ruleIds: [] })
  })

  it.each(ALL_ACTIONS)('allows $type while the case has no category yet', (action) => {
    expect(act(action, null).outcome).toBe('allow')
  })

  it('matches categories exactly', () => {
    for (const category of ['Gas_or_fire', 'gas_or_fire ', 'gas_or_fire_alarm', 'gas', '']) {
      expect(act(ACTIONS.propose_plan, category).outcome).toBe('allow')
    }
  })

  it('allows everything when no category is reserved for people', () => {
    const rules = rulesFixture()
    rules.alwaysHumanCategories = []
    for (const action of ALL_ACTIONS) expect(act(action, 'gas_or_fire', { rules }).outcome).toBe('allow')
  })

  it('says that compensation and system actions are only pre-checked here', () => {
    expect(act(ACTIONS.propose_compensation, 'hot_water').reasons.join(' ')).toContain('checked again as a compensation subject')
    expect(act(ACTIONS.run_system_action, 'hot_water').reasons.join(' ')).toContain('checked again as a system_action subject')
  })

  it('does not look at amounts: that is the job of the compensation subject', () => {
    const limitsUsedUp = caseFixture({ compensation: [compensationEntry(30_000)] })
    expect(act(ACTIONS.propose_compensation, 'hot_water', { case: limitsUsedUp }).outcome).toBe('allow')
    const subject: PolicySubject = { kind: 'compensation', ruleId: 'requested_rule', amount: eur(1), category: 'hot_water' }
    expect(policyApi.evaluate(inputFixture(subject, { case: limitsUsedUp })).outcome).toBe('deny')
  })

  it.each(['grant_refund', 'constructor', 'toString', '__proto__', ''])('denies "%s", which is not a move the agent has', (type) => {
    const invented = { type, amount: 99_999 } as unknown as AgentAction
    expect(act(invented, 'hot_water')).toMatchObject({ outcome: 'deny', ruleIds: ['action.unknown'] })
    expect(act(invented, null).outcome).toBe('deny')
  })
})

// ---------------------------------------------------------------------------------------------------
// system_action
// ---------------------------------------------------------------------------------------------------

/*
 * Fixture rules: resend_access_code needs the one-time code for reveal_access_secret, grant_late_checkout
 * needs staff approval, grant_early_checkin needs both, the other two need nothing.
 */
function run(action: SystemActionType, options: InputOptions = {}): PolicyVerdict {
  return policyApi.evaluate(inputFixture({ kind: 'system_action', action }, options))
}

function verifiedCase(...verifications: CaseState['verifications']): CaseState {
  return caseFixture({ verifications })
}

describe('system_action', () => {
  it('allows an action that needs neither approval nor verification', () => {
    expect(run('share_wifi_credentials')).toEqual({ outcome: 'allow', ruleIds: [], reasons: expect.any(Array) })
    expect(run('send_unit_info').outcome).toBe('allow')
  })

  it('asks Guest Communication for approval where the rules demand it', () => {
    expect(run('grant_late_checkout')).toEqual({
      outcome: 'needs_staff_approval',
      approverTeam: 'guest_comms',
      ruleIds: ['system.staff_approval'],
      reasons: expect.any(Array),
    })
  })

  it('asks for the one-time code when the guest never passed it', () => {
    expect(run('resend_access_code')).toEqual({
      outcome: 'needs_guest_verification',
      verification: 'reveal_access_secret',
      ruleIds: ['system.verification'],
      reasons: expect.any(Array),
    })
  })

  it('asks for the code while it is only requested or after it failed', () => {
    const requested = verifiedCase(verificationEntry('reveal_access_secret', 'requested', T0))
    const failed = verifiedCase(verificationEntry('reveal_access_secret', 'failed', T0, 3))
    expect(run('resend_access_code', { case: requested, now: minutesAfter(T0, 1) }).outcome).toBe('needs_guest_verification')
    expect(run('resend_access_code', { case: failed, now: minutesAfter(T0, 1) }).outcome).toBe('needs_guest_verification')
  })

  it('allows the action while the pass is valid and asks again once it has expired', () => {
    const passed = verifiedCase(verificationEntry('reveal_access_secret', 'passed', T0))
    expect(run('resend_access_code', { case: passed, now: T0 })).toMatchObject({ outcome: 'allow', ruleIds: [] })
    expect(run('resend_access_code', { case: passed, now: minutesAfter(T0, 30) }).outcome).toBe('allow')
    expect(run('resend_access_code', { case: passed, now: minutesAfter(T0, 31) })).toMatchObject({
      outcome: 'needs_guest_verification',
      verification: 'reveal_access_secret',
    })
  })

  it('does not accept a pass for another purpose', () => {
    const passedForMoney = verifiedCase(verificationEntry('accept_compensation', 'passed', T0), verificationEntry('change_reservation', 'passed', T0))
    expect(run('resend_access_code', { case: passedForMoney })).toMatchObject({ outcome: 'needs_guest_verification', verification: 'reveal_access_secret' })
  })

  it('does not accept a pass from another case', () => {
    const verifiedElsewhere = caseFixture({ id: asId<CaseId>('case_other'), verifications: [verificationEntry('reveal_access_secret', 'passed', T0)] })
    expect(run('resend_access_code', { otherCases: [verifiedElsewhere] }).outcome).toBe('needs_guest_verification')
  })

  it('puts staff approval first and names a missing code along with it', () => {
    expect(run('grant_early_checkin')).toEqual({
      outcome: 'needs_staff_approval',
      approverTeam: 'guest_comms',
      verification: 'change_reservation',
      ruleIds: ['system.staff_approval', 'system.verification'],
      reasons: expect.any(Array),
    })
    const passed = verifiedCase(verificationEntry('change_reservation', 'passed', T0))
    expect(run('grant_early_checkin', { case: passed })).toEqual({
      outcome: 'needs_staff_approval',
      approverTeam: 'guest_comms',
      ruleIds: ['system.staff_approval'],
      reasons: expect.any(Array),
    })
  })

  it('asks for the code the rule of an action names, whatever the action', () => {
    const rules = rulesFixture()
    rules.systemActions.send_unit_info = { verification: 'entry_consent', staffApproval: false }
    expect(run('send_unit_info', { rules })).toMatchObject({ outcome: 'needs_guest_verification', verification: 'entry_consent' })
  })

  it('asks for the code an action needs by its nature only where requiredFor makes it mandatory', () => {
    const rules = rulesFixture()
    rules.systemActions.resend_access_code = { staffApproval: false }
    rules.systemActions.grant_late_checkout = { staffApproval: false }
    // reveal_access_secret is in requiredFor, change_reservation is not.
    expect(run('resend_access_code', { rules })).toMatchObject({ outcome: 'needs_guest_verification', verification: 'reveal_access_secret' })
    expect(run('grant_late_checkout', { rules }).outcome).toBe('allow')
    rules.verification.requiredFor = ['reveal_access_secret', 'change_reservation']
    expect(run('grant_late_checkout', { rules })).toMatchObject({ outcome: 'needs_guest_verification', verification: 'change_reservation' })
    rules.verification.requiredFor = []
    expect(run('resend_access_code', { rules }).outcome).toBe('allow')
  })

  it('asks for one code at a time when an action needs two', () => {
    const rules = rulesFixture()
    rules.systemActions.resend_access_code = { verification: 'entry_consent', staffApproval: false }
    expect(run('resend_access_code', { rules })).toMatchObject({ outcome: 'needs_guest_verification', verification: 'entry_consent' })
    const halfway = verifiedCase(verificationEntry('entry_consent', 'passed', T0))
    expect(run('resend_access_code', { rules, case: halfway })).toMatchObject({ outcome: 'needs_guest_verification', verification: 'reveal_access_secret' })
    const both = verifiedCase(verificationEntry('entry_consent', 'passed', T0), verificationEntry('reveal_access_secret', 'passed', T0))
    expect(run('resend_access_code', { rules, case: both }).outcome).toBe('allow')
  })

  it.each(['open_all_doors', 'constructor', 'toString', '__proto__', ''])('denies "%s", for which the policy has no rule', (action) => {
    expect(run(action as SystemActionType)).toMatchObject({ outcome: 'deny', ruleIds: ['system.unknown_action'] })
  })

  it('denies an action whose rule is missing from unvalidated rules', () => {
    const rules = rulesFixture()
    const incomplete: PolicyRules = { ...rules, systemActions: { ...rules.systemActions } }
    Reflect.deleteProperty(incomplete.systemActions, 'resend_access_code')
    expect(run('resend_access_code', { rules: incomplete }).outcome).toBe('deny')
  })

  it('treats a rule without an explicit "no approval" as needing approval', () => {
    const rules = rulesFixture()
    rules.systemActions.share_wifi_credentials = {} as PolicyRules['systemActions']['share_wifi_credentials']
    expect(run('share_wifi_credentials', { rules }).outcome).toBe('needs_staff_approval')
  })
})

describe('system_action: categories a person always handles', () => {
  const fire = (overrides: Partial<CaseState> = {}) => caseFixture({ category: 'gas_or_fire', ...overrides })

  it('sends an action that would be allowed to Guest Communication instead', () => {
    expect(run('share_wifi_credentials', { case: fire() })).toEqual({
      outcome: 'needs_staff_approval',
      approverTeam: 'guest_comms',
      ruleIds: ['action.always_human'],
      reasons: expect.any(Array),
    })
  })

  it('keeps asking for the one-time code next to the approval', () => {
    expect(run('resend_access_code', { case: fire() })).toMatchObject({
      outcome: 'needs_staff_approval',
      approverTeam: 'guest_comms',
      verification: 'reveal_access_secret',
      ruleIds: ['action.always_human', 'system.verification'],
    })
    const passed = fire({ verifications: [verificationEntry('reveal_access_secret', 'passed', T0)] })
    expect(run('resend_access_code', { case: passed })).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['action.always_human'] })
  })

  it('names both rules where the action needs approval anyway', () => {
    expect(run('grant_late_checkout', { case: fire() })).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['system.staff_approval', 'action.always_human'] })
  })

  it('still denies an action without a rule', () => {
    expect(run('open_all_doors' as SystemActionType, { case: fire() })).toMatchObject({ outcome: 'deny', ruleIds: ['system.unknown_action'] })
  })
})

// ---------------------------------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------------------------------

function dispatch(external: boolean, options: { actFirst?: boolean; externalNeedsApproval?: boolean } = {}): PolicyVerdict {
  const rules = rulesFixture()
  rules.contractor.externalNeedsApproval = options.externalNeedsApproval ?? true
  return policyApi.evaluate(inputFixture({ kind: 'dispatch', workRuleId: 'repair_boiler', actFirst: options.actFirst ?? false, external }, { rules }))
}

describe('dispatch', () => {
  it('allows work for a contractor of the company', () => {
    expect(dispatch(false)).toEqual({ outcome: 'allow', ruleIds: [], reasons: expect.any(Array) })
    expect(dispatch(false, { externalNeedsApproval: false }).outcome).toBe('allow')
    expect(dispatch(false, { actFirst: true }).outcome).toBe('allow')
  })

  it('needs approval by the contractor approval team for an external firm when the rules say so', () => {
    expect(dispatch(true)).toEqual({ outcome: 'needs_staff_approval', approverTeam: 'local_ops', ruleIds: ['dispatch.external_approval'], reasons: expect.any(Array) })
  })

  it('asks the team the rules name, and has no amount to ask an owner about', () => {
    const rules = rulesFixture()
    rules.contractor.approvalTeam = 'central_ops'
    const verdict = policyApi.evaluate(inputFixture({ kind: 'dispatch', workRuleId: 'repair_boiler', actFirst: false, external: true }, { rules }))
    expect(verdict).toMatchObject({ approverTeam: 'central_ops' })
    expect('ownerConsent' in verdict).toBe(false)
  })

  it('allows an external firm when the rules do not ask for approval', () => {
    expect(dispatch(true, { externalNeedsApproval: false })).toMatchObject({ outcome: 'allow', ruleIds: [] })
  })

  it('does not waive the approval in an emergency', () => {
    expect(dispatch(true, { actFirst: true })).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['dispatch.external_approval'] })
  })

  it('treats a contractor of unknown standing as external', () => {
    const subject = { kind: 'dispatch', workRuleId: 'repair_boiler', actFirst: false } as unknown as PolicySubject
    expect(policyApi.evaluate(inputFixture(subject)).outcome).toBe('needs_staff_approval')
  })
})

// ---------------------------------------------------------------------------------------------------
// contractor_cost
// ---------------------------------------------------------------------------------------------------

/** Fixture levels: approval above 150.00 EUR, the owner's consent above 500.00 EUR. */
function cost(amount: Money, costApprovalAbove = 15_000, ownerConsentAbove = 50_000): PolicyVerdict {
  const rules = rulesFixture()
  rules.contractor.costApprovalAbove = eur(costApprovalAbove)
  rules.contractor.ownerConsentAbove = eur(ownerConsentAbove)
  return policyApi.evaluate(inputFixture({ kind: 'contractor_cost', ticketId: asId<TicketId>('ticket_1'), amount }, { rules }))
}

describe('contractor_cost', () => {
  it('allows a cost estimate up to the approval limit', () => {
    expect(cost(eur(0))).toEqual({ outcome: 'allow', ruleIds: [], reasons: expect.any(Array) })
    expect(cost(eur(14_999)).outcome).toBe('allow')
    expect(cost(eur(15_000)).outcome).toBe('allow')
  })

  it('needs approval by the contractor approval team from one cent above the limit', () => {
    expect(cost(eur(15_001))).toEqual({ outcome: 'needs_staff_approval', approverTeam: 'local_ops', ruleIds: ['contractor.cost_limit'], reasons: expect.any(Array) })
    expect(cost(eur(1_000_000)).outcome).toBe('needs_staff_approval')
  })

  it("needs the owner's written consent from one cent above the owner's level", () => {
    expect('ownerConsent' in cost(eur(50_000))).toBe(false)
    expect(cost(eur(50_001))).toEqual({
      outcome: 'needs_staff_approval',
      approverTeam: 'local_ops',
      ownerConsent: true,
      ruleIds: ['contractor.cost_limit', 'contractor.owner_consent'],
      reasons: expect.any(Array),
    })
  })

  it("asks for the owner's consent even where the owner's level lies below the approval limit", () => {
    expect(cost(eur(12_000), 15_000, 10_000)).toEqual({
      outcome: 'needs_staff_approval',
      approverTeam: 'local_ops',
      ownerConsent: true,
      ruleIds: ['contractor.owner_consent'],
      reasons: expect.any(Array),
    })
    expect(cost(eur(10_000), 15_000, 10_000).outcome).toBe('allow')
  })

  it('with a limit of zero only lets work without cost pass', () => {
    expect(cost(eur(0), 0).outcome).toBe('allow')
    expect(cost(eur(1), 0).outcome).toBe('needs_staff_approval')
  })

  const NOT_AN_AMOUNT: [string, unknown][] = [
    ['negative', eur(-1)],
    ['fractional', eur(120.5)],
    ['NaN', eur(Number.NaN)],
    ['infinite', eur(Number.POSITIVE_INFINITY)],
    ['a string', { amountMinor: '120', currency: 'EUR' }],
    ['in another currency', { amountMinor: 120, currency: 'CHF' }],
    ['missing', undefined],
  ]

  it.each(NOT_AN_AMOUNT)("sends an estimate that is %s to a person, as if above both levels", (_label, amount) => {
    expect(cost(amount as Money)).toMatchObject({
      outcome: 'needs_staff_approval',
      approverTeam: 'local_ops',
      ownerConsent: true,
      ruleIds: ['contractor.cost_limit', 'contractor.owner_consent'],
    })
  })

  it('sends every estimate to a person when a level cannot be read', () => {
    expect(cost(eur(1), Number.NaN).outcome).toBe('needs_staff_approval')
    expect(cost(eur(0), -5).outcome).toBe('needs_staff_approval')
    expect(cost(eur(0), 15_000, Number.NaN)).toMatchObject({ outcome: 'needs_staff_approval', ownerConsent: true })
  })
})

// ---------------------------------------------------------------------------------------------------
// The gate as a whole
// ---------------------------------------------------------------------------------------------------

const PLAN_SUBJECT: PolicySubject = { kind: 'agent_action', action: ACTIONS.propose_plan }
const LARGE_COMPENSATION: PolicySubject = { kind: 'compensation', ruleId: 'requested_rule', amount: eur(40_000), category: 'hot_water' }

const SUBJECTS: PolicySubject[] = [
  PLAN_SUBJECT,
  { kind: 'agent_action', action: ACTIONS.propose_compensation },
  LARGE_COMPENSATION,
  { kind: 'compensation', ruleId: 'requested_rule', amount: eur(100), category: 'hot_water' },
  { kind: 'system_action', action: 'resend_access_code' },
  { kind: 'system_action', action: 'grant_early_checkin' },
  { kind: 'system_action', action: 'share_wifi_credentials' },
  { kind: 'dispatch', workRuleId: 'repair_boiler', actFirst: true, external: true },
  { kind: 'contractor_cost', ticketId: asId<TicketId>('ticket_1'), amount: eur(20_000) },
  { kind: 'contractor_cost', ticketId: asId<TicketId>('ticket_1'), amount: eur(90_000) },
  { kind: 'guest_consent', purpose: 'entry_consent' },
  { kind: 'guest_consent', purpose: 'accept_compensation' },
]

/** A compensation request is always made in the category of its case. */
function inCategory(subject: PolicySubject, category: string): PolicySubject {
  return subject.kind === 'compensation' ? { ...subject, category } : subject
}

function judged(subject: PolicySubject, category: string, options: InputOptions = {}): PolicyVerdict {
  return policyApi.evaluate(inputFixture(inCategory(subject, category), { ...options, case: caseFixture({ category }) }))
}

const OUTCOMES: PolicyVerdict['outcome'][] = ['allow', 'allow_clipped', 'needs_guest_verification', 'needs_staff_approval', 'deny']
const TEAMS: Team[] = ['maintenance', 'cleaning', 'local_ops', 'guest_comms', 'guest_experience', 'central_ops', 'finance']

describe('evaluate: every verdict', () => {
  it.each(SUBJECTS)('for $kind has a known outcome, known rule ids and internal reasons', (subject) => {
    for (const category of ['hot_water', 'gas_or_fire']) {
      const verdict = judged(subject, category)
      expect(OUTCOMES).toContain(verdict.outcome)
      expect(verdict.ruleIds.every(isPolicyRuleId)).toBe(true)
      expect(new Set(verdict.ruleIds).size).toBe(verdict.ruleIds.length)
      expect(verdict.reasons.length).toBeGreaterThan(0)
      expect(Object.values(verdict)).not.toContain(undefined)
      if (verdict.outcome !== 'allow') expect(verdict.ruleIds.length).toBeGreaterThan(0)
    }
  })

  it.each(SUBJECTS)('for $kind names the approving team exactly when staff has to approve', (subject) => {
    for (const fixFirst of [false, true]) {
      for (const category of ['hot_water', 'gas_or_fire']) {
        const rules = rulesFixture()
        rules.money.fixFirst = fixFirst
        const verdict = judged(subject, category, { rules })
        if (verdict.outcome === 'needs_staff_approval') expect(TEAMS).toContain(verdict.approverTeam)
        else expect('approverTeam' in verdict).toBe(false)
        if (verdict.secondFactor !== undefined) expect(verdict).toMatchObject({ outcome: 'needs_staff_approval', secondFactor: true })
        if (verdict.ownerConsent !== undefined) expect(verdict).toMatchObject({ outcome: 'needs_staff_approval', ownerConsent: true })
      }
    }
  })

  it.each(SUBJECTS)('for $kind leaves the input untouched and is repeatable', (subject) => {
    const input = deepFreeze(inputFixture(subject, { case: caseFixture({ compensation: [compensationEntry(1000)], verifications: [verificationEntry('reveal_access_secret', 'passed', T0)] }) }))
    const first = policyApi.evaluate(input)
    expect(first.ruleIds).not.toContain('policy.evaluation_failed')
    expect(policyApi.evaluate(input)).toEqual(first)
  })

  it('returns a fresh verdict each time, so that a caller cannot change a later answer', () => {
    const input = inputFixture({ kind: 'system_action', action: 'share_wifi_credentials' })
    const first = policyApi.evaluate(input)
    first.ruleIds.push('tampered')
    first.reasons.length = 0
    expect(policyApi.evaluate(input)).toEqual({ outcome: 'allow', ruleIds: [], reasons: expect.any(Array) })
    expect(policyApi.evaluate(input).reasons.length).toBeGreaterThan(0)
  })
})

describe('evaluate: damaged input never becomes permission', () => {
  it('denies a subject of a kind it does not know', () => {
    const subject = { kind: 'refund_everything', amount: eur(1) } as unknown as PolicySubject
    expect(policyApi.evaluate(inputFixture(subject))).toMatchObject({ outcome: 'deny', ruleIds: ['policy.unknown_subject'] })
  })

  it('denies instead of throwing when there is no subject', () => {
    const input = { ...inputFixture(PLAN_SUBJECT), subject: undefined } as unknown as PolicyInput
    expect(policyApi.evaluate(input)).toMatchObject({ outcome: 'deny', ruleIds: ['policy.evaluation_failed'] })
  })

  it.each(SUBJECTS)('denies $kind when the rules are missing', (subject) => {
    const input = { ...inputFixture(inCategory(subject, 'gas_or_fire'), { case: caseFixture({ category: 'gas_or_fire' }) }), rules: {} } as unknown as PolicyInput
    expect(policyApi.evaluate(input)).toMatchObject({ outcome: 'deny', ruleIds: ['policy.evaluation_failed'] })
  })

  it.each(SUBJECTS)('never allows $kind on its own when a part of the input is missing', (subject) => {
    const complete = inputFixture(inCategory(subject, 'gas_or_fire'), { case: caseFixture({ category: 'gas_or_fire' }) })
    for (const part of ['case', 'reservation', 'world', 'rules', 'now'] as const) {
      const damaged = { ...complete, [part]: undefined } as unknown as PolicyInput
      const withoutDamage = policyApi.evaluate(complete).outcome
      const outcome = policyApi.evaluate(damaged).outcome
      // Missing data may only make the answer stricter, or leave it as it was if that part is not needed.
      if (outcome !== withoutDamage) expect(['deny', 'needs_staff_approval', 'needs_guest_verification']).toContain(outcome)
    }
  })

  it('does not put the error message or the unknown value into the reasons', () => {
    const subject = { kind: 'drop table guests', note: 'call +49 170 0000000' } as unknown as PolicySubject
    const reasons = policyApi.evaluate(inputFixture(subject)).reasons.join(' ')
    expect(reasons).not.toContain('drop table')
    expect(reasons).not.toContain('+49')
    const failed = policyApi.evaluate({ ...inputFixture(LARGE_COMPENSATION), rules: null } as unknown as PolicyInput)
    expect(failed.reasons.join(' ')).toMatch(/could not be evaluated for subject compensation \(TypeError\)/)
  })
})
