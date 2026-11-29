import { Hono } from 'hono'
import { describe, expect, test, vi } from 'vitest'
import { stateApi } from '../../core/state'
import {
  asId,
  isoTime,
  type BuildingId,
  type CaseId,
  type EventId,
  type IsoTime,
  type MessageId,
  type QuestionId,
  type ReservationId,
  type RuleProposalId,
  type StaffId,
  type UnitId,
} from '../../core/contracts/ids'
import type { NewEvent } from '../../core/contracts/events'
import type { PolicyRules } from '../../core/contracts/policy'
import type { RedactedText } from '../../core/contracts/security'
import type { WorldState } from '../../core/contracts/state'
import type { StaffInboxView } from '../../core/contracts/views'
import { createStaffVoiceNavController, THRESHOLDS } from './controller'
import { createStaffVoiceNavDemoFixture } from './demo-fixture'
import { createStaffVoiceNavRoutes } from './routes'
import type { NavigatorOutput, RememberScope, StaffVoiceNavigator } from './types'

function makeNav(override: Partial<NavigatorOutput>): StaffVoiceNavigator {
  return {
    model: 'stub-decision-1',
    async evaluate(): Promise<NavigatorOutput> {
      return {
        model: 'stub-decision-1',
        latencyMs: 5,
        intent: { key: 'unclear', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: 'current', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        tab: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        teamFilter: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        rememberScope: { key: 'unspecified', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        hasFreeformPayload: { probability: 0.05, confidence: 0.95 },
        modifiesAmount: { probability: 0.05, confidence: 0.95 },
        ...override,
      }
    },
  }
}

function makeMoneyFixture(opts?: { secondFactorMinor?: number; seniorApprovalMinor?: number; questionAmountMinor?: number }) {
  const now = '2026-11-28T15:00:00.000Z' as IsoTime
  const c1 = asId<CaseId>('C-1')
  const c2 = asId<CaseId>('C-2')
  const c3 = asId<CaseId>('C-3')
  const qBundled = asId<QuestionId>('Q-BUNDLED')
  const qHighOpts = asId<QuestionId>('Q-HIGH-OPTS')
  const rHighComp = asId<RuleProposalId>('R-HIGH-COMP')
  const rAutoAnswer = asId<RuleProposalId>('R-AUTO-ANSWER')

  const makeCase = (id: CaseId, resId: string, unitId: string) => ({
    id,
    reservationId: asId<ReservationId>(resId),
    unitId: asId<UnitId>(unitId),
    buildingId: asId<BuildingId>('B-1'),
    channel: 'web' as const,
    language: 'en',
    status: 'waiting_staff' as const,
    owner: { kind: 'agent' as const },
    playbookId: 'hot_water',
    category: 'hot_water',
    facts: {},
    factHistory: [],
    guestSummary: ['No hot water'],
    tone: 'calm' as const,
    wantsHuman: false,
    transcript: [],
    notes: [],
    issueKeys: [],
    media: [],
    selfHelp: [],
    ticketIds: [],
    questionIds: [qBundled],
    compensation: [],
    systemActions: [],
    verifications: [],
    signals: [],
    resolution: { reopenCount: 0 },
    guestContactCount: 1,
    openedAt: now,
    lastGuestActivityAt: now,
    lastSeq: 1,
    source: 'guest' as const,
  })

  const world: WorldState = {
    seq: 10,
    cases: {
      [c1]: makeCase(c1, 'RES-1', 'U-1'),
      [c2]: makeCase(c2, 'RES-2', 'U-2'),
      [c3]: makeCase(c3, 'RES-3', 'U-3'),
    },
    tickets: {},
    questions: {
      [qBundled]: {
        id: qBundled,
        caseIds: [c1, c2, c3],
        kind: 'approval',
        subject: { kind: 'compensation', ruleId: 'comp_hot_water' },
        team: 'guest_experience',
        urgency: 'now',
        text: 'Approve €40 hot water credit per affected stay?',
        why: 'Boiler outage affects 3 units (€120 total).',
        proposal: { answer: 'Approve €40 credit', basis: 'Precedent' },
        bundleKey: 'boiler_b1',
        amount: { amountMinor: opts?.questionAmountMinor ?? 4000, currency: 'EUR' },
        scopeHint: { level: 'building', buildingId: asId<BuildingId>('B-1') },
        status: 'open',
        askedAt: now,
      },
      [qHighOpts]: {
        id: qHighOpts,
        caseIds: [c1],
        kind: 'approval',
        subject: { kind: 'compensation', ruleId: 'comp_hotel' },
        team: 'finance',
        urgency: 'now',
        text: 'Approve €240 hotel reimbursement for Unit 1?',
        why: 'Exceeds €100 2FA threshold.',
        options: ['Approve €240 refund', 'Reject'],
        bundleKey: 'hotel_u1',
        amount: { amountMinor: 24000, currency: 'EUR' },
        scopeHint: { level: 'unit', unitId: asId<UnitId>('U-1'), buildingId: asId<BuildingId>('B-1') },
        status: 'open',
        askedAt: now,
      },
    },
    knowledge: {},
    ruleProposals: {
      [rHighComp]: {
        id: rHighComp,
        basedOn: [],
        text: 'Auto-approve up to €250 compensation for heating outages?',
        effect: { kind: 'auto_approve_compensation', category: 'heating', max: { amountMinor: 25000, currency: 'EUR' } },
        status: 'proposed',
        proposedAt: now,
      },
      [rAutoAnswer]: {
        id: rAutoAnswer,
        basedOn: [],
        text: 'Auto-answer Wi-Fi SSID questions for Building 1?',
        effect: { kind: 'auto_answer', key: 'wifi_ssid', value: 'Arbio-1', scope: { level: 'building', buildingId: asId<BuildingId>('B-1') } },
        status: 'proposed',
        proposedAt: now,
      },
    },
    issues: {},
    devices: {},
    effects: {},
    approvedRules: [],
  }

  const buildInbox = (): StaffInboxView => ({
    updatedAt: now,
    counts: { openCases: 3, waitingGuests: 4, openTickets: 0, questionsOpen: 2 },
    questions: [
      {
        questionId: qBundled,
        kind: 'approval',
        team: 'guest_experience',
        urgency: 'now',
        text: world.questions[qBundled].text,
        why: world.questions[qBundled].why,
        context: [],
        proposal: world.questions[qBundled].proposal,
        amount: world.questions[qBundled].amount,
        waitingGuests: world.questions[qBundled].caseIds.length,
        waitingSince: now,
        caseIds: world.questions[qBundled].caseIds,
        scopeHint: world.questions[qBundled].scopeHint,
        scopeLabel: 'Building 1',
      },
      {
        questionId: qHighOpts,
        kind: 'approval',
        team: 'finance',
        urgency: 'now',
        text: world.questions[qHighOpts].text,
        why: world.questions[qHighOpts].why,
        context: [],
        options: world.questions[qHighOpts].options,
        amount: world.questions[qHighOpts].amount,
        waitingGuests: 1,
        waitingSince: now,
        caseIds: [c1],
        scopeHint: world.questions[qHighOpts].scopeHint,
        scopeLabel: 'Unit 1',
      },
    ],
    cases: [],
    issues: [],
    tickets: [],
    notices: [],
    ruleProposals: [
      {
        ruleProposalId: rHighComp,
        text: world.ruleProposals[rHighComp].text,
        basedOnCount: 5,
        proposedAt: now,
      },
      {
        ruleProposalId: rAutoAnswer,
        text: world.ruleProposals[rAutoAnswer].text,
        basedOnCount: 3,
        proposedAt: now,
      },
    ],
  })

  const policyRules = {
    money: {
      staffSecondFactorAbove: { amountMinor: opts?.secondFactorMinor ?? 10000, currency: 'EUR' },
      seniorApprovalAbove: { amountMinor: opts?.seniorApprovalMinor ?? 20000, currency: 'EUR' },
    },
  } as unknown as PolicyRules

  return { world, buildInbox, policyRules, ids: { c1, c2, c3, qBundled, qHighOpts, rHighComp, rAutoAnswer } }
}

test('voucher delivery checks its case owner and case-only scope before staging and at the serialized write', async () => {
  const { world, buildInbox, policyRules, ids } = makeMoneyFixture()
  const staffId = asId<StaffId>('operator')
  const ownerId = asId<StaffId>('session-owner')
  const otherId = asId<StaffId>('session-other')
  const item = world.cases[ids.c1]
  const question = world.questions[ids.qHighOpts]
  item.owner = { kind: 'staff', staffId: ownerId }
  question.subject = { kind: 'free' }
  question.bundleKey = 'service/deliver-voucher/' + item.id
  question.text = 'Send the guest the approved service recovery voucher offer?'
  delete question.amount
  let scope: RememberScope = 'case'
  let modifiesAmount = false
  let transferDuringWrite = false
  const written: NewEvent[] = []
  const submit = vi.fn(async (events: NewEvent[], admit?: (world: WorldState) => boolean) => {
    if (transferDuringWrite) item.owner = { kind: 'staff', staffId: otherId }
    if (admit?.(world) === false) return []
    written.push(...events)
    return events.map((event, index) => ({
      ...event, id: asId<EventId>('saved-' + index), seq: world.seq + index + 1, at: question.askedAt,
    }))
  })
  const controller = createStaffVoiceNavController({
    engine: { world: () => world, submit, interpretStaffAnswer: async () => ({
      answerText: 'Offer a different amount', understoodAs: 'Approve a €30 voucher', decision: 'approve',
      amount: { amountMinor: 3000, currency: 'EUR' }, suggestedStore: { as: 'none', scopeLevel: 'case' },
    }) },
    visibility: { staffInbox: buildInbox },
    directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
    playbooks: {} as never,
    policyRules,
    clock: { now: () => new Date(question.askedAt) },
    hasActiveStaffSession: () => true,
    ids: { next: () => asId<MessageId>('M1') as never },
    redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
    navigator: { model: 'stub-decision-1', evaluate: (input) => makeNav({
      intent: { key: 'answer_question_approve', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      rememberScope: { key: scope, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      modifiesAmount: { probability: modifiesAmount ? 0.95 : 0.05, confidence: 0.95 },
    }).evaluate(input) },
  })
  const command = { staffId, ownerId, sessionHash: ownerId, utterance: 'Send the voucher offer',
    uiContext: { activeTab: 'questions', focused: { kind: 'question', id: question.id }, language: 'en' } } as const

  await expect(controller.handleCommand({ ...command, ownerId: otherId, sessionHash: otherId }))
    .resolves.toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
  scope = 'global'
  await expect(controller.handleCommand(command)).resolves.toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
  scope = 'case'
  modifiesAmount = true
  await expect(controller.handleCommand({ ...command, utterance: 'Send a 30 euro voucher instead' }))
    .resolves.toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
  modifiesAmount = false
  const staged = await controller.handleCommand(command)
  expect(staged).toMatchObject({ kind: 'stage_confirmation', effectPreview: { storeAs: 'none', storeScope: 'case' } })
  expect(submit).not.toHaveBeenCalled()
  if (staged.kind !== 'stage_confirmation') throw Error('Expected voucher confirmation')
  const confirmation = { staffId, ownerId, sessionHash: ownerId, decision: 'confirm' } as const
  transferDuringWrite = true
  await expect(controller.confirmPending({ ...confirmation, pendingActionId: staged.pendingActionId }))
    .resolves.toMatchObject({ ok: false, reason: 'stale_state' })
  expect(written).toEqual([])

  transferDuringWrite = false
  item.owner = { kind: 'staff', staffId: ownerId }
  const restaged = await controller.handleCommand(command)
  if (restaged.kind !== 'stage_confirmation') throw Error('Expected fresh voucher confirmation')
  await expect(controller.confirmPending({ ...confirmation, pendingActionId: restaged.pendingActionId }))
    .resolves.toMatchObject({ ok: true, status: 'committed', committedEventTypes: ['question.answered'] })
  expect(written).toEqual([expect.objectContaining({ payload: expect.objectContaining({
    type: 'question.answered', questionId: question.id, decision: 'approve', store: { as: 'none', scope: { level: 'case' } },
  }) })])
  expect(written[0]?.payload).not.toHaveProperty('amount')
})

describe('Security 3: 2FA must be enforced on all money-impacting mutations', () => {
  test('bundled multi-case payout (3 x €40 = €120 > €100 threshold) requires 2FA and tap-only', async () => {
    const { world, buildInbox, policyRules, ids } = makeMoneyFixture({ secondFactorMinor: 10000 })
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => world, submit: async () => [], interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'answer_question_approve', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `q:${ids.qBundled}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    })

    const res = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qBundled }, language: 'en' },
    })

    expect(res.kind).toBe('stage_confirmation')
    if (res.kind !== 'stage_confirmation') throw new Error('expected stage_confirmation')
    expect(res.requiresSecondFactor).toBe(true)
    expect(res.requiresTapOnly).toBe(true)
  })

  test('selecting an approval option on a €240 question requires 2FA and tap-only', async () => {
    const { world, buildInbox, policyRules, ids } = makeMoneyFixture({ secondFactorMinor: 10000 })
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => world, submit: async () => [], interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'answer_question_option', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `q:${ids.qHighOpts}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        questionOption: { key: 'option_1', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    })

    const res = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Pick option 1',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qHighOpts }, language: 'en' },
    })

    expect(res.kind).toBe('stage_confirmation')
    if (res.kind !== 'stage_confirmation') throw new Error('expected stage_confirmation')
    expect(res.requiresSecondFactor).toBe(true)
    expect(res.requiresTapOnly).toBe(true)
  })

  test('approving an auto_approve_compensation rule proposal requires 2FA and tap-only, while rejecting or auto_answer does not', async () => {
    const { world, buildInbox, policyRules, ids } = makeMoneyFixture({ secondFactorMinor: 10000 })
    const makeCtrl = (intent: 'approve_rule' | 'reject_rule', targetKey: string) =>
      createStaffVoiceNavController({
        engine: { eventsOfCase: () => [], world: () => world, submit: async () => [], interpretStaffAnswer: vi.fn() },
        visibility: { staffInbox: buildInbox },
        directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
        playbooks: {} as never,
        policyRules,
        clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
        ids: { next: () => asId<MessageId>('M1') as never },
        redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
        navigator: makeNav({
          intent: { key: intent, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          target: { key: targetKey, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        }),
      })

    const approveComp = await makeCtrl('approve_rule', `r:${ids.rHighComp}`).handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve rule',
      uiContext: { activeTab: 'rules', focused: { kind: 'rule', id: ids.rHighComp }, language: 'en' },
    })
    expect(approveComp.kind).toBe('stage_confirmation')
    if (approveComp.kind !== 'stage_confirmation') throw new Error('expected stage_confirmation')
    expect(approveComp.requiresSecondFactor).toBe(true)
    expect(approveComp.requiresTapOnly).toBe(true)

    const rejectComp = await makeCtrl('reject_rule', `r:${ids.rHighComp}`).handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Reject rule',
      uiContext: { activeTab: 'rules', focused: { kind: 'rule', id: ids.rHighComp }, language: 'en' },
    })
    expect(rejectComp.kind).toBe('stage_confirmation')
    if (rejectComp.kind !== 'stage_confirmation') throw new Error('expected stage_confirmation')
    expect(rejectComp.requiresSecondFactor).toBe(false)

    const approveAutoAnswer = await makeCtrl('approve_rule', `r:${ids.rAutoAnswer}`).handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve rule',
      uiContext: { activeTab: 'rules', focused: { kind: 'rule', id: ids.rAutoAnswer }, language: 'en' },
    })
    expect(approveAutoAnswer.kind).toBe('stage_confirmation')
    if (approveAutoAnswer.kind !== 'stage_confirmation') throw new Error('expected stage_confirmation')
    expect(approveAutoAnswer.requiresSecondFactor).toBe(false)
  })

  test('a non-finite policy threshold requires 2FA and a non-finite amount cannot be confirmed', async () => {
    // 1. NaN staffSecondFactorAbove
    const f1 = makeMoneyFixture({ secondFactorMinor: Number.NaN })
    f1.world.questions[f1.ids.qBundled].caseIds = [f1.ids.c1]
    const ctrl1 = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => f1.world, submit: async () => [], interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: f1.buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules: f1.policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'answer_question_approve', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `q:${f1.ids.qBundled}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    })
    const r1 = await ctrl1.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: f1.ids.qBundled }, language: 'en' },
    })
    expect(r1.kind).toBe('stage_confirmation')
    if (r1.kind !== 'stage_confirmation') throw new Error('expected stage_confirmation')
    expect(r1.requiresSecondFactor).toBe(true)
    expect(r1.requiresTapOnly).toBe(true)

    // 2. Non-finite question amount (NaN)
    const f2 = makeMoneyFixture({ secondFactorMinor: 10000, questionAmountMinor: Number.NaN })
    f2.world.questions[f2.ids.qBundled].caseIds = [f2.ids.c1]
    const ctrl2 = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => f2.world, submit: async () => [], interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: f2.buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules: f2.policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'answer_question_approve', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `q:${f2.ids.qBundled}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    })
    const r2 = await ctrl2.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: f2.ids.qBundled }, language: 'en' },
    })
    expect(r2).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
  })
})

