import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EventPayload, QuestionId, RuleProposalId, StaffId, TicketId, Unit } from '@core/contracts'
import { answerDiffersFromProposal, mineGaps, referenceGaps } from './index'
import { containsContactData, scrubContactData } from './util'
import { BUILDING, LogBuilder, RES_1, UNIT_A, article, fakeDeps, unitA } from './test-fixtures'

/** Second-reader tests: inputs the first round did not cover. */

const CASE_1 = asId<CaseId>('case-1')
const STAFF = asId<StaffId>('staff-1')
const TICKET = asId<TicketId>('tkt-1')
const UNIT_SCOPE = { level: 'unit' as const, unitId: UNIT_A, buildingId: BUILDING }

function opened(): EventPayload {
  return { type: 'case.opened', caseId: CASE_1, reservationId: RES_1, unitId: UNIT_A, buildingId: BUILDING, channel: 'web', language: 'de' }
}

function askAttribute(questionId: string, key: string): EventPayload {
  return {
    type: 'question.asked',
    questionId: asId<QuestionId>(questionId),
    caseIds: [CASE_1],
    kind: 'knowledge',
    subject: { kind: 'unit_attribute', attributeKey: key, unitId: UNIT_A },
    team: 'guest_comms',
    urgency: 'now',
    text: `Where is ${key}?`,
    why: 'guest waiting',
    bundleKey: `attr:${key}`,
    knowledgeKey: key,
    scopeHint: UNIT_SCOPE,
  }
}

describe('referenceGaps on the shape of Arbio’s data', () => {
  it('flags the stale wifi note even when the unit remembers its old router in a note', () => {
    // As in the pack (unit unt-467bd4d4d64f): a new FRITZ!Box, a note about the old Vodafone Station, and a
    // colleague's article that still tells guests to restart the Vodafone Station.
    const unit: Unit = {
      ...unitA,
      attributes: {
        'router.location': 'Hallway cupboard, top shelf',
        'wifi.instructions': 'New router since 15.11.2026 (FRITZ!Box 5590 Fiber). Fiber, 500 Mbit.',
        'equipment.router.brand': 'AVM',
        'equipment.router.model': 'FRITZ!Box 5590 Fiber',
        'equipment.router.note': 'Replaced 15.11.2026, old one was a Vodafone Station',
      },
    }
    const deps = fakeDeps({
      [UNIT_A]: [article('kne-1', 'Router: Vodafone Station, hallway cupboard. If the internet is not working: unplug the Vodafone Station. Provider: Vodafone Kabel.')],
    })
    const directory = { ...deps.directory, listUnitsInBuilding: () => [unit], getUnit: () => unit }
    const stale = referenceGaps({ ...deps, directory }).filter((gap) => gap.kind === 'stale_knowledge')
    expect(stale).toHaveLength(1)
    expect(stale[0]).toMatchObject({ key: 'router.model', scope: UNIT_SCOPE })
  })
})

describe('mineGaps: closing rules', () => {
  it('an approved compensation rule does not close reopened, wrong-team or correction gaps of that category', () => {
    const log = new LogBuilder()
    log.add(opened(), 0)
    log.add({ type: 'case.classified', caseId: CASE_1, playbookId: 'tap', category: 'tap', confidence: 0.9, model: { provider: 'm', model: 'm' } }, 1)
    log.add({ type: 'case.reopened', caseId: CASE_1, reason: 'guest_reported_again' }, 2)
    log.add({ type: 'plan.correction_requested', caseId: CASE_1, planId: asId('p'), version: 1, text: 'no' }, 3)
    log.add({
      type: 'rule.proposed',
      ruleProposalId: asId<RuleProposalId>('r-1'),
      basedOn: [],
      text: 'Approve tap discounts myself?',
      effect: { kind: 'auto_approve_compensation', category: 'tap', max: { amountMinor: 2000, currency: 'EUR' } },
    }, 4)
    log.add({ type: 'rule.decided', ruleProposalId: asId<RuleProposalId>('r-1'), staffId: STAFF, approved: true }, 5)
    const gaps = mineGaps(log.events).filter((gap) => gap.key === 'tap')
    expect(gaps.map((gap) => gap.kind).sort()).toEqual(['guest_corrected_understanding', 'reopened_after_done'])
    for (const gap of gaps) expect(gap.status).toBe('open')
  })
})

describe('mineGaps: waiting minutes', () => {
  it('a case added after the answer does not wait until the end of the log', () => {
    const log = new LogBuilder()
    log.add(opened(), 0)
    log.add(askAttribute('q-1', 'router.location'), 0)
    log.add({
      type: 'question.answered',
      questionId: asId<QuestionId>('q-1'),
      staffId: STAFF,
      via: 'text',
      answerText: 'hallway',
      understoodAs: 'hallway',
      store: { as: 'fact', scope: UNIT_SCOPE },
    }, 10)
    log.add({ type: 'question.case_added', questionId: asId<QuestionId>('q-1'), caseId: asId<CaseId>('case-late') }, 20)
    log.add({ type: 'ticket.reopened', ticketId: TICKET, reason: 'x' }, 600)
    const [gap] = mineGaps(log.events).filter((g) => g.kind === 'unknown_unit_attribute')
    expect(gap?.guestWaitMinutes).toBe(10)
  })

  it('a case listed twice for the same question waits once', () => {
    const log = new LogBuilder()
    log.add(opened(), 0)
    log.add(askAttribute('q-1', 'router.location'), 0)
    log.add({ type: 'question.case_added', questionId: asId<QuestionId>('q-1'), caseId: CASE_1 }, 5)
    log.add({ type: 'question.withdrawn', questionId: asId<QuestionId>('q-1'), reason: 'no_longer_needed' }, 30)
    const [gap] = mineGaps(log.events).filter((g) => g.kind === 'unknown_unit_attribute')
    expect(gap?.guestWaitMinutes).toBe(30)
  })
})

describe('answerDiffersFromProposal: negations and mixed words', () => {
  it('reads a negated approval as a rejection', () => {
    expect(answerDiffersFromProposal('nicht genehmigen', { decision: 'reject', understoodAs: 'abgelehnt' })).toBe(false)
    expect(answerDiffersFromProposal('do not approve', { decision: 'reject', understoodAs: 'rejected' })).toBe(false)
    expect(answerDiffersFromProposal('do not approve', { decision: 'approve', understoodAs: 'approved' })).toBe(true)
  })

  it('does not call an approval proposal that also says "no" an override', () => {
    expect(answerDiffersFromProposal('No objection, approve the 20 EUR', { decision: 'approve', understoodAs: 'approved 20 EUR' })).toBe(false)
  })
})

describe('contact-data scrub', () => {
  it('keeps dates and ISO times, which are not phone numbers', () => {
    expect(scrubContactData('from 2026-11-28T14:00:00.000Z on')).toBe('from 2026-11-28T14:00:00.000Z on')
    expect(scrubContactData('seit 27.11.2026 kaputt')).toBe('seit 27.11.2026 kaputt')
    expect(scrubContactData('call +49 151 2345 6789')).toBe('call [PHONE]')
    expect(containsContactData('am 2026-11-29 um 14:00')).toBe(false)
    expect(containsContactData('0176 98765432')).toBe(true)
  })
})
