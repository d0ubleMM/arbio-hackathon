import type { IdGenerator, NewEvent, TicketState, TimeWindow, WorldState } from '@core/contracts'
import { liveCleaningJob, mayScheduleCleaning } from '@core/live-cleanliness'

/** Keep the partner's proposed time for staff when it exceeds the guest's current access grant. */
export function reviewCleaningSchedule(
  world: WorldState, ticket: TicketState, now: Date, window: TimeWindow, ids: IdGenerator,
): { allowed: boolean; events: NewEvent[] } {
  if (!liveCleaningJob(ticket)) return { allowed: true, events: [] }
  const open = Object.values(world.questions).filter(q =>
    q.ticketId === ticket.id && q.status === 'open' && q.bundleKey.startsWith('crew-window/'))
  const actor = { kind: 'system', component: 'crew-scheduling' } as const
  if (mayScheduleCleaning(world, ticket, now, window)) {
    const events: NewEvent[] = open.map(q => ({
      actor, payload: { type: 'question.withdrawn', questionId: q.id, reason: 'no_longer_needed' },
    }))
    return { allowed: true, events }
  }
  const bundleKey = 'crew-window/' + JSON.stringify([ticket.id, window.from, window.to])
  if (open.some(q => q.bundleKey === bundleKey)) return { allowed: false, events: [] }
  const question: NewEvent = {
    actor,
    payload: {
      type: 'question.asked', questionId: ids.next('question'), ticketId: ticket.id, caseIds: ticket.caseIds,
      kind: 'exception', subject: { kind: 'free' }, team: 'local_ops', urgency: 'now',
      scopeHint: { level: 'building', buildingId: ticket.scope.buildingId }, bundleKey,
      text: 'Bitte mit Gast und Reinigungsteam einen passenden Besuchstermin abstimmen.',
      why: `Für den Vorschlag ${window.from} bis ${window.to} fehlt die passende Zutrittsfreigabe des Gasts.`,
    },
  }
  return { allowed: false, events: [question] }
}