describe('Security 4 & Logic 11: stale confirmation detection and superseding pending actions', () => {
  function makeStaleFixture() {
    const f = makeMoneyFixture({ secondFactorMinor: 10000 })
    f.world.questions[f.ids.qBundled].caseIds = [f.ids.c1]
    const buildInbox = (): StaffInboxView => {
      const base = f.buildInbox()
      return {
        ...base,
        cases: [
          {
            caseId: f.ids.c1,
            unitLabel: 'Unit 1',
            buildingName: 'Building 1',
            category: 'hot_water',
            status: f.world.cases[f.ids.c1].status,
            headline: 'No hot water',
            handledBy: f.world.cases[f.ids.c1].owner.kind === 'agent' ? 'assistant' : 'team',
            signals: [],
            openedAt: f.world.cases[f.ids.c1].openedAt,
            source: 'guest',
          },
          {
            caseId: f.ids.c2,
            unitLabel: 'Unit 2',
            buildingName: 'Building 1',
            category: 'hot_water',
            status: f.world.cases[f.ids.c2].status,
            headline: 'No hot water',
            handledBy: f.world.cases[f.ids.c2].owner.kind === 'agent' ? 'assistant' : 'team',
            signals: [],
            openedAt: f.world.cases[f.ids.c2].openedAt,
            source: 'guest',
          },
        ],
      }
    }
    return { ...f, buildInbox }
  }

  test('rejects bundled question confirmation as stale_state when new cases join the bundle', async () => {
    const { world, buildInbox, policyRules, ids } = makeStaleFixture()
    const submitted: NewEvent[][] = []
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => world, submit: async (ev) => { submitted.push(ev); return ev.map((event, index) => ({ ...event, id: asId<import('@core/contracts').EventId>('saved-' + index), seq: index + 1, at: isoTime(new Date()) })) }, interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'answer_question_approve', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `q:${ids.qBundled}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    })

    const staged = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qBundled }, language: 'en' },
    })
    if (staged.kind !== 'stage_confirmation') throw new Error('expected staged')

    world.seq = 15
    world.questions[ids.qBundled].caseIds = [ids.c1, ids.c2, ids.c3]

    const res = await ctrl.confirmPending({
      staffId: asId<StaffId>('S1'),
      pendingActionId: staged.pendingActionId,
      decision: 'confirm',
    })
    expect(res).toMatchObject({ ok: false, reason: 'stale_state' })
    expect(submitted).toHaveLength(0)
  })

  test('rejects return_to_agent as stale_state when a colleague took over the case in between', async () => {
    const { world, buildInbox, policyRules, ids } = makeStaleFixture()
    world.cases[ids.c1].owner = { kind: 'staff', staffId: asId<StaffId>('S1') }
    const submitted: NewEvent[][] = []
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => world, submit: async (ev) => { submitted.push(ev); return ev.map((event, index) => ({ ...event, id: asId<import('@core/contracts').EventId>('saved-' + index), seq: index + 1, at: isoTime(new Date()) })) }, interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'return_to_agent', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `c:${ids.c1}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    })

    const staged = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Return to agent',
      uiContext: { activeTab: 'cases', focused: { kind: 'case', id: ids.c1 }, language: 'en' },
    })
    if (staged.kind !== 'stage_confirmation') throw new Error('expected staged')

    world.seq = 18
    world.cases[ids.c1].owner = { kind: 'staff', staffId: asId<StaffId>('S2') }
    world.cases[ids.c1].status = 'handed_over'
    world.cases[ids.c1].lastSeq = 18

    const res = await ctrl.confirmPending({
      staffId: asId<StaffId>('S1'),
      pendingActionId: staged.pendingActionId,
      decision: 'confirm',
    })
    expect(res).toMatchObject({ ok: false, reason: 'stale_state' })
    expect(submitted).toHaveLength(0)
  })

  test('rejects send_staff_message + returnToAgentAfter as stale_state after a safety handover', async () => {
    const { world, buildInbox, policyRules, ids } = makeStaleFixture()
    const submitted: NewEvent[][] = []
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => world, submit: async (ev) => { submitted.push(ev); return ev.map((event, index) => ({ ...event, id: asId<import('@core/contracts').EventId>('saved-' + index), seq: index + 1, at: isoTime(new Date()) })) }, interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'send_staff_message', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `c:${ids.c1}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        hasFreeformPayload: { probability: 0.95, confidence: 0.95 },
      }),
    })

    const staged = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Tell them the plumber arrives at 4 PM and hand it back to the agent',
      uiContext: { activeTab: 'cases', focused: { kind: 'case', id: ids.c1 }, language: 'en' },
    })
    if (staged.kind !== 'stage_confirmation') throw new Error('expected staged')

    world.seq = 22
    world.cases[ids.c1].status = 'handed_over'
    world.cases[ids.c1].handover = { reason: 'safety', summary: ['Gas smell reported'], at: '2026-11-28T15:00:10.000Z' as IsoTime }
    world.cases[ids.c1].lastSeq = 22

    const res = await ctrl.confirmPending({
      staffId: asId<StaffId>('S1'),
      pendingActionId: staged.pendingActionId,
      decision: 'confirm',
    })
    expect(res).toMatchObject({ ok: false, reason: 'stale_state' })
    expect(submitted).toHaveLength(0)
  })

  test('rejects pendingActionId staged before a worldSeq reset (demo fixture reset)', async () => {
    const demo = createStaffVoiceNavDemoFixture({ secondFactorPasscode: 'fixture-pass' })
    const app = new Hono().route(
      '/',
      createStaffVoiceNavRoutes({ ...demo, logger: { info() {}, warn() {}, error() {} }, config: { demoMode: true } }, demo.redactor, { verifySecondFactor: demo.tokens.checkStaffPasscode }),
    )
    const headers = {
      cookie: `arbio_staff=${demo.staffSession}`,
      'x-requested-with': 'backoffice',
      'content-type': 'application/json',
    }

    await demo.engine.submit([
      {
        actor: { kind: 'staff', staffId: asId<StaffId>('staff-demo-cs') },
        payload: { type: 'case.taken_over', caseId: asId<CaseId>('C-4B'), staffId: asId<StaffId>('staff-demo-cs') },
      },
    ])

    const stageRes = await app.request('/api/staff/voice-nav/command', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: 'Accept proposal',
        uiContext: { activeTab: 'questions', focused: { kind: 'question', id: 'Q-BOILER' }, language: 'en' },
      }),
    })
    const staged = (await stageRes.json()) as { pendingActionId: string }

    demo.reset()

    const confirmRes = await app.request('/api/staff/voice-nav/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({ pendingActionId: staged.pendingActionId, decision: 'confirm' }),
    })
    expect(confirmRes.status).toBe(409)
    expect(demo.snapshot().inbox.counts.questionsOpen).toBe(3)
  })

  test('Logic 11: staging a second mutation supersedes the first pending action so the first cannot be confirmed', async () => {
    const { world, buildInbox, policyRules, ids } = makeStaleFixture()
    const submitted: NewEvent[][] = []
    let call = 0
    const nav: StaffVoiceNavigator = {
      model: 'stub',
      async evaluate(): Promise<NavigatorOutput> {
        call++
        return {
          model: 'stub',
          latencyMs: 5,
          intent: { key: 'take_over_case', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          target: { key: call === 1 ? `c:${ids.c1}` : `c:${ids.c2}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          tab: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          teamFilter: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          rememberScope: { key: 'unspecified', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          hasFreeformPayload: { probability: 0.05, confidence: 0.95 },
          modifiesAmount: { probability: 0.05, confidence: 0.95 },
        }
      },
    }
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => world, submit: async (ev) => { submitted.push(ev); return ev.map((event, index) => ({ ...event, id: asId<import('@core/contracts').EventId>('saved-' + index), seq: index + 1, at: isoTime(new Date()) })) }, interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: nav,
    })

    const p1 = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Take over Unit 1',
      uiContext: { activeTab: 'cases', focused: { kind: 'case', id: ids.c1 }, language: 'en' },
    })
    const p2 = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Take over Unit 2',
      uiContext: { activeTab: 'cases', focused: { kind: 'case', id: ids.c2 }, language: 'en' },
    })
    if (p1.kind !== 'stage_confirmation' || p2.kind !== 'stage_confirmation') throw new Error('expected staged')
    expect(ctrl.pendingCount()).toBe(1)

    const confirmP1 = await ctrl.confirmPending({
      staffId: asId<StaffId>('S1'),
      pendingActionId: p1.pendingActionId,
      decision: 'confirm',
    })
    expect(confirmP1).toMatchObject({ ok: false, reason: 'not_found' })
    expect(submitted).toHaveLength(0)

    const confirmP2 = await ctrl.confirmPending({
      staffId: asId<StaffId>('S1'),
      pendingActionId: p2.pendingActionId,
      decision: 'confirm',
    })
    expect(confirmP2).toMatchObject({ ok: true, status: 'committed' })
    expect(submitted).toHaveLength(1)
  })
})

