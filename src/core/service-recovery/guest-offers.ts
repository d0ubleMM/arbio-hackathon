import type { CaseId, CaseState, NewEvent, WorldState } from '../contracts'
import { guardIssueReply, offersPaidExtra } from './paid-offers'
import { reportedIssue, reportsProblem } from './state'

export function issueResponse(language: string, rejectedText?: string): string {
  if (rejectedText) {
    const sanitized = guardIssueReply(rejectedText, language)
    if (sanitized.blocked && sanitized.preservedUsefulSpeech && !offersPaidExtra(sanitized.text)) return sanitized.text
  }
  return language.startsWith('de')
    ? 'Lass uns bei deinem gemeldeten Problem bleiben. Was ist aktuell noch offen?'
    : 'Let’s focus on the issue you reported. What still needs attention?'
}

type IssueContext = Pick<CaseState, 'category' | 'source' | 'guestContactCount' | 'facts' | 'language' | 'reservationId'>

/** A replacement for a failed booked service is a remedy in the matching incident. */
function replacementOffer(text: string, category: CaseState['category']): boolean {
  const offer = text.trim().toLowerCase().replace(/[.!]$/u, '')
  if (category === 'double_booking') return /^(?:we can offer you (?:a|an alternative|another) hotel room|wir können (?:dir|ihnen) ein (?:anderes )?hotelzimmer anbieten)$/u.test(offer)
  if (category === 'parking') return /^(?:we can offer you (?:another|an alternative|a replacement) parking (?:space|spot)|wir können (?:dir|ihnen) einen (?:anderen parkplatz|ersatzparkplatz) anbieten)$/u.test(offer)
  return false
}

export function commercialIssueOffer(text: string, category: CaseState['category']): boolean {
  return !replacementOffer(text, category) && offersPaidExtra(text)
}

function handlesIssue(c: IssueContext): boolean {
  if (c.source === 'proactive' && !c.guestContactCount) return false
  return !c.category || c.category === 'other' || c.category === 'unsupported' || reportedIssue(c)
}

/** The append boundary is shared by the main engine and the Pilot ledger. A new case and its first
 * response can arrive in one transaction, before the case exists in the durable projection. */
export function guardIssueOffers(world: WorldState, events: NewEvent[]): NewEvent[] {
  const updates = new Map<CaseId, IssueContext>()
  const problems = new Set<CaseId>()
  const context = (id: CaseId) => updates.get(id) ?? world.cases[id]
  for (const { actor, payload } of events) {
    if (payload.type === 'guest.message_received' && actor.kind === 'guest' &&
        context(payload.caseId)?.reservationId === actor.reservationId && reportsProblem(payload.text)) {
      problems.add(payload.caseId)
    }
    if (payload.type === 'case.opened' && !context(payload.caseId)) {
      updates.set(payload.caseId, { category: null, source: payload.source ?? 'guest', guestContactCount: 0,
        facts: {}, language: payload.language, reservationId: payload.reservationId })
    }
    if (payload.type === 'case.classified') {
      const previous = context(payload.caseId)
      if (previous) updates.set(payload.caseId, { ...previous, category: payload.category })
    }
  }
  return events.map(event => {
    const p = event.payload
    if (event.actor.kind !== 'agent' && event.actor.kind !== 'system') return event
    let caseId: CaseId | undefined
    if (p.type === 'outbound.requested') {
      if (p.to.kind !== 'guest' || p.content.kind !== 'text' || !offersPaidExtra(p.content.text)) return event
      caseId = p.relatesTo.caseId
      if (!caseId) {
        const stay = p.to.reservationId
        const open = Object.values(world.cases).filter(c => c.status !== 'resolved').map(c => c.id)
        caseId = [...updates.keys(), ...open].find(id => context(id)?.reservationId === stay && (problems.has(id) || handlesIssue(context(id))))
      }
    } else if (p.type === 'agent.message_sent') {
      if (!offersPaidExtra(p.text)) return event
      caseId = p.caseId
    } else if (p.type === 'plan.proposed') {
      const copy = [...p.understanding, ...p.steps.map(step => step.label),
        ...p.asks.flatMap(ask => [ask.question, ...(ask.options ?? []).map(option => option.label)])]
      if (!offersPaidExtra(copy.join(' '))) return event
      caseId = p.caseId
    } else return event

    if (!caseId) return event
    const current = context(caseId)
    if (!current || (!problems.has(caseId) && !handlesIssue(current))) return event
    const rejectedText = p.type === 'agent.message_sent' ? p.text
      : p.type === 'outbound.requested' && p.content.kind === 'text' ? p.content.text : undefined
    if (rejectedText && replacementOffer(rejectedText, current.category)) return event
    const text = issueResponse(current.language, rejectedText)
    if (p.type === 'agent.message_sent') return { ...event, payload: { ...p, text, kind: 'status' } }
    if (p.type === 'outbound.requested') return { ...event, payload: { ...p, content: { kind: 'text', text } } }
    return { ...event, payload: { type: 'case.handed_over', caseId, reason: 'policy_block', summary: [text] } }
  })
}
