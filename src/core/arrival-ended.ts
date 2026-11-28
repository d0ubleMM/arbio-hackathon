import type { EventEnvelope, IdGenerator, NewEvent, TicketId, WorldState } from './contracts'

/** Retire outstanding coordination when the normal dispatch, scheduling or reporting path supersedes it. */
export function endedArrivalEvents(
  before: WorldState,
  after: WorldState,
  e: EventEnvelope,
  ids: IdGenerator,
): NewEvent[] {
  const p = e.payload
  const affected: TicketId[] =
    p.type === 'ticket.merged' ? p.mergedTicketIds : 'ticketId' in p && p.ticketId ? [p.ticketId] : []
  const events: NewEvent[] = []
  const actor = { kind: 'system', component: 'visit-coordination' } as const
  for (const id of affected) {
    const prior = before.tickets[id],
      t = after.tickets[id],
      arrival = prior?.arrival
    if (
      !arrival ||
      !t ||
      (arrival.revision === t.arrival?.revision && t.contractorId === arrival.contractorId && !t.mergedInto)
    )
      continue
    if (p.type === 'ticket.updated') continue // The atomic revision command handles its own reminders.
    for (const g of arrival.guests) {
      if (g.questionId && after.questions[g.questionId]?.status === 'open')
        events.push({
          actor,
          payload: {
            type: 'question.withdrawn',
            questionId: g.questionId,
            reason: 'no_longer_needed',
          },
        })
      const c = after.cases[g.caseId]
      if (
        !c ||
        c.status === 'resolved' ||
        arrival.plan.kind === 'arrived' ||
        p.type === 'ticket.scheduled' ||
        p.type === 'ticket.work_reported'
      )
        continue
      // The service desk already announces cancellation of a booked apartment visit.
      if (
        p.type === 'ticket.closed' &&
        p.reason === 'staff_closed' &&
        prior.window &&
        prior.needsAccess &&
        prior.window.to > e.at &&
        ['scheduled', 'accepted', 'awaiting_follow_up'].includes(prior.status)
      )
        continue
      const de = c.language.startsWith('de'),
        closed = p.type === 'ticket.closed'
      const text = de
        ? closed
          ? 'Der angekündigte Einsatz wurde abgesagt. Du brauchst für diesen Besuch nicht zu warten. Bei Fragen antworte uns hier.'
          : 'Der Einsatz wird neu koordiniert. Die zuletzt genannte Zeit gilt nicht mehr. Unser Gästeservice bleibt hier für dich erreichbar.'
        : closed
          ? 'The announced visit has been cancelled. You do not need to wait for it. Reply here if you have questions.'
          : 'The team is coordinating the visit again. The previous timing no longer applies. You can reach guest services here.'
      events.push({
        actor,
        payload: {
          type: 'agent.message_sent',
          caseId: c.id,
          messageId: ids.next('message'),
          kind: 'status',
          text,
          relatesTo: { ticketId: id },
        },
      })
    }
  }
  return events
}
