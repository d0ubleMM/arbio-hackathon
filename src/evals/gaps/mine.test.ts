import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type {
  CaseId,
  ContractorId,
  DecisionId,
  EventPayload,
  KnowledgeGap,
  KnowledgeId,
  MessageId,
  PlanId,
  QuestionAsked,
  QuestionId,
  RuleProposalId,
  StaffId,
  TicketId,
} from '@core/contracts'
import { answerDiffersFromProposal, mineGaps } from './index'
import { BUILDING, LogBuilder, RES_1, UNIT_A } from './test-fixtures'

const CASE_1 = asId<CaseId>('case-1')
const CASE_2 = asId<CaseId>('case-2')
const STAFF = asId<StaffId>('staff-1')
const CONTRACTOR = asId<ContractorId>('ctr-1')
const TICKET = asId<TicketId>('tkt-1')
const MODEL = { provider: 'mock', model: 'mock-1' }
const UNIT_SCOPE = { level: 'unit' as const, unitId: UNIT_A, buildingId: BUILDING }

function opened(caseId: CaseId, language = 'de'): EventPayload {
  return { type: 'case.opened', caseId, reservationId: RES_1, unitId: UNIT_A, buildingId: BUILDING, channel: 'web', language }
}

function classified(caseId: CaseId, category: string | null, playbookId: string | null): EventPayload {
  return { type: 'case.classified', caseId, playbookId, category, confidence: 0.9, model: MODEL }
}

function askAttribute(questionId: string, key: string, caseIds: CaseId[] = [CASE_1], extra: Partial<QuestionAsked> = {}): EventPayload {
  return {
    type: 'question.asked',
    questionId: asId<QuestionId>(questionId),
    caseIds,
    kind: 'knowledge',
    subject: { kind: 'unit_attribute', attributeKey: key, unitId: UNIT_A },
    team: 'guest_comms',
    urgency: 'now',
    text: `Where is ${key}?`,
    why: 'guest waiting',
    bundleKey: `attr:${key}`,
    knowledgeKey: key,
    scopeHint: UNIT_SCOPE,
    ...extra,
  }
}

function answered(questionId: string, extra: Partial<Extract<EventPayload, { type: 'question.answered' }>> = {}): EventPayload {
  return {
    type: 'question.answered',
    questionId: asId<QuestionId>(questionId),
    staffId: STAFF,
    via: 'text',
    answerText: 'in the hallway',
    understoodAs: 'in the hallway',
    store: { as: 'fact', scope: UNIT_SCOPE },
    ...extra,
  }
}

function stored(id: string, key: string, value: string, trust: 'confirmed' | 'reported' = 'confirmed'): EventPayload {
  return {
    type: 'knowledge.stored',
    knowledgeId: asId<KnowledgeId>(id),
    kind: 'fact',
    key,
    value,
    scope: UNIT_SCOPE,
    author: { kind: 'staff', staffId: STAFF },
    trust,
  }
}

function ticketCreated(category = 'tap'): EventPayload {
  return {
    type: 'ticket.created',
    ticketId: TICKET,
    caseIds: [CASE_1],
    scope: { level: 'unit', unitId: UNIT_A, buildingId: BUILDING },
    team: 'maintenance',
    category,
    title: 'Fix tap',
    guestLabel: 'Plumber',
    priority: 'normal',
    needsAccess: true,
    brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
    derivedFrom: { playbookId: 'tap', playbookVersion: 1, workRuleId: 'plumber' },
    dedupeKey: 'tap:unit-a',
  }
}

function workReported(outcome: 'done' | 'wrong_team', learned?: { attributeKey: string; value: string }[]): EventPayload {
  return {
    type: 'ticket.work_reported',
    ticketId: TICKET,
    contractorId: CONTRACTOR,
    outcome,
    details: learned === undefined ? {} : { learned },
    sourceMessageId: asId<MessageId>('msg-1'),
    confidence: 0.9,
  }
}

function only(gaps: KnowledgeGap[], kind: KnowledgeGap['kind']): KnowledgeGap[] {
  return gaps.filter((gap) => gap.kind === kind)
}

