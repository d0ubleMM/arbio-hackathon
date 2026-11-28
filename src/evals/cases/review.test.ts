import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, ContractorId, EvalCase, EventPayload, MessageId, PlanId, QuestionId, StaffId, TicketId } from '@core/contracts'
import { gapId } from '../gaps/util'
import { BUILDING, LogBuilder, RES_1, UNIT_A, at, fakeDeps } from '../gaps/test-fixtures'
import { casesFromEvents, casesFromGap, createPerturbationVariantGenerator } from './index'

/** Second-reader tests: inputs the first round did not cover. */

const deps = fakeDeps()
const CASE_1 = asId<CaseId>('case-1')
const STAFF = asId<StaffId>('staff-1')
const PLAN = asId<PlanId>('plan-1')
const TICKET = asId<TicketId>('tkt-1')
const CONTRACTOR = asId<ContractorId>('ctr-1')
const MODEL = { provider: 'mock', model: 'mock-1' }

function opened(log: LogBuilder): void {
  log.add({ type: 'case.opened', caseId: CASE_1, reservationId: RES_1, unitId: UNIT_A, buildingId: BUILDING, channel: 'channel_manager', language: 'en', source: 'import' }, 0)
  log.add({ type: 'case.classified', caseId: CASE_1, playbookId: 'tap', category: 'tap', confidence: 0.9, model: MODEL }, 1)
}

function ask(questionId: string): EventPayload {
  return {
    type: 'question.asked',
    questionId: asId<QuestionId>(questionId),
    caseIds: [CASE_1],
    kind: 'approval',
    subject: { kind: 'compensation', ruleId: 'tap_discount' },
    team: 'guest_experience',
    urgency: 'next_shift',
    text: 'Approve a discount?',
    why: 'above limit',
    bundleKey: 'comp:tap',
    scopeHint: { level: 'global' },
  }
}

function answer(questionId: string, decision: 'approve' | 'reject'): EventPayload {
  return {
    type: 'question.answered',
    questionId: asId<QuestionId>(questionId),
    staffId: STAFF,
    via: 'tap',
    answerText: decision,
    understoodAs: decision,
    decision,
    store: { as: 'none', scope: { level: 'case' } },
  }
}

function sortedMenu(evalCase: EvalCase | undefined): unknown {
  if (evalCase?.input.target !== 'decision') throw new Error('target')
  return { ...evalCase.input, menu: [...evalCase.input.menu].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) }
}

describe('casesFromEvents: staff decisions', () => {
  it('an approval and a rejection in the same situation do not get the same input', () => {
    const log = new LogBuilder()
    opened(log)
    log.add(ask('q-1'), 2)
    log.add(answer('q-1', 'approve'), 3)
    log.add(ask('q-2'), 4)
    log.add(answer('q-2', 'reject'), 5)
    const [approved, rejected] = casesFromEvents(log.events, deps)
    expect(approved?.expected).not.toEqual(rejected?.expected)
    // Otherwise the label could not be learned from the input, and the training set would contradict itself.
    expect(sortedMenu(approved)).not.toEqual(sortedMenu(rejected))
  })

  it('takes the last guest message from the imported history of a case taken over at start', () => {
    const log = new LogBuilder()
    opened(log)
    log.add({
      type: 'case.history_imported',
      caseId: CASE_1,
      source: 'channel_manager',
      messages: [
        { at: at(-60), from: 'guest', text: 'The tap drips all night. Maria Muster', attachments: [] },
        { at: at(-50), from: 'automation', text: 'Thanks, we are on it.', attachments: [] },
      ],
    }, 1)
    log.add(ask('q-1'), 2)
    log.add(answer('q-1', 'approve'), 3)
    const [evalCase] = casesFromEvents(log.events, deps)
    if (evalCase?.input.target !== 'decision') throw new Error('target')
    expect(evalCase.input.lastMessage).toBe('The tap drips all night. [GUEST_NAME]')
  })
})