describe('Security 5, Logic 3 & Logic 4: fail-closed intent/option/proposal routing and synonym summing', () => {
  function makeRoutingFixture() {
    const now = '2026-11-28T15:00:00.000Z' as IsoTime
    const c1 = asId<CaseId>('C-1')
    const qOpts = asId<QuestionId>('Q-OPTS')
    const qNoProp = asId<QuestionId>('Q-NO-PROP')
    const qDecline = asId<QuestionId>('Q-DECLINE')
    const qReject = asId<QuestionId>('Q-REJECT')
    const qApproveProp = asId<QuestionId>('Q-APPROVE-PROP')
    const qAmbigProp = asId<QuestionId>('Q-AMBIG-PROP')
    const qValveA = asId<QuestionId>('Q-VALVE-A')
    const qValveB = asId<QuestionId>('Q-VALVE-B')

    const world: WorldState = {
      seq: 10,
      cases: {
        [c1]: {
          id: c1,
          reservationId: asId<ReservationId>('RES-1'),
          unitId: asId<UnitId>('U-1'),
          buildingId: asId<BuildingId>('B-1'),
          channel: 'web',
          language: 'en',
          status: 'waiting_staff',
          owner: { kind: 'agent' },
          playbookId: 'hot_water',
          category: 'hot_water',
          facts: {},
          factHistory: [],
          guestSummary: ['Cold shower'],
          tone: 'calm',
          wantsHuman: false,
          transcript: [],
          notes: [],
          issueKeys: [],
          media: [],
          selfHelp: [],
          ticketIds: [],
          questionIds: [qOpts, qNoProp, qDecline, qReject, qApproveProp, qAmbigProp, qValveA, qValveB],
          compensation: [],
          systemActions: [],
          verifications: [],
          signals: [],
          resolution: { reopenCount: 0 },
          guestContactCount: 1,
          openedAt: now,
          lastGuestActivityAt: now,
          lastSeq: 10,
          source: 'guest',
        },
      },
      tickets: {},
      questions: {
        [qOpts]: {
          id: qOpts,
          caseIds: [c1],
          kind: 'approval',
          subject: { kind: 'compensation', ruleId: 'comp_1' },
          team: 'finance',
          urgency: 'now',
          text: 'Approve €240 refund?',
          why: 'High refund.',
          options: ['Approve €240 refund', 'Reject'],
          bundleKey: 'q_opts',
          amount: { amountMinor: 24000, currency: 'EUR' },
          scopeHint: { level: 'unit', unitId: asId<UnitId>('U-1'), buildingId: asId<BuildingId>('B-1') },
          status: 'open',
          askedAt: now,
        },
        [qNoProp]: {
          id: qNoProp,
          caseIds: [c1],
          kind: 'approval',
          subject: { kind: 'compensation', ruleId: 'comp_2' },
          team: 'guest_experience',
          urgency: 'now',
          text: 'Approve €60 credit?',
          why: 'No proposal.',
          bundleKey: 'q_noprop',
          amount: { amountMinor: 6000, currency: 'EUR' },
          scopeHint: { level: 'unit', unitId: asId<UnitId>('U-1'), buildingId: asId<BuildingId>('B-1') },
          status: 'open',
          askedAt: now,
        },
        [qDecline]: {
          id: qDecline,
          caseIds: [c1],
          kind: 'approval',
          subject: { kind: 'compensation', ruleId: 'comp_3' },
          team: 'guest_experience',
          urgency: 'now',
          text: 'Approve €80 noise compensation?',
          why: 'Outside policy.',
          proposal: { answer: 'Decline €80 request', basis: 'External construction' },
          bundleKey: 'q_decline',
          amount: { amountMinor: 8000, currency: 'EUR' },
          scopeHint: { level: 'unit', unitId: asId<UnitId>('U-1'), buildingId: asId<BuildingId>('B-1') },
          status: 'open',
          askedAt: now,
        },
        [qReject]: {
          id: qReject,
          caseIds: [c1],
          kind: 'approval',
          subject: { kind: 'compensation', ruleId: 'comp_4' },
          team: 'guest_experience',
          urgency: 'now',
          text: 'Approve €80 claim?',
          why: 'Outside policy.',
          proposal: { answer: 'Reject €80 claim', basis: 'Policy' },
          bundleKey: 'q_reject',
          amount: { amountMinor: 8000, currency: 'EUR' },
          scopeHint: { level: 'unit', unitId: asId<UnitId>('U-1'), buildingId: asId<BuildingId>('B-1') },
          status: 'open',
          askedAt: now,
        },
        [qApproveProp]: {
          id: qApproveProp,
          caseIds: [c1],
          kind: 'approval',
          subject: { kind: 'compensation', ruleId: 'comp_5' },
          team: 'guest_experience',
          urgency: 'now',
          text: 'Approve €40 hot water credit?',
          why: 'Precedent.',
          proposal: { answer: 'Approve €40 credit', basis: 'Precedent' },
          bundleKey: 'q_approve_prop',
          amount: { amountMinor: 4000, currency: 'EUR' },
          scopeHint: { level: 'unit', unitId: asId<UnitId>('U-1'), buildingId: asId<BuildingId>('B-1') },
          status: 'open',
          askedAt: now,
        },
        [qAmbigProp]: {
          id: qAmbigProp,
          caseIds: [c1],
          kind: 'approval',
          subject: { kind: 'compensation', ruleId: 'comp_6' },
          team: 'guest_experience',
          urgency: 'now',
          text: 'Approve €70 reimbursement?',
          why: 'Unclear.',
          proposal: { answer: 'Check with owner first', basis: 'Manual' },
          bundleKey: 'q_ambig_prop',
          amount: { amountMinor: 7000, currency: 'EUR' },
          scopeHint: { level: 'unit', unitId: asId<UnitId>('U-1'), buildingId: asId<BuildingId>('B-1') },
          status: 'open',
          askedAt: now,
        },
        [qValveA]: {
          id: qValveA,
          caseIds: [c1],
          kind: 'knowledge',
          subject: { kind: 'unit_attribute', attributeKey: 'valve', unitId: asId<UnitId>('U-1') },
          team: 'local_ops',
          urgency: 'now',
          text: 'Where is the valve in Unit 1?',
          why: 'Missing fact.',
          options: ['Cabinet under sink', 'Hallway closet', 'Basement'],
          bundleKey: 'q_valve_a',
          scopeHint: { level: 'unit', unitId: asId<UnitId>('U-1'), buildingId: asId<BuildingId>('B-1') },
          status: 'open',
          askedAt: now,
        },
        [qValveB]: {
          id: qValveB,
          caseIds: [c1],
          kind: 'knowledge',
          subject: { kind: 'unit_attribute', attributeKey: 'router', unitId: asId<UnitId>('U-1') },
          team: 'local_ops',
          urgency: 'now',
          text: 'Where is the router in Unit 1?',
          why: 'Missing fact.',
          options: ['Behind TV', 'Living room shelf'],
          bundleKey: 'q_valve_b',
          scopeHint: { level: 'unit', unitId: asId<UnitId>('U-1'), buildingId: asId<BuildingId>('B-1') },
          status: 'open',
          askedAt: now,
        },
      },
      knowledge: {},
      ruleProposals: {},
      issues: {},
      devices: {},
      effects: {},
      approvedRules: [],
    }

    const inbox: StaffInboxView = {
      updatedAt: now,
      counts: { openCases: 1, waitingGuests: 8, openTickets: 0, questionsOpen: 8 },
      questions: Object.values(world.questions).map((q) => ({
        questionId: q.id,
        kind: q.kind,
        team: q.team,
        urgency: q.urgency,
        text: q.text,
        why: q.why,
        context: [],
        ...(q.proposal ? { proposal: q.proposal } : {}),
        ...(q.options ? { options: q.options } : {}),
        ...(q.amount ? { amount: q.amount } : {}),
        waitingGuests: 1,
        waitingSince: now,
        caseIds: q.caseIds,
        scopeHint: q.scopeHint,
        scopeLabel: 'Unit 1',
      })),
      cases: [],
      issues: [],
      tickets: [],
      notices: [],
      ruleProposals: [],
    }

    const policyRules = {
      money: {
        staffSecondFactorAbove: { amountMinor: 10000, currency: 'EUR' },
        seniorApprovalAbove: { amountMinor: 20000, currency: 'EUR' },
      },
    } as unknown as PolicyRules

    const submitted: NewEvent[][] = []
    const makeCtrl = (navigator: StaffVoiceNavigator) =>
      createStaffVoiceNavController({
        engine: {
          eventsOfCase: () => [],
          world: () => world,
          submit: async (ev) => {
            submitted.push(ev)
            return ev.map((event, index) => ({ ...event, id: asId<import('@core/contracts').EventId>('saved-' + index), seq: index + 1, at: isoTime(new Date()) }))
          },
          interpretStaffAnswer: vi.fn(),
        },
        visibility: { staffInbox: () => inbox },
        directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
        playbooks: {} as never,
        policyRules,
        clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
        ids: { next: () => asId<MessageId>('M1') as never },
        redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
        navigator,
      })

    return { makeCtrl, submitted, ids: { qOpts, qNoProp, qDecline, qReject, qApproveProp, qAmbigProp, qValveA, qValveB } }
  }

  test('unfocused answer_question_option and cross-question option selection disambiguate target options instead of approving or corrupting index', async () => {
    const { makeCtrl, ids } = makeRoutingFixture()

    // 1. Unfocused option pick must NOT fall through to approve
    const unfocusedCtrl = makeCtrl(
      makeNav({
        intent: { key: 'answer_question_option', probability: 0.92, confidence: 0.92, margin: 0.85, topCandidates: [] },
        target: { key: `q:${ids.qOpts}`, probability: 0.92, confidence: 0.92, margin: 0.85, topCandidates: [] },
        questionOption: undefined,
      }),
    )
    const r1 = await unfocusedCtrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Pick option 2 (Reject) on Q-OPTS',
      uiContext: { activeTab: 'cases', language: 'en' },
    })
    expect(r1.kind).toBe('disambiguate')
    if (r1.kind === 'disambiguate') {
      expect(r1.candidates.map((c) => c.label)).toEqual(['Approve €240 refund', 'Reject'])
    }

    // 2. Cross-question option: focused on Q-VALVE-A, targeting Q-VALVE-B -> disambiguates Q-VALVE-B options!
    const crossCtrl = makeCtrl(
      makeNav({
        intent: { key: 'answer_question_option', probability: 0.92, confidence: 0.92, margin: 0.85, topCandidates: [] },
        target: { key: `q:${ids.qValveB}`, probability: 0.92, confidence: 0.92, margin: 0.85, topCandidates: [] },
        questionOption: { key: 'option_2', probability: 0.91, confidence: 0.91, margin: 0.85, topCandidates: [] },
      }),
    )
    const r2 = await crossCtrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Pick Hallway closet for Q-VALVE-B',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qValveA }, language: 'en' },
    })
    expect(r2.kind).toBe('disambiguate')
    if (r2.kind === 'disambiguate') {
      expect(r2.candidates.map((c) => c.label)).toEqual(['Behind TV', 'Living room shelf'])
    }
  })

  test('missing proposal and approve/reject on knowledge questions return no_op instead of approving', async () => {
    const { makeCtrl, ids } = makeRoutingFixture()

    const noPropCtrl = makeCtrl(
      makeNav({
        intent: { key: 'answer_question_proposal', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `q:${ids.qNoProp}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    )
    const r1 = await noPropCtrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Accept proposal',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qNoProp }, language: 'en' },
    })
    expect(r1).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })

    const knowledgeApproveCtrl = makeCtrl(
      makeNav({
        intent: { key: 'answer_question_approve', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `q:${ids.qValveA}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    )
    const r2 = await knowledgeApproveCtrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qValveA }, language: 'en' },
    })
    expect(r2).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
  })

  test('"Decline €80 request" proposal stages reject (no amount), and ambiguous proposal returns no_op', async () => {
    const { makeCtrl, submitted, ids } = makeRoutingFixture()

    const declineCtrl = makeCtrl(
      makeNav({
        intent: { key: 'answer_question_proposal', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `q:${ids.qDecline}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    )
    const r1 = await declineCtrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Accept proposal',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qDecline }, language: 'en' },
    })
    expect(r1.kind).toBe('stage_confirmation')
    if (r1.kind !== 'stage_confirmation') throw new Error('expected staged')
    expect(r1.effectPreview.amount).toBeUndefined()
    await declineCtrl.confirmPending({ staffId: asId<StaffId>('S1'), pendingActionId: r1.pendingActionId, decision: 'confirm' })
    expect(submitted).toHaveLength(1)
    expect(submitted[0][0].payload).toMatchObject({ type: 'question.answered', decision: 'reject' })
    expect((submitted[0][0].payload as { amount?: unknown }).amount).toBeUndefined()

    // Ambiguous proposal ("Check with owner first") must NOT silently stage approve
    const ambigCtrl = makeCtrl(
      makeNav({
        intent: { key: 'answer_question_proposal', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `q:${ids.qAmbigProp}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    )
    const r2 = await ambigCtrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Accept proposal',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qAmbigProp }, language: 'en' },
    })
    expect(r2).toMatchObject({ kind: 'no_op', reason: 'unclear' })
  })

  test('target="none" and low-confidence target="current" never stage a mutation on the focused item', async () => {
    const { makeCtrl, ids } = makeRoutingFixture()

    const noneCtrl = makeCtrl(
      makeNav({
        intent: { key: 'answer_question_approve', probability: 0.9, confidence: 0.9, margin: 0.8, topCandidates: [] },
        target: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    )
    const r1 = await noneCtrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve Unit 99Z',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qNoProp }, language: 'en' },
    })
    expect(r1).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })

    const lowCurrentCtrl = makeCtrl(
      makeNav({
        intent: { key: 'answer_question_approve', probability: 0.9, confidence: 0.9, margin: 0.8, topCandidates: [] },
        target: {
          key: 'current',
          probability: 0.34,
          confidence: 0.34,
          margin: 0.02,
          runnerUp: { key: `q:${ids.qOpts}`, probability: 0.32 },
          topCandidates: [
            { key: 'current', probability: 0.34 },
            { key: `q:${ids.qOpts}`, probability: 0.32 },
          ],
        },
      }),
    )
    const r2 = await lowCurrentCtrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve the other one',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qNoProp }, language: 'en' },
    })
    expect(r2.kind).not.toBe('stage_confirmation')
  })

  test('Logic 4: approval synonym summing does not bypass 0.70 floor on reject/missing proposals, but still works on approve proposals', async () => {
    const { makeCtrl, ids } = makeRoutingFixture()

    const makeSplitCtrl = (targetId: QuestionId) =>
      makeCtrl(
        makeNav({
          intent: {
            key: 'answer_question_proposal',
            probability: 0.36,
            confidence: 0.36,
            margin: 0.01,
            runnerUp: { key: 'answer_question_approve', probability: 0.35 },
            topCandidates: [
              { key: 'answer_question_proposal', probability: 0.36 },
              { key: 'answer_question_approve', probability: 0.35 },
            ],
          },
          target: { key: `q:${targetId}`, probability: 0.92, confidence: 0.92, margin: 0.85, topCandidates: [] },
        }),
      )

    // Reject proposal -> opposite actions -> must NOT sum!
    const rejectSplit = await makeSplitCtrl(ids.qReject).handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'hmm maybe',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qReject }, language: 'en' },
    })
    expect(rejectSplit).toMatchObject({ kind: 'no_op', reason: 'unclear' })

    // Missing proposal -> must NOT sum!
    const noPropSplit = await makeSplitCtrl(ids.qNoProp).handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'hmm maybe',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qNoProp }, language: 'en' },
    })
    expect(noPropSplit).toMatchObject({ kind: 'no_op', reason: 'unclear' })

    // Approve proposal -> genuinely equivalent synonyms -> sum >= 0.70 stages approval!
    const approveSplit = await makeSplitCtrl(ids.qApproveProp).handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'approve it',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: ids.qApproveProp }, language: 'en' },
    })
    expect(approveSplit.kind).toBe('stage_confirmation')
  })
})

