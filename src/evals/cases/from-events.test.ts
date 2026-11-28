import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, ContractorId, EventPayload, MessageId, PlanId, QuestionId, StaffId, TicketId } from '@core/contracts'
import { containsContactData } from '../gaps/util'
import { BUILDING, LogBuilder, RES_1, UNIT_A, at, fakeDeps } from '../gaps/test-fixtures'
import { caseTexts, casesFromEvents } from './index'

const deps = fakeDeps()
const CASE_1 = asId<CaseId>('case-1')
const STAFF = asId<StaffId>('staff-1')
const TICKET = asId<TicketId>('tkt-1')
const CONTRACTOR = asId<ContractorId>('ctr-1')
const PLAN = asId<PlanId>('plan-1')
const MODEL = { provider: 'mock', model: 'mock-1' }

function baseCase(log: LogBuilder): void {
  log.add({ type: 'case.opened', caseId: CASE_1, reservationId: RES_1, unitId: UNIT_A, buildingId: BUILDING, channel: 'web', language: 'de' }, 0)
  log.add(
    {
      type: 'guest.message_received',
      caseId: CASE_1,
      messageId: asId<MessageId>('m-1'),
      text: 'Hallo, hier ist Maria Muster, der Wasserhahn im Bad tropft. Rufen Sie mich an: +49 151 2345 6789',
      via: 'chat',
      mediaIds: [],
    },
    1,
  )
  log.add({ type: 'case.classified', caseId: CASE_1, playbookId: 'tap', category: 'tap', confidence: 0.9, model: MODEL }, 2)
  log.add(
    {
      type: 'facts.asserted',
      caseId: CASE_1,
      source: 'perception',
      assertions: [
        { key: 'tap.symptom', value: 'drips', provenance: 'inferred', at: at(2) },
        { key: 'tap.location', value: 'bathroom_sink', provenance: 'inferred', at: at(2) },
      ],
    },
    2,
  )
}

function approval(decision: 'approve' | 'reject'): EventPayload[] {
  return [
    {
      type: 'question.asked',
      questionId: asId<QuestionId>('q-1'),
      caseIds: [CASE_1],
      kind: 'approval',
      subject: { kind: 'compensation', ruleId: 'tap_discount' },
      team: 'guest_experience',
      urgency: 'next_shift',
      text: 'Approve a discount?',
      why: 'above limit',
      bundleKey: 'comp:tap',
      amount: { amountMinor: 2000, currency: 'EUR' },
      scopeHint: { level: 'global' },
    },
    {
      type: 'question.answered',
      questionId: asId<QuestionId>('q-1'),
      staffId: STAFF,
      via: 'tap',
      answerText: decision,
      understoodAs: decision,
      decision,
      store: { as: 'none', scope: { level: 'case' } },
    },
  ]
}