describe('casesFromEvents: corrections', () => {
  function correctionLog(extra: (log: LogBuilder, correctionId: string) => void): LogBuilder {
    const log = new LogBuilder()
    opened(log)
    log.add({ type: 'plan.proposed', caseId: CASE_1, planId: PLAN, version: 1, understanding: [], steps: [], asks: [], basedOnFacts: [], findingMediaIds: [] }, 2)
    const correction = log.add({ type: 'plan.correction_requested', caseId: CASE_1, planId: PLAN, version: 1, text: 'No, I am only home from 2 pm, and it is the kitchen tap.' }, 3)
    extra(log, correction.id)
    return log
  }

  it('does not expect facts from lookups or media that the correction text cannot show', () => {
    const log = correctionLog((builder, correctionId) => {
      builder.add({ type: 'facts.asserted', caseId: CASE_1, source: 'perception', assertions: [{ key: 'tap.location', value: 'kitchen', provenance: 'inferred', at: at(4) }] }, 4, { causedBy: asId(correctionId) })
      builder.add({ type: 'facts.asserted', caseId: CASE_1, source: 'lookup', assertions: [{ key: 'unit.has_dishwasher', value: true, provenance: 'system', at: at(4) }] }, 4, { causedBy: asId(correctionId) })
    })
    const [evalCase] = casesFromEvents(log.events, deps)
    if (evalCase?.expected.target !== 'fact_extraction') throw new Error('target')
    expect(evalCase.expected.facts).toEqual([{ key: 'tap.location', value: 'kitchen' }])
  })

  it('keeps ISO times in expected facts intact', () => {
    const log = correctionLog((builder, correctionId) => {
      builder.add({
        type: 'facts.asserted',
        caseId: CASE_1,
        source: 'perception',
        assertions: [{ key: 'access.window_from', value: '2026-11-28T13:00:00.000Z', provenance: 'inferred', at: at(4) }],
      }, 4, { causedBy: asId(correctionId) })
    })
    const [evalCase] = casesFromEvents(log.events, deps)
    if (evalCase?.expected.target !== 'fact_extraction') throw new Error('target')
    expect(evalCase.expected.facts).toEqual([{ key: 'access.window_from', value: '2026-11-28T13:00:00.000Z' }])
  })
})

describe('casesFromEvents: craftsman reports', () => {
  it('removes the guest name a craftsman mentions', () => {
    const log = new LogBuilder()
    opened(log)
    log.add({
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
    }, 2)
    log.add({ type: 'contractor.message_received', contractorId: CONTRACTOR, messageId: asId<MessageId>('cm-1'), ticketId: TICKET, text: 'Frau Maria Muster hat aufgemacht, Kartusche getauscht.', wasVoice: false, mediaIds: [], channelMessageId: 'wa-1' }, 3)
    log.add({ type: 'ticket.work_reported', ticketId: TICKET, contractorId: CONTRACTOR, outcome: 'done', details: {}, sourceMessageId: asId<MessageId>('cm-1'), confidence: 0.9 }, 4)
    const [evalCase] = casesFromEvents(log.events, deps)
    if (evalCase?.input.target !== 'contractor_report') throw new Error('target')
    expect(evalCase.input.text).not.toContain('Maria')
  })
})

describe('variants keep a valid expectation', () => {
  const noPlaybookGap = {
    id: gapId('no_playbook', 'unclassified', { level: 'case' }),
    kind: 'no_playbook' as const,
    key: 'unclassified',
    scope: { level: 'case' as const },
    occurrences: 1,
    firstSeen: at(0),
    lastSeen: at(0),
    evidence: [],
    guestWaitMinutes: 0,
    status: 'open' as const,
  }

  it('adds no covered second problem to a text whose expectation is "no playbook"', async () => {
    const generator = createPerturbationVariantGenerator()
    const seeds = casesFromGap(noPlaybookGap, deps)
    expect(seeds.length).toBeGreaterThan(0)
    for (const seed of seeds) {
      const variants = await generator.variants({ seed, count: 6, languages: [], styles: ['second_problem', 'angry'] })
      expect(variants.some((variant) => variant.tags.includes('two_problems'))).toBe(false)
      // The other styles still run.
      expect(variants.some((variant) => variant.tags.includes('variant:angry'))).toBe(true)
    }
  })

  it('stops at a bounded number of variants for an oversized count', async () => {
    const seed = casesFromGap(noPlaybookGap, deps)[0]
    if (seed === undefined) throw new Error('seed')
    const variants = await createPerturbationVariantGenerator().variants({ seed, count: 5000, languages: [], styles: ['typos'] })
    expect(variants.length).toBeGreaterThan(0)
    expect(variants.length).toBeLessThanOrEqual(200)
  })
})