describe('mineGaps: unknown_unit_attribute', () => {
  it('is open with the minutes until the last event when nobody answered', () => {
    const log = new LogBuilder()
    log.add(opened(CASE_1), 0)
    log.add(classified(CASE_1, 'wifi', 'wifi'), 1)
    const asked = log.add(askAttribute('q-1', 'router.location'), 2)
    log.add({ type: 'guest.message_received', caseId: CASE_1, messageId: asId<MessageId>('m-1'), text: 'hello?', via: 'chat', mediaIds: [] }, 32)
    const [gap] = only(mineGaps(log.events), 'unknown_unit_attribute')
    expect(gap).toMatchObject({
      key: 'router.location',
      scope: UNIT_SCOPE,
      category: 'wifi',
      occurrences: 1,
      guestWaitMinutes: 30,
      status: 'open',
      evidence: [asked.id],
      firstSeen: asked.at,
      lastSeen: asked.at,
    })
  })

  it('counts minutes until the answer and closes when knowledge for key and scope follows', () => {
    const log = new LogBuilder()
    log.add(opened(CASE_1), 0)
    log.add(askAttribute('q-1', 'router.location'), 5)
    log.add({ type: 'question.case_added', questionId: asId<QuestionId>('q-1'), caseId: CASE_2 }, 15)
    log.add(answered('q-1'), 25)
    log.add(stored('k-1', 'router.location', 'in the hallway'), 25)
    const [gap] = only(mineGaps(log.events), 'unknown_unit_attribute')
    // 20 minutes for the first guest, 10 for the second who joined later.
    expect(gap?.guestWaitMinutes).toBe(30)
    expect(gap?.occurrences).toBe(2)
    expect(gap?.status).toBe('closed')
  })

  it('stays open when knowledge is stored for another unit or another key', () => {
    const log = new LogBuilder()
    log.add(askAttribute('q-1', 'router.location'), 0)
    log.add({ ...(stored('k-1', 'router.location', 'x') as Extract<EventPayload, { type: 'knowledge.stored' }>), scope: { level: 'unit', unitId: asId('other'), buildingId: BUILDING } }, 1)
    log.add(stored('k-2', 'fusebox.location', 'x'), 2)
    expect(only(mineGaps(log.events), 'unknown_unit_attribute')[0]?.status).toBe('open')
  })

  it('is reopened by a new question after the knowledge was stored', () => {
    const log = new LogBuilder()
    log.add(askAttribute('q-1', 'router.location'), 0)
    log.add(stored('k-1', 'router.location', 'x'), 1)
    log.add(askAttribute('q-2', 'router.location'), 2)
    const [gap] = only(mineGaps(log.events), 'unknown_unit_attribute')
    expect(gap?.occurrences).toBe(2)
    expect(gap?.status).toBe('open')
  })

  it('a building-level entry closes a unit gap in that building', () => {
    const log = new LogBuilder()
    log.add(askAttribute('q-1', 'router.location'), 0)
    log.add({ ...(stored('k-1', 'router.location', 'x') as Extract<EventPayload, { type: 'knowledge.stored' }>), scope: { level: 'building', buildingId: BUILDING } }, 1)
    expect(only(mineGaps(log.events), 'unknown_unit_attribute')[0]?.status).toBe('closed')
  })
})