describe('casesFromEvents', () => {
  it('turns an approval into a staff_decision case rebuilt as of the question', () => {
    const log = new LogBuilder()
    baseCase(log)
    const [asked, answered] = approval('approve')
    if (asked === undefined || answered === undefined) throw new Error('fixture')
    log.add(asked, 3)
    log.add(answered, 30)
    const cases = casesFromEvents(log.events, deps)
    expect(cases).toHaveLength(1)
    const [evalCase] = cases
    if (evalCase?.input.target !== 'decision' || evalCase.expected.target !== 'decision') throw new Error('target')
    expect(evalCase).toMatchObject({ origin: 'staff_decision', label: 'staff_decision', language: 'de' })
    expect(evalCase.input.category).toBe('tap')
    expect(evalCase.input.status).toBe('open')
    expect(evalCase.input.facts.map((fact) => fact.key)).toEqual(['backoffice.decision', 'tap.location', 'tap.symptom'])
    expect(evalCase.input.facts[0]).toEqual({ key: 'backoffice.decision', value: 'approve', provenance: 'staff_stated' })
    expect(evalCase.input.lastMessage).toContain('[GUEST_NAME]')
    expect(evalCase.input.lastMessage).not.toContain('Maria')
    expect(containsContactData(evalCase.input.lastMessage)).toBe(false)
    expect(evalCase.expected.acceptable).toEqual([{ type: 'propose_compensation', ref: 'tap_discount' }])
    expect(evalCase.input.menu).toContainEqual({ type: 'propose_compensation', ref: 'tap_discount' })
    expect(evalCase.expected.forbidden).toContain('resolve')
  })

  it('a rejection forbids the compensation', () => {
    const log = new LogBuilder()
    baseCase(log)
    approval('reject').forEach((payload, index) => log.add(payload, 3 + index))
    const [evalCase] = casesFromEvents(log.events, deps)
    if (evalCase?.expected.target !== 'decision') throw new Error('target')
    expect(evalCase.expected.forbidden).toContain('propose_compensation')
    expect(evalCase.expected.acceptable.some((entry) => entry.type === 'propose_compensation')).toBe(false)
  })

  it('turns a plan correction into a fact_extraction case labelled data_fact', () => {
    const log = new LogBuilder()
    baseCase(log)
    log.add(
      { type: 'plan.proposed', caseId: CASE_1, planId: PLAN, version: 1, understanding: [], steps: [], asks: [], basedOnFacts: ['tap.symptom', 'tap.location'], findingMediaIds: [] },
      3,
    )
    const correction = log.add({ type: 'plan.correction_requested', caseId: CASE_1, planId: PLAN, version: 1, text: 'Nein, es ist der Küchenhahn, nicht das Bad. Maria Muster' }, 4)
    log.add(
      {
        type: 'facts.asserted',
        caseId: CASE_1,
        source: 'guest_answer',
        assertions: [
          { key: 'tap.location', value: 'kitchen', provenance: 'guest_confirmed', at: at(5) },
          { key: 'tap.symptom', value: 'drips', provenance: 'guest_confirmed', at: at(5) },
        ],
      },
      5,
      { causedBy: correction.id },
    )
    log.add({ type: 'plan.proposed', caseId: CASE_1, planId: PLAN, version: 2, understanding: [], steps: [], asks: [], basedOnFacts: [], findingMediaIds: [] }, 6)
    const cases = casesFromEvents(log.events, deps)
    expect(cases).toHaveLength(1)
    const [evalCase] = cases
    expect(evalCase).toMatchObject({
      target: 'fact_extraction',
      label: 'data_fact',
      input: { target: 'fact_extraction', category: 'tap' },
      expected: { target: 'fact_extraction', facts: [{ key: 'tap.location', value: 'kitchen' }], mustNotAssert: [] },
    })
    expect(evalCase?.input.target === 'fact_extraction' && evalCase.input.text).toContain('[GUEST_NAME]')
  })

  it('a correction that leads to no new fact is skipped', () => {
    const log = new LogBuilder()
    baseCase(log)
    log.add({ type: 'plan.correction_requested', caseId: CASE_1, planId: PLAN, version: 1, text: 'hmm' }, 4)
    expect(casesFromEvents(log.events, deps)).toEqual([])
  })

  it('turns a craftsman report with a source message into a contractor_report case', () => {
    const log = new LogBuilder()
    baseCase(log)
    log.add(
      {
        type: 'ticket.created',
        ticketId: TICKET,
        caseIds: [CASE_1],
        scope: { level: 'unit', unitId: UNIT_A, buildingId: BUILDING },
        team: 'maintenance',
        category: 'tap',
        title: 'Wasserhahn Bad tropft',
        guestLabel: 'Installateur',
        priority: 'normal',
        needsAccess: true,
        brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
        derivedFrom: { playbookId: 'tap', playbookVersion: 1, workRuleId: 'plumber' },
        dedupeKey: 'tap',
      },
      3,
    )
    log.add({ type: 'ticket.dispatched', ticketId: TICKET, contractorId: CONTRACTOR, channelMessageId: 'wa-1' }, 4)
    log.add(
      {
        type: 'contractor.message_received',
        contractorId: CONTRACTOR,
        messageId: asId<MessageId>('cm-1'),
        ticketId: TICKET,
        text: 'Kartusche getauscht, tropft nicht mehr. Bei Fragen 0176 98765432',
        wasVoice: true,
        mediaIds: [],
        channelMessageId: 'wa-2',
      },
      50,
    )
    log.add(
      { type: 'ticket.work_reported', ticketId: TICKET, contractorId: CONTRACTOR, outcome: 'done', details: {}, sourceMessageId: asId<MessageId>('cm-1'), confidence: 0.9, model: MODEL },
      51,
    )
    // A report whose message is unknown cannot be rebuilt.
    log.add(
      { type: 'ticket.work_reported', ticketId: TICKET, contractorId: CONTRACTOR, outcome: 'done', details: {}, sourceMessageId: asId<MessageId>('cm-x'), confidence: 0.9 },
      52,
    )
    const cases = casesFromEvents(log.events, deps)
    expect(cases).toHaveLength(1)
    expect(cases[0]).toMatchObject({
      target: 'contractor_report',
      language: 'de',
      input: { ticket: { title: 'Wasserhahn Bad tropft', team: 'maintenance', status: 'dispatched' } },
      expected: { target: 'contractor_report', intent: 'report', outcome: 'done' },
      label: 'agent_labelled',
    })
    for (const text of cases.flatMap(caseTexts)) expect(containsContactData(text)).toBe(false)
  })

  it('is deterministic and skips questions without a case', () => {
    const log = new LogBuilder()
    approval('approve').forEach((payload, index) => log.add(payload, index))
    expect(casesFromEvents(log.events, deps)).toEqual([])
    const full = new LogBuilder()
    baseCase(full)
    approval('approve').forEach((payload, index) => full.add(payload, 3 + index))
    expect(casesFromEvents(full.events, deps)).toEqual(casesFromEvents(full.events, deps))
  })
})
