import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { EventEnvelope, NewEvent } from '../../core/contracts/events'
import type { CaseId, IsoTime, StaffId } from '../../core/contracts/ids'
import type { RedactedText } from '../../core/contracts/security'
import { interpretStaffSteps } from './interpret'

export const reviewKey = 'call.follow_up.review'
const decisionKey = 'call.follow_up.decision'
const stepSchema = z.strictObject({
  utterance: z.string(), evidence: z.string(),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('task'), task: z.enum(['cleaning', 'maintenance', 'local_team', 'guest_update']) }),
    z.strictObject({ kind: z.literal('clarify'), reason: z.enum(['team', 'scope', 'policy']) }),
  ]),
})
export type ProposedStep = z.infer<typeof stepSchema>
type Review = { callId: string; revision: string; steps: ProposedStep[]; staffId: StaffId; status: 'review' | 'approved' | 'declined' }

const simpleUpdate = /^(?:(?:please|bitte|then|dann|ich|wir|i will|we will|i'll|we'll)\s+)*(?:inform(?:iere|ieren)?|update|notify|message|benachrichtig(?:e|en)?)\s+(?:the guest|den gast|die gäste)(?:\s+(?:now|jetzt))?[.!?]*$/iu

export function proposalStep(utterance: string, excerpt: RedactedText, interpretation: ProposedStep['action']): ProposedStep {
  // A specific promised message or deadline cannot be replaced with a generic status update.
  const action = interpretation.kind === 'task' && interpretation.task === 'guest_update' && !simpleUpdate.test(excerpt.trim())
    ? { kind: 'clarify' as const, reason: 'scope' as const } : interpretation
  return { utterance, evidence: excerpt, action }
}

export function draftCall(ledger: EventEnvelope[], callId: string, staffId: StaffId, redact: (s: string) => RedactedText, staffAccount = staffId): Review {
  const steps = new Map<string, ProposedStep>()
  const start = ledger.findIndex(e => e.id === callId)
  if (start < 0) throw new Error('Missing handover event')
  const speakers = new Set<StaffId>()
  for (const { actor, payload: p } of ledger.slice(start)) {
    if (p.type === 'case.taken_over') {
      speakers.clear()
      if (actor.kind === 'staff') {
        // The desk records the staff account on typed replies; the call records the owning session on turns.
        speakers.add(actor.staffId)
        speakers.add(p.staffId)
        if (p.staffId === staffId) speakers.add(staffAccount)
      }
    }
    if (p.type !== 'staff.message_sent' || actor.kind !== 'staff' || p.staffId !== actor.staffId || !speakers.has(p.staffId)) continue
    const text = redact(p.text)
    // A correction may retract an earlier promise. Keep the disputed instruction for the operator.
    if (steps.size && /\b(?:cancel|forget that|instead|never mind|do not send|don't send|stop that|doch nicht|stattdessen|stornier\w*|vergiss das)\b/i.test(text)) {
      steps.clear()
      steps.set('correction', { utterance: p.messageId, evidence: text, action: { kind: 'clarify', reason: 'scope' } })
      continue
    }
    for (const { excerpt, interpretation } of interpretStaffSteps(text, redact)) {
      const step = proposalStep(p.messageId, excerpt, interpretation)
      const key = excerpt.toLowerCase().trim().replace(/[.!?]+$/, '')
      if (!steps.has(key)) steps.set(key, step)
    }
  }
  const proposed = [...steps.values()]
  const revision = createHash('sha256').update(JSON.stringify([callId, staffId, proposed])).digest('hex')
  return { callId, staffId, revision, steps: proposed, status: 'review' }
}

// The ledger freezes exactly what the reviewer saw, even when interpretation rules change on restart.
export function reviewRecord(id: CaseId, review: Review, choice: Review['status'], at: IsoTime): NewEvent {
  const value = [review.callId, review.revision, choice === 'review' ? JSON.stringify(review.steps) : choice]
  return { actor: { kind: 'staff', staffId: review.staffId }, payload: { type: 'facts.asserted', caseId: id, source: 'staff_answer',
    assertions: [{ key: choice === 'review' ? reviewKey : decisionKey, value, provenance: 'staff_stated', at }] } }
}

export function latestReview(ledger: EventEnvelope[]): Review | undefined {
  let review: Review | undefined
  for (const { actor, payload: p } of ledger) {
    if (p.type !== 'facts.asserted' || actor.kind !== 'staff' || p.source !== 'staff_answer') continue
    for (const a of p.assertions) {
      if (!Array.isArray(a.value) || a.value.length !== 3 || a.provenance !== 'staff_stated') continue
      const [callId, revision, value] = a.value
      if (a.key === reviewKey) {
        try {
          const steps = z.array(stepSchema).parse(JSON.parse(value))
          review = { callId, revision, steps, status: 'review', staffId: actor.staffId }
        } catch { /* Ignore an unrelated or malformed assertion. */ }
      } else if (a.key === decisionKey && review?.callId === callId && review.revision === revision &&
          review.staffId === actor.staffId && (value === 'approved' || value === 'declined')) review.status = value
    }
  }
  return review
}
