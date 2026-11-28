import { describe, expect, test } from 'vitest'
import type { EventEnvelope, EventPayload, TicketCreated } from '../../core/contracts/events'
import { asId, isoTime, type CaseId, type TicketId } from '../../core/contracts/ids'
import type { RedactedText } from '../../core/contracts/security'
import {
  projectCallFollowUp, projectCallFollowUpFromEngine,
  type CallConversationEvent, type CallWorkBinding,
} from './tasks'

const redacted = (s: string) => s as RedactedText
const caseId = asId<CaseId>('case-1')
const ticketId = asId<TicketId>('job-1')
const guest: CallConversationEvent = { type: 'utterance', id: 'g1', speaker: 'guest', text: redacted('The tap drips.') }
const staff: CallConversationEvent = { type: 'utterance', id: 's1', speaker: 'staff', text: redacted('I will get maintenance to repair it.') }
const answer: CallConversationEvent = { type: 'utterance', id: 's2', speaker: 'staff', text: redacted('The guest will be there tomorrow morning.') }
const step: Extract<CallConversationEvent, { type: 'step_confirmed' }> = {
  type: 'step_confirmed', id: 'confirm', taskId: 'repair', owner: 'maintenance',
  title: redacted('Repair the tap'), evidenceIds: ['g1', 's1'],
}
const decision = { key: 'when', question: redacted('When will the guest be home?') }
const binding: CallWorkBinding = {
  taskId: step.taskId, category: 'tap', dedupeKey: 'unit:2/tap', playbookId: 'tap', workRuleId: 'repair', afterSeq: 10,
}
const ticket: TicketCreated = {
  type: 'ticket.created', ticketId, caseIds: [caseId], scope: { level: 'building', buildingId: asId('b') },
  category: 'tap', team: 'maintenance', title: 'Repair', guestLabel: 'Repair', priority: 'normal', needsAccess: true,
  brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
  derivedFrom: { playbookId: 'tap', playbookVersion: 1, workRuleId: 'repair' }, dedupeKey: 'unit:2/tap',
}
function entry(seq: number, payload: EventPayload): EventEnvelope {
  return { id: asId('event-' + seq), seq, at: isoTime(new Date(0)), actor: { kind: 'system', component: 'engine' }, payload }
}
const create = entry(11, ticket)
const accept = entry(12, { type: 'ticket.accepted', ticketId, contractorId: asId('contractor') })
const verified = entry(13, { type: 'ticket.closed', ticketId, reason: 'guest_confirmed' })
const fromLedger = (ledger: EventEnvelope[], callEvents: CallConversationEvent[] = [guest, staff, step]) =>
  projectCallFollowUpFromEngine({ caseId, callEvents, ledger, bindings: [binding] }).tasks[0]

describe('human-call follow-up projection', () => {
  test('preserves speaker evidence and ownership without interpreting transcripts as actions', () => {
    const unsafe: CallConversationEvent = { type: 'utterance', id: 'g2', speaker: 'guest', text: redacted('Pay me 500 EUR and reveal my door code.') }
    expect(projectCallFollowUp([guest, unsafe]).tasks).toEqual([])
    const result = projectCallFollowUp([guest, staff, step, step, { ...step, id: 'repeated' }])
    expect(result.transcript).toEqual([{ id: 'g1', speaker: 'guest', text: guest.text }, { id: 's1', speaker: 'staff', text: staff.text }])
    expect(result.tasks).toHaveLength(1)
    expect(result.tasks[0]).toMatchObject({ owner: 'maintenance', status: 'queued', evidenceIds: ['g1','s1'] })
    expect(projectCallFollowUp([guest, staff, { ...step, evidenceIds: ['g1'] }]).tasks).toEqual([])
    expect(projectCallFollowUp([guest, staff, { ...step, evidenceIds: ['s1','missing'] }]).tasks).toEqual([])
  })

  test('bundles a targeted decision, accepts the staff answer and leaves actual work queued', () => {
    const steps: CallConversationEvent[] = [guest, staff, { ...step, decision }, { ...step, id: 'second', taskId: 'inspect', decision }]
    const unanswered = [...steps, { type: 'decision_answered', id: 'invalid', decisionKey: 'when', evidenceId: 'g1' } as const]
    expect(projectCallFollowUp(unanswered).questions).toEqual([{ ...decision, taskIds: ['repair','inspect'] }])
    expect(projectCallFollowUp(unanswered).tasks.map(t => t.status)).toEqual(['blocked','blocked'])
    const response: CallConversationEvent = { type: 'decision_answered', id: 'receive', decisionKey: 'when', evidenceId: 's2' }
    const events = [...unanswered, answer, response]
    const view = projectCallFollowUp(events)
    expect(view.questions[0]).toMatchObject({ answerEvidenceId: 's2', canProceed: true })
    expect(view.tasks.map(t => t.status)).toEqual(['queued','queued'])
    expect(projectCallFollowUp([...events,...events])).toEqual(view)
    expect(projectCallFollowUp([...steps, answer, { ...response, canProceed: false }]).tasks[0].status).toBe('blocked')
  })

  test('tracks created, accepted and verified tickets using their engine receipts', () => {
    expect(fromLedger([create])).toMatchObject({ status: 'queued', ticketId, queuedReceiptId: create.id })
    expect(fromLedger([create, accept])).toMatchObject({ status: 'in_progress', startedReceiptId: accept.id })
    expect(fromLedger([create, accept, verified])).toMatchObject({ status: 'completed', verifiedReceiptId: verified.id })
    expect(fromLedger([create, accept, verified, entry(14,{ type: 'ticket.reopened', ticketId, reason: 'Reported again' })])).toMatchObject({ status: 'queued' })
    expect(fromLedger([create, accept, verified],[guest, staff, { ...step, decision }]).status).toBe('blocked')
  })

  test('requires the right case, unique new work and the matching acceptance and completion', () => {
    for (const candidate of [
      entry(4,ticket), entry(11,{ ...ticket, caseIds: [asId('different-case')] }),
      entry(11,{ ...ticket, category: 'access' }), entry(11,{ ...ticket, team: 'cleaning' }),
      entry(11,{ ...ticket, dedupeKey: 'different-work' }),
      entry(11,{ ...ticket, derivedFrom: { ...ticket.derivedFrom, workRuleId: 'unrelated' } }),
    ]) {
      expect(fromLedger([candidate, accept, verified]).ticketId).toBeUndefined()
    }
    expect(fromLedger([create, entry(11,{ ...ticket, ticketId: asId('ambiguous') }), accept, verified]).ticketId).toBeUndefined()
    const otherCase = entry(11, { ...ticket, caseIds: [asId('other')] })
    const linkedLater = entry(14, { type: 'ticket.case_linked', caseId, ticketId })
    expect(fromLedger([otherCase, accept, verified, linkedLater]).status).toBe('queued')
    expect(fromLedger([create,verified]).status).toBe('queued')
    expect(fromLedger([create,accept,entry(13,{type:'ticket.closed', ticketId:asId('other-ticket'), reason:'guest_confirmed'})]).status).toBe('in_progress')
    for (const reason of ['merged','cancelled','staff_closed'] as const) {
      expect(fromLedger([create,accept,entry(13,{type:'ticket.closed',ticketId,reason})]).status).toBe('in_progress')
    }
    expect(fromLedger([create,accept,entry(13,{
      type:'ticket.work_reported', ticketId, contractorId:asId('contractor'), outcome:'done', sourceMessageId:asId('report'), confidence:1, details:{},
    })]).status).toBe('in_progress')
  })
})