describe('Logic 2: stale or unrelated focus never silently retargets mutations', () => {
  function makeFocusFixture() {
    const f = makeMoneyFixture({ secondFactorMinor: 10000 })
    // Close Q-BUNDLED so only Q-HIGH-OPTS (€240, finance) remains open!
    f.world.questions[f.ids.qBundled].status = 'answered'
    f.world.cases[f.ids.c2].questionIds = []

    const buildInbox = (): StaffInboxView => ({
      updatedAt: '2026-11-28T15:00:00.000Z' as IsoTime,
      counts: { openCases: 2, waitingGuests: 1, openTickets: 0, questionsOpen: 1 },
      questions: [
        {
          questionId: f.ids.qHighOpts,
          kind: 'approval',
          team: 'finance',
          urgency: 'now',
          text: f.world.questions[f.ids.qHighOpts].text,
          why: f.world.questions[f.ids.qHighOpts].why,
          context: [],
          options: f.world.questions[f.ids.qHighOpts].options,
          amount: f.world.questions[f.ids.qHighOpts].amount,
          waitingGuests: 1,
          waitingSince: '2026-11-28T15:00:00.000Z' as IsoTime,
          caseIds: [f.ids.c1],
          scopeHint: f.world.questions[f.ids.qHighOpts].scopeHint,
          scopeLabel: 'Unit 1',
        },
      ],
      cases: [
        {
          caseId: f.ids.c1,
          unitLabel: 'Unit 1',
          buildingName: 'Building 1',
          category: 'hot_water',
          status: 'waiting_staff',
          headline: 'No hot water',
          handledBy: 'assistant',
          signals: [],
          openedAt: '2026-11-28T15:00:00.000Z' as IsoTime,
          source: 'guest',
        },
        {
          caseId: f.ids.c2,
          unitLabel: 'Unit 2',
          buildingName: 'Building 1',
          category: 'hot_water',
          status: 'open',
          headline: 'Question already answered',
          handledBy: 'assistant',
          signals: [],
          openedAt: '2026-11-28T15:00:00.000Z' as IsoTime,
          source: 'guest',
        },
      ],
      issues: [],
      tickets: [],
      notices: [],
      ruleProposals: [],
    })

    return { ...f, buildInbox }
  }

  test('stale focus on an already-answered question returns no_op instead of approving the sole remaining €240 question', async () => {
    const f = makeFocusFixture()
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => f.world, submit: async () => [], interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: f.buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules: f.policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'answer_question_approve', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: 'current', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    })

    const res = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: f.ids.qBundled }, language: 'en' },
    })
    expect(res).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
  })

  test('unrelated focused case with 0 linked open questions returns no_op instead of approving another case’s question', async () => {
    const f = makeFocusFixture()
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => f.world, submit: async () => [], interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: f.buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules: f.policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'answer_question_approve', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: 'current', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    })

    const res = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve',
      uiContext: { activeTab: 'cases', focused: { kind: 'case', id: f.ids.c2 }, language: 'en' },
    })
    expect(res).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
  })

  test('team-filtered-out focused question does not leak into uiSummary or retarget to a sole question in the active team', async () => {
    const f = makeMoneyFixture({ secondFactorMinor: 10000 })
    let capturedSummary = ''
    const spyNav: StaffVoiceNavigator = {
      model: 'spy',
      async evaluate(input) {
        capturedSummary = input.uiSummary
        return {
          model: 'spy',
          latencyMs: 5,
          intent: { key: 'answer_question_approve', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          target: { key: 'current', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          tab: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          teamFilter: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          rememberScope: { key: 'unspecified', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          hasFreeformPayload: { probability: 0.05, confidence: 0.95 },
          modifiesAmount: { probability: 0.05, confidence: 0.95 },
        }
      },
    }
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => f.world, submit: async () => [], interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: f.buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules: f.policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: spyNav,
    })

    // Focused on Q-BUNDLED (guest_experience) while teamFilter is 'finance' (where only Q-HIGH-OPTS exists)
    const res = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve',
      uiContext: {
        activeTab: 'questions',
        teamFilter: 'finance',
        focused: { kind: 'question', id: f.ids.qBundled },
        language: 'en',
      },
    })
    expect(res).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
    expect(capturedSummary).not.toContain('focused_question_proposal:')
    expect(capturedSummary).toContain('focused: none')
  })
})