describe('mineGaps: other kinds', () => {
  it('no_playbook from classification without playbook and from handover, counted once per case', () => {
    const log = new LogBuilder()
    log.add(opened(CASE_1), 0)
    log.add(classified(CASE_1, null, null), 1)
    log.add({ type: 'case.handed_over', caseId: CASE_1, reason: 'no_playbook', summary: [] }, 2)
    log.add(opened(CASE_2), 3)
    log.add({ type: 'case.handed_over', caseId: CASE_2, reason: 'no_playbook', summary: [] }, 4)
    const [gap] = only(mineGaps(log.events), 'no_playbook')
    expect(gap).toMatchObject({ key: 'unclassified', scope: { level: 'case' }, occurrences: 2, status: 'open' })
    expect(gap?.evidence).toHaveLength(3)
  })

  it('low_confidence_decision keyed by the chosen action type, other fallbacks ignored', () => {
    const log = new LogBuilder()
    log.add(opened(CASE_1), 0)
    log.add(classified(CASE_1, 'tap', 'tap'), 1)
    const decision = (fallback: 'low_confidence' | 'invalid_choice' | 'model_error' | 'policy', id: string): EventPayload => ({
      type: 'decision.recorded',
      caseId: CASE_1,
      decisionId: asId<DecisionId>(id),
      allowed: [],
      chosen: { type: 'handover', reason: 'low_confidence' },
      confidence: 0.2,
      rationale: 'unsure',
      model: MODEL,
      policy: { outcome: 'allow', ruleIds: [], reasons: [] },
      executed: true,
      fallback,
    })
    log.add(decision('low_confidence', 'd-1'), 2)
    log.add(decision('invalid_choice', 'd-2'), 3)
    log.add(decision('model_error', 'd-3'), 4)
    log.add(decision('policy', 'd-4'), 5)
    const [gap] = only(mineGaps(log.events), 'low_confidence_decision')
    expect(gap).toMatchObject({ key: 'handover', category: 'tap', occurrences: 3 })
  })

  it('model_output_rejected and injection_attempt from security flags', () => {
    const log = new LogBuilder()
    log.add({ type: 'security.flagged', caseId: CASE_1, kind: 'model_output_rejected', detail: 'unknown_fact_key' }, 0)
    log.add({ type: 'security.flagged', caseId: CASE_1, kind: 'injection_suspected', detail: 'role_override' }, 1)
    log.add({ type: 'security.flagged', kind: 'rate_limited', detail: 'x' }, 2)
    const gaps = mineGaps(log.events)
    expect(only(gaps, 'model_output_rejected')[0]?.key).toBe('unknown_fact_key')
    expect(only(gaps, 'injection_attempt')[0]?.key).toBe('guest_message')
    expect(gaps).toHaveLength(2)
  })

  it('guest_corrected_understanding keyed by category or unknown', () => {
    const log = new LogBuilder()
    log.add(opened(CASE_1), 0)
    log.add(classified(CASE_1, 'tap', 'tap'), 1)
    const correction = (caseId: CaseId): EventPayload => ({ type: 'plan.correction_requested', caseId, planId: asId<PlanId>('p'), version: 1, text: 'no' })
    log.add(correction(CASE_1), 2)
    log.add(correction(CASE_2), 3)
    const keys = only(mineGaps(log.events), 'guest_corrected_understanding').map((gap) => gap.key)
    expect(keys).toEqual(['tap', 'unknown'])
  })

  it('staff_overrode_proposal when the decision or the understood answer differs from the proposal', () => {
    const log = new LogBuilder()
    log.add(opened(CASE_1), 0)
    log.add(askAttribute('q-1', 'router.location', [CASE_1], { proposal: { answer: 'in the hallway', basis: 'similar units' } }), 0)
    log.add(answered('q-1', { understoodAs: 'in the living room behind the TV' }), 10)
    log.add(askAttribute('q-2', 'fusebox.location', [CASE_1], { proposal: { answer: 'next to the door', basis: 'x' }, bundleKey: 'same' }), 11)
    log.add(answered('q-2', { understoodAs: 'Next to the door.' }), 12)
    log.add({
      type: 'question.asked',
      questionId: asId<QuestionId>('q-3'),
      caseIds: [CASE_1],
      kind: 'approval',
      subject: { kind: 'compensation', ruleId: 'tap_discount' },
      team: 'guest_experience',
      urgency: 'next_shift',
      text: 'Approve 20 EUR?',
      why: 'above limit',
      proposal: { answer: 'approve', basis: 'rule' },
      bundleKey: 'comp:tap',
      scopeHint: { level: 'global' },
    }, 13)
    log.add(answered('q-3', { decision: 'reject', understoodAs: 'rejected' }), 20)
    const gaps = only(mineGaps(log.events), 'staff_overrode_proposal')
    expect(gaps.map((gap) => gap.key).sort()).toEqual(['attr:router.location', 'comp:tap'])
    expect(gaps.find((gap) => gap.key === 'comp:tap')?.guestWaitMinutes).toBe(7)
  })

  it('answerDiffersFromProposal compares decisions and normalised text', () => {
    expect(answerDiffersFromProposal('approve', { decision: 'approve', understoodAs: 'ok' })).toBe(false)
    expect(answerDiffersFromProposal('Ja, genehmigen', { decision: 'reject', understoodAs: 'nein' })).toBe(true)
    expect(answerDiffersFromProposal('Hallway', { understoodAs: 'the hallway' })).toBe(false)
    expect(answerDiffersFromProposal('Hallway', { understoodAs: 'kitchen' })).toBe(true)
  })

  it('knowledge_conflict closes only with a confirmed entry afterwards', () => {
    const conflict: EventPayload = {
      type: 'knowledge.conflict_detected',
      key: 'router.location',
      scope: UNIT_SCOPE,
      existingId: asId<KnowledgeId>('k-1'),
      incomingValue: 'kitchen',
    }
    const open = new LogBuilder()
    open.add(conflict, 0)
    open.add(stored('k-2', 'router.location', 'kitchen', 'reported'), 1)
    expect(only(mineGaps(open.events), 'knowledge_conflict')[0]?.status).toBe('open')
    const closed = new LogBuilder()
    closed.add(conflict, 0)
    closed.add(stored('k-2', 'router.location', 'kitchen'), 1)
    expect(only(mineGaps(closed.events), 'knowledge_conflict')[0]?.status).toBe('closed')
  })

  it('stale_knowledge when a craftsman reports a different value for a stored key of the unit', () => {
    const log = new LogBuilder()
    log.add(stored('k-1', 'bathroom.tap.model', 'Hansgrohe Logis'), 0)
    log.add(ticketCreated(), 1)
    log.add(workReported('done', [{ attributeKey: 'bathroom.tap.model', value: 'Grohe Eurosmart' }]), 2)
    log.add(stored('k-2', 'bathroom.tap.model', 'Grohe Eurosmart', 'reported'), 2)
    const [gap] = only(mineGaps(log.events), 'stale_knowledge')
    expect(gap).toMatchObject({ key: 'bathroom.tap.model', scope: UNIT_SCOPE, category: 'tap', status: 'open' })
  })

  it('no stale_knowledge when the report agrees with what is stored', () => {
    const log = new LogBuilder()
    log.add(stored('k-1', 'bathroom.tap.model', 'Grohe Eurosmart'), 0)
    log.add(ticketCreated(), 1)
    log.add(workReported('done', [{ attributeKey: 'bathroom.tap.model', value: 'grohe  eurosmart' }]), 2)
    expect(only(mineGaps(log.events), 'stale_knowledge')).toHaveLength(0)
  })

  it('wrong_team keyed by the ticket category', () => {
    const log = new LogBuilder()
    log.add(ticketCreated('heating'), 0)
    log.add(workReported('wrong_team'), 1)
    expect(only(mineGaps(log.events), 'wrong_team')[0]).toMatchObject({ key: 'heating', category: 'heating' })
  })

  it('reopened_after_done from ticket and case reopenings', () => {
    const log = new LogBuilder()
    log.add(opened(CASE_1), 0)
    log.add(classified(CASE_1, 'tap', 'tap'), 1)
    log.add(ticketCreated('tap'), 2)
    log.add({ type: 'ticket.reopened', ticketId: TICKET, reason: 'drips again' }, 3)
    log.add({ type: 'case.reopened', caseId: CASE_1, reason: 'guest_reported_again' }, 4)
    expect(only(mineGaps(log.events), 'reopened_after_done')[0]).toMatchObject({ key: 'tap', occurrences: 2 })
  })

  it('language_coverage for uncovered languages that were handed over or left unclassified', () => {
    const log = new LogBuilder()
    log.add(opened(CASE_1, 'fr'), 0)
    log.add({ type: 'case.handed_over', caseId: CASE_1, reason: 'low_confidence', summary: [] }, 1)
    log.add(opened(CASE_2, 'pl-PL'), 2)
    log.add(opened(asId<CaseId>('case-3'), 'it'), 3)
    log.add(classified(asId<CaseId>('case-3'), 'wifi', 'wifi'), 4)
    log.add(opened(asId<CaseId>('case-4'), 'de-AT'), 5)
    const gaps = only(mineGaps(log.events), 'language_coverage')
    expect(gaps.map((gap) => [gap.key, gap.occurrences])).toEqual([
      ['fr', 1],
      ['pl', 1],
    ])
  })

  it('an approved auto-answer rule closes the gap for its key and scope', () => {
    const log = new LogBuilder()
    log.add(askAttribute('q-1', 'router.location'), 0)
    log.add({
      type: 'rule.proposed',
      ruleProposalId: asId<RuleProposalId>('r-1'),
      basedOn: [],
      text: 'Answer myself?',
      effect: { kind: 'auto_answer', key: 'router.location', value: 'hallway', scope: UNIT_SCOPE },
    }, 1)
    log.add({ type: 'rule.decided', ruleProposalId: asId<RuleProposalId>('r-1'), staffId: STAFF, approved: true }, 2)
    expect(only(mineGaps(log.events), 'unknown_unit_attribute')[0]?.status).toBe('closed')
  })

  it('is pure and order-independent in its input array, with stable ids', () => {
    const log = new LogBuilder()
    log.add(opened(CASE_1), 0)
    log.add(askAttribute('q-1', 'router.location'), 1)
    log.add({ type: 'security.flagged', caseId: CASE_1, kind: 'injection_suspected', detail: 'x' }, 2)
    const first = mineGaps(log.events)
    const second = mineGaps([...log.events].reverse())
    expect(second).toEqual(first)
    expect(first.map((gap) => gap.id).every((id) => /^gap-[0-9a-f]{16}$/.test(id))).toBe(true)
    expect(mineGaps([])).toEqual([])
  })
})
