import { describe, expect, test, vi } from 'vitest'
import {
  asId,
  isoTime,
  type BuildingId,
  type CaseId,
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
import type { RedactedText, Redactor } from '../../core/contracts/security'
import type { WorldState } from '../../core/contracts/state'
import type { StaffInboxView } from '../../core/contracts/views'
import { createStaffVoiceNavController, THRESHOLDS } from './controller'
import { createMockStaffVoiceNavigator } from './mock-navigator'
import type { NavigatorInput, NavigatorOutput, StaffUiContext, StaffVoiceNavigator } from './types'

function createFixture(overrides?: { navigator?: StaffVoiceNavigator; staffSecondFactorMinor?: number }) {
  let nowMs = Date.parse('2026-11-28T15:00:00.000Z')
  let msgCounter = 0
  const submitted: NewEvent[][] = []

  const case4B = asId<CaseId>('C_4B')
  const case2A = asId<CaseId>('C_2A')
  const qBoiler = asId<QuestionId>('Q_BOILER')
  const qRefundBig = asId<QuestionId>('Q_REFUND_BIG')
  const rule1 = asId<RuleProposalId>('R_WIFI')

  const world: WorldState = {
    seq: 42,
    cases: {
      [case4B]: {
        id: case4B,
        reservationId: asId<ReservationId>('RES_4B'),
        unitId: asId<UnitId>('U_4B'),
        buildingId: asId<BuildingId>('B_MITTE'),
        channel: 'web',
        language: 'de',
        status: 'waiting_staff',
        owner: { kind: 'agent' },
        playbookId: 'hot_water',
        category: 'hot_water',
        facts: {},
        factHistory: [],
        guestSummary: ['No hot water'],
        tone: 'frustrated',
        wantsHuman: false,
        transcript: [],
        notes: [],
        issueKeys: [],
        media: [],
        selfHelp: [],
        ticketIds: [],
        questionIds: [qBoiler],
        compensation: [],
        systemActions: [],
        verifications: [],
        signals: [],
        resolution: { reopenCount: 0 },
        guestContactCount: 2,
        openedAt: '2026-11-28T14:00:00.000Z' as IsoTime,
        lastGuestActivityAt: '2026-11-28T14:30:00.000Z' as IsoTime,
        lastSeq: 40,
        source: 'guest',
      },
      [case2A]: {
        id: case2A,
        reservationId: asId<ReservationId>('RES_2A'),
        unitId: asId<UnitId>('U_2A'),
        buildingId: asId<BuildingId>('B_MITTE'),
        channel: 'web',
        language: 'en',
        status: 'handed_over',
        owner: { kind: 'staff', staffId: asId<StaffId>('S1') },
        playbookId: 'wifi',
        category: 'wifi',
        facts: {},
        factHistory: [],
        guestSummary: ['Wi-Fi dead'],
        tone: 'calm',
        wantsHuman: true,
        transcript: [],
        notes: [],
        issueKeys: [],
        media: [],
        selfHelp: [],
        ticketIds: [],
        questionIds: [qRefundBig],
        compensation: [],
        systemActions: [],
        verifications: [],
        signals: [],
        resolution: { reopenCount: 0 },
        guestContactCount: 1,
        openedAt: '2026-11-28T14:10:00.000Z' as IsoTime,
        lastGuestActivityAt: '2026-11-28T14:20:00.000Z' as IsoTime,
        lastSeq: 42,
        source: 'guest',
      },
    },
    tickets: {},
    questions: {
      [qBoiler]: {
        id: qBoiler,
        caseIds: [case4B, case2A],
        kind: 'approval',
        subject: { kind: 'compensation', ruleId: 'comp_hot_water' },
        team: 'guest_experience',
        urgency: 'now',
        text: 'Approve €40 hot water credit for Building Mitte?',
        why: 'Boiler outage affects 2 units.',
        proposal: { answer: 'Approve €40 credit', basis: 'Precedent' },
        bundleKey: 'boiler_credit_b_mitte',
        amount: { amountMinor: 4000, currency: 'EUR' },
        scopeHint: { level: 'building', buildingId: asId<BuildingId>('B_MITTE') },
        status: 'open',
        askedAt: '2026-11-28T14:35:00.000Z' as IsoTime,
      },
      [qRefundBig]: {
        id: qRefundBig,
        caseIds: [case2A],
        kind: 'approval',
        subject: { kind: 'compensation', ruleId: 'comp_wifi' },
        team: 'finance',
        urgency: 'now',
        text: 'Approve €250 refund for Unit 2A?',
        why: 'Exceeds standard compensation limit.',
        bundleKey: 'big_refund_2a',
        amount: { amountMinor: 25000, currency: 'EUR' },
        scopeHint: { level: 'unit', unitId: asId<UnitId>('U_2A'), buildingId: asId<BuildingId>('B_MITTE') },
        status: 'open',
        askedAt: '2026-11-28T14:40:00.000Z' as IsoTime,
      },
    },
    knowledge: {},
    ruleProposals: {
      [rule1]: {
        id: rule1,
        basedOn: [],
        text: 'Auto-approve €30 Wi-Fi outage credit?',
        effect: { kind: 'auto_approve_compensation', category: 'wifi', max: { amountMinor: 3000, currency: 'EUR' } },
        status: 'proposed',
        proposedAt: '2026-11-28T13:00:00.000Z' as IsoTime,
      },
    },
    issues: {},
    devices: {},
    effects: {},
    approvedRules: [],
  }

  const inbox: StaffInboxView = {
    updatedAt: '2026-11-28T15:00:00.000Z' as IsoTime,
    counts: { openCases: 2, waitingGuests: 3, openTickets: 0, questionsOpen: 2 },
    questions: [
      {
        questionId: qBoiler,
        kind: 'approval',
        team: 'guest_experience',
        urgency: 'now',
        text: 'Approve €40 hot water credit for Building Mitte?',
        why: 'Boiler outage affects 2 units.',
        context: ['2 guests waiting.'],
        proposal: { answer: 'Approve €40 credit', basis: 'Precedent' },
        amount: { amountMinor: 4000, currency: 'EUR' },
        waitingGuests: 2,
        waitingSince: '2026-11-28T14:35:00.000Z' as IsoTime,
        caseIds: [case4B, case2A],
        scopeHint: { level: 'building', buildingId: asId<BuildingId>('B_MITTE') },
        scopeLabel: 'Building Mitte',
      },
      {
        questionId: qRefundBig,
        kind: 'approval',
        team: 'finance',
        urgency: 'now',
        text: 'Approve €250 refund for Unit 2A?',
        why: 'Exceeds standard compensation limit.',
        context: ['Large refund request.'],
        amount: { amountMinor: 25000, currency: 'EUR' },
        waitingGuests: 1,
        waitingSince: '2026-11-28T14:40:00.000Z' as IsoTime,
        caseIds: [case2A],
        scopeHint: { level: 'unit', unitId: asId<UnitId>('U_2A'), buildingId: asId<BuildingId>('B_MITTE') },
        scopeLabel: 'Unit 2A',
      },
    ],
    cases: [
      {
        caseId: case4B,
        unitLabel: 'Unit 4B',
        buildingName: 'Building Mitte',
        category: 'hot_water',
        status: 'waiting_staff',
        headline: 'No hot water since morning',
        handledBy: 'assistant',
        signals: ['long_wait'],
        openedAt: '2026-11-28T14:00:00.000Z' as IsoTime,
        waitingSince: '2026-11-28T14:35:00.000Z' as IsoTime,
        source: 'guest',
      },
      {
        caseId: case2A,
        unitLabel: 'Unit 2A',
        buildingName: 'Building Mitte',
        category: 'wifi',
        status: 'handed_over',
        headline: 'Wi-Fi offline',
        handledBy: 'team',
        signals: [],
        openedAt: '2026-11-28T14:10:00.000Z' as IsoTime,
        source: 'guest',
      },
    ],
    issues: [],
    tickets: [],
    notices: [],
    ruleProposals: [
      {
        ruleProposalId: rule1,
        text: 'Auto-approve €30 Wi-Fi outage credit?',
        basedOnCount: 4,
        proposedAt: '2026-11-28T13:00:00.000Z' as IsoTime,
      },
    ],
  }

  const interpretStaffAnswer = vi.fn(async ({ text }: { questionId: QuestionId; text?: string }) => ({
    answerText: text ?? '',
    understoodAs: 'Understood: Approve €30 credit for this case only.',
    decision: 'approve' as const,
    amount: { amountMinor: 3000, currency: 'EUR' as const },
    suggestedStore: { as: 'precedent' as const, scopeLevel: 'case' as const },
  }))

  const redactor: Redactor = {
    forReservation: (resId) => (text) => {
      let out = text
      if (resId === 'RES_4B') out = out.replace(/Maria Muster/gi, '[GUEST_NAME]').replace(/8492/g, '[CODE]')
      if (resId === 'RES_2A') out = out.replace(/John Doe/gi, '[GUEST_NAME]')
      return out as RedactedText
    },
    generic: (text) => text.replace(/\+49\d+/g, '[PHONE]') as RedactedText,
  }

  const policyRules = {
    money: {
      staffSecondFactorAbove: { amountMinor: overrides?.staffSecondFactorMinor ?? 10000, currency: 'EUR' },
      seniorApprovalAbove: { amountMinor: 20000, currency: 'EUR' },
    },
  } as unknown as PolicyRules

  const controller = createStaffVoiceNavController({
    engine: {
      eventsOfCase: () => [],
      world: () => world,
      submit: async (events) => {
        submitted.push(events)
        return events.map((event, index) => ({ ...event, id: asId<import('@core/contracts').EventId>('saved-' + index), seq: index + 1, at: isoTime(new Date()) }))
      },
      interpretStaffAnswer,
    },
    visibility: { staffInbox: () => inbox },
    directory: { getUnit: () => undefined, getBuilding: () => undefined } as never,
    playbooks: {} as never,
    policyRules,
    clock: { now: () => new Date(nowMs) },
    ids: {
      next: () => asId<MessageId>(`MSG_${++msgCounter}`) as never,
    },
    redactor,
    navigator: overrides?.navigator ?? createMockStaffVoiceNavigator(),
  })

  const ui = (patch: Partial<StaffUiContext> = {}): StaffUiContext => ({
    activeTab: 'questions',
    language: 'en',
    ...patch,
  })

  return {
    controller,
    world,
    inbox,
    submitted,
    interpretStaffAnswer,
    ui,
    advanceMs: (ms: number) => {
      nowMs += ms
    },
    ids: { case4B, case2A, qBoiler, qRefundBig, rule1 },
  }
}

describe('StaffVoiceNavController', () => {
  test('auto-executes high-confidence read-only UI nav and stages + commits bundled multi-case approval by voice', async () => {
    const f = createFixture()
    const staffId = asId<StaffId>('S1')

    // 1. "Next urgent" -> snaps directly to bundled boiler question (Tier 1)
    const navRes = await f.controller.handleCommand({
      staffId,
      utterance: 'Next urgent',
      uiContext: f.ui(),
    })
    expect(navRes.kind).toBe('ui_action')
    if (navRes.kind === 'ui_action') {
      expect(navRes.action).toEqual({
        type: 'focus_item',
        itemKind: 'question',
        id: 'Q_BOILER',
        key: 'q:Q_BOILER',
      })
      expect(navRes.telemetry.outputTokens).toBe(0)
    }

    // 2. "Accept proposal and remember for this building" -> stages confirmation, zero modelFast cascade!
    const stageRes = await f.controller.handleCommand({
      staffId,
      utterance: 'Accept proposal and remember for this building',
      uiContext: f.ui({ focused: { kind: 'question', id: 'Q_BOILER' } }),
    })
    expect(stageRes.kind).toBe('stage_confirmation')
    expect(f.interpretStaffAnswer).not.toHaveBeenCalled()
    if (stageRes.kind !== 'stage_confirmation') throw new Error('expected staged')
    expect(stageRes.effectPreview.affectedCases).toBe(2)
    expect(stageRes.effectPreview.storeScope).toBe('building')
    expect(stageRes.requiresTapOnly).toBe(false)

    // 3. Voice "Yes" commits QuestionAnswered (via: 'voice') unblocking both cases
    const commitRes = await f.controller.handleCommand({
      staffId,
      utterance: 'Yes',
      uiContext: f.ui({
        focused: { kind: 'question', id: 'Q_BOILER' },
        pendingActionId: stageRes.pendingActionId,
      }),
    })
    expect(commitRes.kind).toBe('committed')
    expect(f.submitted).toHaveLength(1)
    const event = f.submitted[0][0].payload
    expect(event.type).toBe('question.answered')
    if (event.type === 'question.answered') {
      expect(event.via).toBe('voice')
      expect(event.decision).toBe('approve')
      expect(event.store.scope).toEqual({ level: 'building', buildingId: 'B_MITTE' })
    }
  })

  test('cascades to engine.interpretStaffAnswer when staff modifies amount or speaks freeform answer', async () => {
    const f = createFixture()
    const staffId = asId<StaffId>('S1')

    const stageRes = await f.controller.handleCommand({
      staffId,
      utterance: 'Approve 30 euros instead, just this case',
      uiContext: f.ui({ focused: { kind: 'question', id: 'Q_BOILER' } }),
    })
    expect(f.interpretStaffAnswer).toHaveBeenCalledTimes(1)
    expect(stageRes.kind).toBe('stage_confirmation')
    if (stageRes.kind === 'stage_confirmation') {
      expect(stageRes.telemetry.cascadedToModelFast).toBe(true)
      expect(stageRes.effectPreview.amount).toEqual({ amountMinor: 3000, currency: 'EUR' })
      expect(stageRes.effectPreview.storeScope).toBe('case')
    }
  })

  test('enforces requiresTapOnly + secondFactorVerified when amount exceeds staffSecondFactorAbove', async () => {
    const f = createFixture({ staffSecondFactorMinor: 10000 })
    const staffId = asId<StaffId>('S1')

    const staged = await f.controller.handleCommand({
      staffId,
      utterance: 'Approve',
      uiContext: f.ui({ focused: { kind: 'question', id: 'Q_REFUND_BIG' } }),
    })
    expect(staged.kind).toBe('stage_confirmation')
    if (staged.kind !== 'stage_confirmation') throw new Error('expected staged')
    expect(staged.requiresTapOnly).toBe(true)
    expect(staged.requiresSecondFactor).toBe(true)

    // Voice "Yes" MUST NOT commit a high-value payout
    const voiceYes = await f.controller.handleCommand({
      staffId,
      utterance: 'Yes',
      uiContext: f.ui({ focused: { kind: 'question', id: 'Q_REFUND_BIG' }, pendingActionId: staged.pendingActionId }),
    })
    expect(voiceYes.kind).toBe('stage_confirmation')
    expect(f.submitted).toHaveLength(0)

    // Direct confirm without secondFactorVerified fails
    const unverified = await f.controller.confirmPending({
      staffId,
      pendingActionId: staged.pendingActionId,
      decision: 'confirm',
      secondFactorVerified: false,
    })
    expect(unverified).toMatchObject({ ok: false, reason: 'second_factor_required' })

    // Verified second factor commits cleanly
    const verified = await f.controller.confirmPending({
      staffId,
      pendingActionId: staged.pendingActionId,
      decision: 'confirm',
      secondFactorVerified: true,
    })
    expect(verified).toMatchObject({ ok: true, status: 'committed' })
    expect(f.submitted).toHaveLength(1)
  })

  test('disambiguates instead of guessing when two refund targets have close probabilities', async () => {
    const f = createFixture()
    const res = await f.controller.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve the refund',
      uiContext: f.ui(), // no focused item!
    })
    expect(res.kind).toBe('disambiguate')
    if (res.kind === 'disambiguate') {
      expect(res.candidates.length).toBeGreaterThanOrEqual(2)
    }
    expect(f.submitted).toHaveLength(0)
  })

  test('rejects low-confidence (< 0.70) navigator outputs safely', async () => {
    const lowConfNav: StaffVoiceNavigator = {
      model: 'fake-decision-1',
      async evaluate(): Promise<NavigatorOutput> {
        return {
          model: 'fake-decision-1',
          latencyMs: 110,
          intent: { key: 'answer_question_approve', probability: 0.62, confidence: 0.62, margin: 0.3, topCandidates: [] },
          target: { key: 'q:Q_BOILER', probability: 0.9, confidence: 0.9, margin: 0.8, topCandidates: [] },
          tab: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          teamFilter: { key: 'none', probability: 0.95, confidence: 0.95, margin: 0.9, topCandidates: [] },
          rememberScope: { key: 'unspecified', probability: 0.9, confidence: 0.9, margin: 0.8, topCandidates: [] },
          hasFreeformPayload: { probability: 0.05, confidence: 0.95 },
          modifiesAmount: { probability: 0.02, confidence: 0.98 },
        }
      },
    }
    const f = createFixture({ navigator: lowConfNav })
    const res = await f.controller.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'maybe approve',
      uiContext: f.ui({ focused: { kind: 'question', id: 'Q_BOILER' } }),
    })
    expect(res.kind).toBe('no_op')
    if (res.kind === 'no_op') expect(res.reason).toBe('unclear')
  })

  test('scrubs multi-reservation PII and secrets BEFORE sending utterance to navigator', async () => {
    const seenInputs: NavigatorInput[] = []
    const spyNav: StaffVoiceNavigator = {
      model: 'spy-decision-1',
      async evaluate(input) {
        seenInputs.push(input)
        return createMockStaffVoiceNavigator().evaluate(input)
      },
    }
    const f = createFixture({ navigator: spyNav })
    await f.controller.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Open Unit 4B for Maria Muster code 8492 phone +49176123456',
      uiContext: f.ui(),
    })
    expect(seenInputs).toHaveLength(1)
    expect(seenInputs[0].utterance).not.toContain('Maria Muster')
    expect(seenInputs[0].utterance).not.toContain('8492')
    expect(seenInputs[0].utterance).not.toContain('+49176123456')
    expect(seenInputs[0].utterance).toContain('[GUEST_NAME]')
    expect(seenInputs[0].utterance).toContain('[CODE]')
    expect(seenInputs[0].utterance).toContain('[PHONE]')
  })

  test('blocks cross-staff confirmation and expires pending actions after TTL', async () => {
    const f = createFixture()
    const staged = await f.controller.handleCommand({
      staffId: asId<StaffId>('S1'),
      utterance: 'Approve rule',
      uiContext: f.ui({ focused: { kind: 'rule', id: 'R_WIFI' } }),
    })
    if (staged.kind !== 'stage_confirmation') throw new Error('expected staged')

    const crossStaff = await f.controller.confirmPending({
      staffId: asId<StaffId>('S2'),
      pendingActionId: staged.pendingActionId,
      decision: 'confirm',
    })
    expect(crossStaff).toMatchObject({ ok: false, reason: 'forbidden' })

    f.advanceMs(THRESHOLDS.PENDING_TTL_MS + 1000)
    const expired = await f.controller.confirmPending({
      staffId: asId<StaffId>('S1'),
      pendingActionId: staged.pendingActionId,
      decision: 'confirm',
    })
    expect(expired.ok).toBe(false)
    expect(f.controller.pendingCount()).toBe(0)
  })

  test('supports combined "tell them ... and hand it back to the agent" and agent steering directives', async () => {
    const f = createFixture()
    const staffId = asId<StaffId>('S1')

    const staged = await f.controller.handleCommand({
      staffId,
      utterance: 'Tell them the plumber arrives at 4 PM and hand it back to the agent',
      uiContext: f.ui({ activeTab: 'cases', focused: { kind: 'case', id: 'C_4B' } }),
    })
    expect(staged.kind).toBe('stage_confirmation')
    if (staged.kind !== 'stage_confirmation') throw new Error('expected staged')
    expect(staged.effectPreview.draftText).toBe('the plumber arrives at 4 PM')

    const commit = await f.controller.confirmPending({
      staffId,
      pendingActionId: staged.pendingActionId,
      decision: 'confirm',
    })
    expect(commit).toMatchObject({
      ok: true,
      committedEventTypes: ['case.taken_over', 'staff.message_sent', 'case.returned_to_agent'],
    })

    // Guide agent directive (request_media) is only allowed on handed_over cases (C_2A), not waiting_staff (C_4B)
    const guideBlocked = await f.controller.handleCommand({
      staffId,
      utterance: 'Ask for a photo of the boiler display',
      uiContext: f.ui({ activeTab: 'cases', focused: { kind: 'case', id: 'C_4B' } }),
    })
    expect(guideBlocked).toMatchObject({ kind: 'no_op', reason: 'invalid_target' })

    const guide = await f.controller.handleCommand({
      staffId,
      utterance: 'Ask for a photo of the router lights',
      uiContext: f.ui({ activeTab: 'cases', focused: { kind: 'case', id: 'C_2A' } }),
    })
    expect(guide.kind).toBe('stage_confirmation')
    if (guide.kind !== 'stage_confirmation') throw new Error('expected staged')
    expect(guide.effectPreview.note).toContain('[Directive: request_media]')
  })
})