describe('Security 6 & Security 11: passcode oracle prevention, attempt limiting, and session-bound pending actions', () => {
  test('Security 6: POST /confirm does not act as a pre-lookup passcode oracle for nonexistent or cancel requests', async () => {
    const demo = createStaffVoiceNavDemoFixture({ secondFactorPasscode: 'stub-2fa-value' })
    const app = new Hono().route(
      '/',
      createStaffVoiceNavRoutes({ ...demo, logger: { info() {}, warn() {}, error() {} }, config: { demoMode: true } }, demo.redactor, { verifySecondFactor: demo.tokens.checkStaffPasscode }),
    )
    const headers = {
      cookie: `arbio_staff=${demo.staffSession}`,
      'x-requested-with': 'backoffice',
      'content-type': 'application/json',
    }

    const wrong = await app.request('/api/staff/voice-nav/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        pendingActionId: 'nonexistent-pending-id',
        decision: 'cancel',
        secondFactorPasscode: 'wrong-guess',
      }),
    })
    const right = await app.request('/api/staff/voice-nav/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        pendingActionId: 'nonexistent-pending-id',
        decision: 'cancel',
        secondFactorPasscode: 'stub-2fa-value',
      }),
    })

    expect(wrong.status).toBe(404)
    expect(right.status).toBe(404)
    expect(await wrong.json()).toMatchObject({ ok: false, reason: 'not_found' })
    expect(await right.json()).toMatchObject({ ok: false, reason: 'not_found' })
  })

  test('Security 6: 3 wrong 2FA passcodes invalidate the staged pending action and 5 failures across re-stagings trigger 429 lockout', async () => {
    const demo = createStaffVoiceNavDemoFixture({ secondFactorPasscode: 'stub-2fa-value' })
    const app = new Hono().route(
      '/',
      createStaffVoiceNavRoutes({ ...demo, logger: { info() {}, warn() {}, error() {} }, config: { demoMode: true } }, demo.redactor, { verifySecondFactor: demo.tokens.checkStaffPasscode }),
    )
    const headers = {
      cookie: `arbio_staff=${demo.staffSession}`,
      'x-requested-with': 'backoffice',
      'content-type': 'application/json',
    }

    const stage = async () => {
      const res = await app.request('/api/staff/voice-nav/command', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          text: 'Approve',
          uiContext: { activeTab: 'questions', focused: { kind: 'question', id: 'Q-2FA' }, language: 'en' },
        }),
      })
      expect(res.status).toBe(200)
      return (await res.json()) as { pendingActionId: string; requiresSecondFactor: boolean }
    }

    const staged1 = await stage()
    expect(staged1.requiresSecondFactor).toBe(true)

    for (let i = 0; i < 3; i++) {
      const bad = await app.request('/api/staff/voice-nav/confirm', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pendingActionId: staged1.pendingActionId,
          decision: 'confirm',
          secondFactorPasscode: `wrong-${i}`,
        }),
      })
      expect(bad.status).toBe(422)
    }

    // 4th attempt with the real passcode fails because the pending action was deleted after 3 bad guesses
    const after3 = await app.request('/api/staff/voice-nav/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        pendingActionId: staged1.pendingActionId,
        decision: 'confirm',
        secondFactorPasscode: 'stub-2fa-value',
      }),
    })
    expect(after3.status).toBe(404)
    expect(demo.snapshot().inbox.questions.some((q) => q.questionId === 'Q-2FA')).toBe(true)

    // Re-stage and fail 2 more times (5 total failures in 5-min window) -> next attempt is throttled with 429!
    const staged2 = await stage()
    for (let i = 0; i < 2; i++) {
      const bad = await app.request('/api/staff/voice-nav/confirm', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pendingActionId: staged2.pendingActionId,
          decision: 'confirm',
          secondFactorPasscode: `wrong-again-${i}`,
        }),
      })
      expect(bad.status).toBe(422)
    }
    const lockedOut = await app.request('/api/staff/voice-nav/confirm', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        pendingActionId: staged2.pendingActionId,
        decision: 'confirm',
        secondFactorPasscode: 'stub-2fa-value',
      }),
    })
    expect(lockedOut.status).toBe(429)
    expect(demo.snapshot().inbox.questions.some((q) => q.questionId === 'Q-2FA')).toBe(true)
  })

  test('Security 11: pending confirmations are bound to the active session hash, blocking both /confirm and voice "Yes" from another session of the same staffId', async () => {
    const demo = createStaffVoiceNavDemoFixture({ secondFactorPasscode: 'stub-2fa' })
    const sharedStaffId = asId<StaffId>('staff-shared-1')
    const validSessions = new Set(['session-alpha-token', 'session-beta-token'])

    const app = new Hono().route(
      '/',
      createStaffVoiceNavRoutes(
        {
          ...demo,
          tokens: {
            verifyStaffSession: (sessionId) => (validSessions.has(sessionId) ? { staffId: sharedStaffId } : undefined),
          },
          logger: { info() {}, warn() {}, error() {} },
          config: { demoMode: true },
        },
        demo.redactor,
        { verifySecondFactor: demo.tokens.checkStaffPasscode },
      ),
    )

    const headersFor = (session: string) => ({
      cookie: `arbio_staff=${session}`,
      'x-requested-with': 'backoffice',
      'content-type': 'application/json',
    })

    const stageRes = await app.request('/api/staff/voice-nav/command', {
      method: 'POST',
      headers: headersFor('session-alpha-token'),
      body: JSON.stringify({
        text: 'Accept proposal',
        uiContext: { activeTab: 'questions', focused: { kind: 'question', id: 'Q-BOILER' }, language: 'en' },
      }),
    })
    expect(stageRes.status).toBe(200)
    const staged = (await stageRes.json()) as { pendingActionId: string }

    // Session B cannot confirm Session A's pending action via POST /confirm
    const crossConfirm = await app.request('/api/staff/voice-nav/confirm', {
      method: 'POST',
      headers: headersFor('session-beta-token'),
      body: JSON.stringify({ pendingActionId: staged.pendingActionId, decision: 'confirm' }),
    })
    expect(crossConfirm.status).toBe(403)
    expect(demo.snapshot().inbox.counts.questionsOpen).toBe(3)

    // Session B cannot confirm Session A's pending action via voice "Yes"
    const crossVoice = await app.request('/api/staff/voice-nav/command', {
      method: 'POST',
      headers: headersFor('session-beta-token'),
      body: JSON.stringify({
        text: 'Yes',
        uiContext: {
          activeTab: 'questions',
          focused: { kind: 'question', id: 'Q-BOILER' },
          pendingActionId: staged.pendingActionId,
          language: 'en',
        },
      }),
    })
    expect(crossVoice.status).toBe(200)
    expect((await crossVoice.json()) as { kind: string }).not.toMatchObject({ kind: 'committed' })
    expect(demo.snapshot().inbox.counts.questionsOpen).toBe(3)

    // Session A itself CAN still confirm its own pending action
    const ownConfirm = await app.request('/api/staff/voice-nav/confirm', {
      method: 'POST',
      headers: headersFor('session-alpha-token'),
      body: JSON.stringify({ pendingActionId: staged.pendingActionId, decision: 'confirm' }),
    })
    expect(ownConfirm.status).toBe(200)
    expect(demo.snapshot().inbox.counts.questionsOpen).toBe(2)
  })
})

