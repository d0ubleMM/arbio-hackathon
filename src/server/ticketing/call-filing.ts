import type { CallTicketFiling, CaseId, EventEnvelope, FactValue, HttpDeps } from '@core/contracts'
import { callLifecycle } from '../voice-handover/coordinator'

const prefix = 'phone.followup.'

/** A return to the assistant ends a call, but its tickets still belong in the panel until the next conversation. */
export function latestCall(ledger: EventEnvelope[]) {
  const start = ledger.findLastIndex(({ payload }) => payload.type === 'case.handed_over' || payload.type === 'case.taken_over')
  const generation = start < 0 ? null : callLifecycle(ledger.slice(0, start + 1)).callId ?? null
  return { start, generation }
}

function receipt(ref: string, value: FactValue | undefined): CallTicketFiling | undefined {
  if (Array.isArray(value) && (value[0] === 'filed' || value[0] === 'review'))
    return { ref, status: value[0], ticketIds: value.slice(1) }
}

export function caseCallFiling(deps: HttpDeps, caseId: CaseId, ledger = deps.engine.eventsOfCase(caseId)): CallTicketFiling | undefined {
  const { start, generation } = latestCall(ledger)
  const room = deps.phoneTicketFiling?.(caseId, generation, start < 0 ? 0 : Date.parse(ledger[start]!.at))
  // The room ID is distinct from the case's voice lifecycle ID. Its receipt commits with all ticket writes.
  if (room) return receipt(room.ref, deps.engine.world().cases[caseId]?.facts[prefix + room.ref]?.value) ?? room
  // Archived rooms can outlive the local phone database. Ignore receipts from earlier conversations.
  for (let i = ledger.length - 1; i >= Math.max(start, 0); i--) {
    const event = ledger[i]!
    const p = event.payload
    if (p.type !== 'facts.asserted' || event.actor.kind !== 'system' || event.actor.component !== 'case-phone') continue
    for (const { key, value } of p.assertions) {
      const filed = key.startsWith(prefix) && receipt(key.slice(prefix.length), value)
      if (filed) return filed
    }
  }
  return generation ? { ref: generation, status: 'operator', ticketIds: [] } : undefined
}
