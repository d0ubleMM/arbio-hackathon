import type { TicketPriority, TicketRow, TicketState, WorldState } from './contracts'

const priority: Record<TicketPriority, number> = { emergency: 0, high: 1, normal: 2, low: 3 }

export function guestAttention(world: WorldState, t: TicketState, now: Date): TicketRow['attention'] {
  if (t.status === 'closed' || t.mergedInto) return
  const cases = t.caseIds.map((id) => world.cases[id]).filter((c) => c && c.status !== 'resolved')
  const active =
    t.arrival?.plan.kind !== 'arrived' && t.arrival?.contractorId === t.contractorId
      ? (t.arrival?.guests.filter((g) => cases.some((c) => c.id === g.caseId)) ?? [])
      : []
  const missed = active.filter((g) => g.overdue || Date.parse(g.followUpAt) <= +now)
  const conflicts = active.filter((g) => g.answer === 'change')
  const first = (list: typeof active) => list.map((g) => g.followUpAt).sort()[0]!
  if (missed.length) return { reason: 'missed_update', rank: 3, by: first(missed) }
  if (conflicts.length) return { reason: 'timing_conflict', rank: 2, by: first(conflicts) }
  if (cases.some((c) => c.tone === 'distressed' || c.tone === 'frustrated')) return { reason: 'guest_concern', rank: 1 }
}
export function compareTicketUrgency(a: TicketRow, b: TicketRow): number {
  const due = (r: TicketRow) =>
    [r.dueBy, r.attention?.by].filter((x): x is NonNullable<typeof x> => !!x).sort()[0] ?? '9999'
  return (
    priority[a.priority] - priority[b.priority] ||
    (b.attention?.rank ?? 0) - (a.attention?.rank ?? 0) ||
    due(a).localeCompare(due(b))
  )
}