describe('Logic 13, Logic 12, Logic 18 & Security 10', () => {
  test('Logic 13: cancel_pending and rememberScope obey the 0.70 confidence floor, and cascaded global scope sets store.as consistently', async () => {
    const f = makeMoneyFixture({ secondFactorMinor: 10000 })
    f.world.questions[f.ids.qBundled].caseIds = [f.ids.c1]
    const submitted: NewEvent[][] = []
    let nextOutput: Partial<NavigatorOutput> = {}
    const interpretStaffAnswer = vi.fn(async () => ({
      answerText: 'Approve 30 euros instead, remember for all properties',
      understoodAs: 'Understood: Approve €30',
      decision: 'approve' as const,
      amount: { amountMinor: 3000, currency: 'EUR' as const },
      suggestedStore: { as: 'none' as const, scopeLevel: 'case' as const },
    }))
    const ctrl = createStaffVoiceNavController({
      engine: {
        eventsOfCase: () => [],
        world: () => f.world,
        submit: async (ev) => {
          submitted.push(ev)
          return ev.map((event, index) => ({ ...event, id: asId<import('@core/contracts').EventId>('saved-' + index), seq: index + 1, at: isoTime(new Date()) }))
        },
        interpretStaffAnswer,
      },
      visibility: { staffInbox: f.buildInbox },
      directory: {
        getUnit: () => ({ label: 'Fixture Loft' }), getBuilding: () => undefined,
        listBuildings: () => [{ id: 'one-building' }], listUnitsInBuilding: () => [{ id: 'one' }, { id: 'two' }],
      } as never,
      playbooks: {} as never,
      policyRules: f.policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: {
        model: 'stub',
        async evaluate() {
          return {
            model: 'stub',
            latencyMs: 5,
            intent: { key: 'unclear', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
            target: { key: 'current', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
            tab: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
            teamFilter: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
            rememberScope: { key: 'unspecified', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
            hasFreeformPayload: { probability: 0.05, confidence: 0.95 },
            modifiesAmount: { probability: 0.05, confidence: 0.95 },
            ...nextOutput,
          }
        },
      },
    })

    // 1. Stage a pending action, then send low-confidence cancel_pending (prob 0.18) -> must NOT cancel!
    nextOutput = {
      intent: { key: 'answer_question_approve', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      rememberScope: { key: 'global', probability: 0.25, confidence: 0.25, margin: 0.05, topCandidates: [] },
    }
    const staged = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: f.ids.qBundled }, language: 'en' },
    })
    expect(staged.kind).toBe('stage_confirmation')
    if (staged.kind !== 'stage_confirmation') throw new Error('expected staged')
    // A low-confidence broad scope leaves the approval case-only.
    expect(staged.effectPreview.storeScope).toBe('case')

    nextOutput = {
      intent: { key: 'cancel_pending', probability: 0.18, confidence: 0.18, margin: 0.01, topCandidates: [] },
      refersToPendingConfirm: { probability: 0.05, confidence: 0.95 },
    }
    const lowCancel = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'uh',
      uiContext: {
        activeTab: 'questions',
        focused: { kind: 'question', id: f.ids.qBundled },
        pendingActionId: staged.pendingActionId,
        language: 'en',
      },
    })
    expect(lowCancel).toMatchObject({ kind: 'no_op', reason: 'unclear' })
    expect(ctrl.pendingCount()).toBe(1)

    // 2. Cascaded rememberScope='global' (prob 0.95) with draft.suggestedStore.as='none' -> store.as becomes 'precedent'!
    nextOutput = {
      intent: { key: 'answer_question_freeform', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      rememberScope: { key: 'global', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      modifiesAmount: { probability: 0.92, confidence: 0.92 },
    }
    const cascaded = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve 30 euros instead, remember for all properties',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: f.ids.qBundled }, language: 'en' },
    })
    expect(cascaded.kind).toBe('stage_confirmation')
    if (cascaded.kind !== 'stage_confirmation') throw new Error('expected staged')
    expect(cascaded.effectPreview.storeScope).toBe('global')
    expect(cascaded.effectPreview.actionLabel).toContain('Fixture Loft')
    expect(cascaded.effectPreview.scopeLabel).toContain('2 units')
    expect(cascaded.effectPreview.scopeLabel).toContain('future matching cases')
    await ctrl.confirmPending({
      staffId: asId<StaffId>('S1'),
      pendingActionId: cascaded.pendingActionId,
      decision: 'confirm',
    })
    expect(submitted).toHaveLength(1)
    expect(submitted[0][0].payload).toMatchObject({
      type: 'question.answered',
      store: { as: 'precedent', scope: { level: 'global' } },
    })
  })

  test('Logic 12: low-confidence non-item nav returns no_op(unclear) and never returns disambiguate with empty candidates', async () => {
    const f = makeMoneyFixture({ secondFactorMinor: 10000 })
    const makeCtrl = (override: Partial<NavigatorOutput>) =>
      createStaffVoiceNavController({
        engine: { eventsOfCase: () => [], world: () => f.world, submit: async () => [], interpretStaffAnswer: vi.fn() },
        visibility: { staffInbox: f.buildInbox },
        directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
        playbooks: {} as never,
        policyRules: f.policyRules,
        clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
        ids: { next: () => asId<MessageId>('M1') as never },
        redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
        navigator: makeNav(override),
      })

    // 1. Low-confidence switch_tab (0.72 < MIN_NAV_PROB 0.78) must return no_op('unclear'), NOT empty disambiguate!
    const lowSwitch = await makeCtrl({
      intent: { key: 'switch_tab', probability: 0.72, confidence: 0.72, margin: 0.15, topCandidates: [] },
      target: { key: 'current', probability: 0.9, confidence: 0.9, margin: 0.8, topCandidates: [{ key: 'current', probability: 0.9 }] },
    }).handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'tabs maybe',
      uiContext: { activeTab: 'questions', language: 'en' },
    })
    expect(lowSwitch).toMatchObject({ kind: 'no_op', reason: 'unclear' })

    // 2. Unfocused focus_item with target='none' must never return disambiguate with candidates: []
    const unfocusedOpen = await makeCtrl({
      intent: { key: 'focus_item', probability: 0.9, confidence: 0.9, margin: 0.8, topCandidates: [] },
      target: { key: 'none', probability: 0.9, confidence: 0.9, margin: 0.8, topCandidates: [{ key: 'none', probability: 0.9 }] },
    }).handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'open something',
      uiContext: { activeTab: 'questions', language: 'en' },
    })
    if (unfocusedOpen.kind === 'disambiguate') {
      expect(unfocusedOpen.candidates.length).toBeGreaterThan(0)
    } else {
      expect(unfocusedOpen.kind).toBe('no_op')
    }
  })

  test('Logic 18: confirming an expired pending action returns reason="expired" (not "not_found") and HTTP 409', async () => {
    let nowMs = Date.parse('2026-11-28T15:00:00.000Z')
    const f = makeMoneyFixture({ secondFactorMinor: 10000 })
    f.world.questions[f.ids.qBundled].caseIds = [f.ids.c1]
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => f.world, submit: async () => [], interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: f.buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules: f.policyRules,
      clock: { now: () => new Date(nowMs) },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'answer_question_approve', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        target: { key: `q:${f.ids.qBundled}`, probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
      }),
    })

    const staged = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve',
      uiContext: { activeTab: 'questions', focused: { kind: 'question', id: f.ids.qBundled }, language: 'en' },
    })
    if (staged.kind !== 'stage_confirmation') throw new Error('expected staged')

    nowMs += THRESHOLDS.PENDING_TTL_MS + 1000
    const res = await ctrl.confirmPending({
      staffId: asId<StaffId>('S1'),
      pendingActionId: staged.pendingActionId,
      decision: 'confirm',
    })
    expect(res).toMatchObject({ ok: false, reason: 'expired' })
    expect(ctrl.pendingCount()).toBe(0)
  })

  test('Security 10: concurrent audio/wav and multipart/form-data requests never exceed 4 concurrent transcribe() calls, and GET /ranked enforces rateLimiter', async () => {
    // 1. audio/wav concurrency cap
    const demo1 = createStaffVoiceNavDemoFixture()
    let active1 = 0
    let max1 = 0
    const release1: Array<() => void> = []
    const app1 = new Hono().route(
      '/',
      createStaffVoiceNavRoutes(
        { ...demo1, logger: { info() {}, warn() {}, error() {} }, config: { demoMode: true } },
        demo1.redactor,
        {
          transcribe: async () => {
            active1++
            max1 = Math.max(max1, active1)
            await new Promise<void>((resolve) => release1.push(resolve))
            active1--
            return 'Next urgent'
          },
        },
      ),
    )

    const wavReqs = Array.from({ length: 10 }, () =>
      app1.request('/api/staff/voice-nav/command', {
        method: 'POST',
        headers: {
          cookie: `arbio_staff=${demo1.staffSession}`,
          'x-requested-with': 'backoffice',
          'content-type': 'audio/wav',
          'x-ui-context': JSON.stringify({ activeTab: 'questions', language: 'en' }),
        },
        body: Uint8Array.of(1, 2, 3, 4),
      }),
    )
    await new Promise((r) => setTimeout(r, 30))
    const peak1 = max1
    while (release1.length > 0) release1.shift()!()
    const wavRes = await Promise.all(wavReqs)
    expect(peak1).toBeLessThanOrEqual(4)
    expect(wavRes.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(6)

    // 2. multipart/form-data concurrency cap
    const demo2 = createStaffVoiceNavDemoFixture()
    let active2 = 0
    let max2 = 0
    const release2: Array<() => void> = []
    const app2 = new Hono().route(
      '/',
      createStaffVoiceNavRoutes(
        { ...demo2, logger: { info() {}, warn() {}, error() {} }, config: { demoMode: true } },
        demo2.redactor,
        {
          transcribe: async () => {
            active2++
            max2 = Math.max(max2, active2)
            await new Promise<void>((resolve) => release2.push(resolve))
            active2--
            return 'Next urgent'
          },
        },
      ),
    )
    const mpReqs = Array.from({ length: 10 }, () => {
      const form = new FormData()
      form.append('audio', new File([Uint8Array.of(1, 2, 3, 4)], 'cmd.wav', { type: 'audio/wav' }))
      form.append('uiContext', JSON.stringify({ activeTab: 'questions', language: 'en' }))
      return app2.request('/api/staff/voice-nav/command', {
        method: 'POST',
        headers: { cookie: `arbio_staff=${demo2.staffSession}`, 'x-requested-with': 'backoffice' },
        body: form,
      })
    })
    await new Promise((r) => setTimeout(r, 40))
    const peak2 = max2
    while (release2.length > 0) release2.shift()!()
    const mpRes = await Promise.all(mpReqs)
    expect(peak2).toBeLessThanOrEqual(4)
    expect(mpRes.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(6)

    // 3. GET /ranked rate limit
    const demo3 = createStaffVoiceNavDemoFixture()
    const rateLimiter = { take: vi.fn(() => ({ ok: false, retryAfterSeconds: 7 })) }
    const app3 = new Hono().route(
      '/',
      createStaffVoiceNavRoutes(
        { ...demo3, rateLimiter, logger: { info() {}, warn() {}, error() {} }, config: { demoMode: true } },
        demo3.redactor,
      ),
    )
    const rankedRes = await app3.request('/api/staff/voice-nav/ranked', {
      headers: { cookie: `arbio_staff=${demo3.staffSession}` },
    })
    expect(rateLimiter.take).toHaveBeenCalled()
    expect(rankedRes.status).toBe(429)
    expect(rankedRes.headers.get('retry-after')).toBe('7')
  })
})

describe('Logic 5: guide_agent_action respects src/core/state transitions and rejects directive=none', () => {
  function makeGuideFixture() {
    const f = makeMoneyFixture({ secondFactorMinor: 10000 })
    // C-1 is waiting_staff (owned by agent, wantsHuman=true); C-2 is handed_over (owned by S1)
    f.world.cases[f.ids.c1].status = 'waiting_staff'
    f.world.cases[f.ids.c1].wantsHuman = true
    f.world.cases[f.ids.c2].status = 'handed_over'
    f.world.cases[f.ids.c2].owner = { kind: 'staff', staffId: asId<StaffId>('S1') }
    f.world.cases[f.ids.c2].wantsHuman = true
    f.world.cases[f.ids.c2].questionIds = []

    const buildInbox = (): StaffInboxView => ({
      ...f.buildInbox(),
      cases: [
        {
          caseId: f.ids.c1,
          unitLabel: 'Unit 1',
          buildingName: 'Building 1',
          category: 'hot_water',
          status: f.world.cases[f.ids.c1].status,
          headline: 'No hot water',
          handledBy: 'assistant',
          signals: [],
          openedAt: f.world.cases[f.ids.c1].openedAt,
          source: 'guest',
        },
        {
          caseId: f.ids.c2,
          unitLabel: 'Unit 2',
          buildingName: 'Building 1',
          category: 'hot_water',
          status: f.world.cases[f.ids.c2].status,
          headline: 'Escalated boiler check',
          handledBy: 'team',
          signals: [],
          openedAt: f.world.cases[f.ids.c2].openedAt,
          source: 'guest',
        },
      ],
    })
    return { ...f, buildInbox }
  }

  test('refuses non-handover guide_agent_action on waiting_staff cases so case.returned_to_agent cannot reopen them', async () => {
    const f = makeGuideFixture()
    const submitted: NewEvent[][] = []
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => f.world, submit: async (ev) => { submitted.push(ev); return ev.map((event, index) => ({ ...event, id: asId<import('@core/contracts').EventId>('saved-' + index), seq: index + 1, at: isoTime(new Date()) })) }, interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: f.buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules: f.policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'guide_agent_action', probability: 0.94, confidence: 0.94, margin: 0.85, topCandidates: [] },
        target: { key: `c:${f.ids.c1}`, probability: 0.94, confidence: 0.94, margin: 0.85, topCandidates: [] },
        agentDirective: { key: 'request_media', probability: 0.92, confidence: 0.92, margin: 0.85, topCandidates: [] },
      }),
    })

    const res = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Ask for a photo of the boiler display',
      uiContext: { activeTab: 'cases', focused: { kind: 'case', id: f.ids.c1 }, language: 'en' },
    })
    expect(res).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })
    expect(submitted).toHaveLength(0)
  })

  test('rejects directive="none" without freeform payload instead of staging "[Directive: none]"', async () => {
    const f = makeGuideFixture()
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => f.world, submit: async () => [], interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: f.buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules: f.policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'guide_agent_action', probability: 0.94, confidence: 0.94, margin: 0.85, topCandidates: [] },
        target: { key: `c:${f.ids.c2}`, probability: 0.94, confidence: 0.94, margin: 0.85, topCandidates: [] },
        agentDirective: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
        hasFreeformPayload: { probability: 0.05, confidence: 0.95 },
      }),
    })

    const res = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'handle it',
      uiContext: { activeTab: 'cases', focused: { kind: 'case', id: f.ids.c2 }, language: 'en' },
    })
    expect(res).toMatchObject({ kind: 'no_op', reason: 'unclear' })
  })

  test('allows guide_agent_action on a handed_over case and folds cleanly through real stateApi.apply', async () => {
    const f = makeGuideFixture()
    const submitted: NewEvent[][] = []
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => f.world, submit: async (ev) => { submitted.push(ev); return ev.map((event, index) => ({ ...event, id: asId<import('@core/contracts').EventId>('saved-' + index), seq: index + 1, at: isoTime(new Date()) })) }, interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: f.buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules: f.policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'guide_agent_action', probability: 0.94, confidence: 0.94, margin: 0.85, topCandidates: [] },
        target: { key: `c:${f.ids.c2}`, probability: 0.94, confidence: 0.94, margin: 0.85, topCandidates: [] },
        agentDirective: { key: 'request_media', probability: 0.92, confidence: 0.92, margin: 0.85, topCandidates: [] },
      }),
    })

    const staged = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Ask for a photo of the boiler display',
      uiContext: { activeTab: 'cases', focused: { kind: 'case', id: f.ids.c2 }, language: 'en' },
    })
    expect(staged.kind).toBe('stage_confirmation')
    if (staged.kind !== 'stage_confirmation') throw new Error('expected staged')
    expect(staged.effectPreview.note).toContain('[Directive: request_media]')

    const commit = await ctrl.confirmPending({
      staffId: asId<StaffId>('S1'),
      pendingActionId: staged.pendingActionId,
      decision: 'confirm',
    })
    expect(commit).toMatchObject({ ok: true, status: 'committed', committedEventTypes: ['case.returned_to_agent'] })

    let folded = f.world
    for (const [idx, ev] of submitted[0].entries()) {
      folded = stateApi.apply(folded, {
        ...ev,
        id: asId(`E_${idx}`),
        seq: folded.seq + 1,
        at: '2026-11-28T15:01:00.000Z' as IsoTime,
      })
    }
    expect(folded.cases[f.ids.c2].owner).toEqual({ kind: 'agent' })
    expect(folded.cases[f.ids.c2].status).toBe('open')
    expect(folded.cases[f.ids.c2].wantsHuman).toBe(false)
  })

  test('send_staff_message does not rely on frozen takeOverFirst when case ownership flips to agent between stage and confirm', async () => {
    const f = makeGuideFixture()
    const submitted: NewEvent[][] = []
    const ctrl = createStaffVoiceNavController({
      engine: { eventsOfCase: () => [], world: () => f.world, submit: async (ev) => { submitted.push(ev); return ev.map((event, index) => ({ ...event, id: asId<import('@core/contracts').EventId>('saved-' + index), seq: index + 1, at: isoTime(new Date()) })) }, interpretStaffAnswer: vi.fn() },
      visibility: { staffInbox: f.buildInbox },
      directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
      playbooks: {} as never,
      policyRules: f.policyRules,
      clock: { now: () => new Date('2026-11-28T15:00:00.000Z') },
      ids: { next: () => asId<MessageId>('M1') as never },
      redactor: { forReservation: () => (t) => t as RedactedText, generic: (t) => t as RedactedText },
      navigator: makeNav({
        intent: { key: 'send_staff_message', probability: 0.94, confidence: 0.94, margin: 0.85, topCandidates: [] },
        target: { key: `c:${f.ids.c2}`, probability: 0.94, confidence: 0.94, margin: 0.85, topCandidates: [] },
        hasFreeformPayload: { probability: 0.95, confidence: 0.95 },
      }),
    })

    // Stage while S1 owns C-2 (takeOverFirst = false)
    const staged = await ctrl.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Tell them the technician arrives at 5 PM',
      uiContext: { activeTab: 'cases', focused: { kind: 'case', id: f.ids.c2 }, language: 'en' },
    })
    if (staged.kind !== 'stage_confirmation') throw new Error('expected staged')

    // Ownership flips back to agent before confirmation -> rejected as stale_state instead of emitting bare staff.message_sent!
    f.world.cases[f.ids.c2].owner = { kind: 'agent' }
    const res = await ctrl.confirmPending({
      staffId: asId<StaffId>('S1'),
      pendingActionId: staged.pendingActionId,
      decision: 'confirm',
    })
    expect(res).toMatchObject({ ok: false, reason: 'stale_state' })
    expect(submitted).toHaveLength(0)
  })
})
