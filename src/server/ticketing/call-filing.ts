import { createHash } from 'node:crypto'
import { DESK_PLAYBOOK } from '@core/ticket-desk'
import type { CallTicketFiling, CaseId, DeskRequest, EventEnvelope, FactValue, HttpDeps, StaffId, TicketCreated, TicketId } from '@core/contracts'
import { callLifecycle } from '../voice-handover/coordinator'

const prefix = 'phone.followup.'

/** A return to the assistant ends a call, but its tickets still belong in the panel until the next conversation. */
export function latestCall(ledger: EventEnvelope[]) {
  const start = ledger.findLastIndex(({ payload }) => payload.type === 'case.handed_over' || payload.type === 'case.taken_over')
  const generation = start < 0 ? null : callLifecycle(ledger.slice(0, start + 1)).callId ?? null
  return { start, generation }
}

function receipt(ref: string, value: FactValue | undefined, ended?: boolean): CallTicketFiling | undefined {
  if (Array.isArray(value) && (value[0] === 'filed' || value[0] === 'review'))
    return { ref, status: value[0], ticketIds: value.slice(1), ...(ended && { ended }) }
}

export const deskDigest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/** The #46 desk signed the original form including its call ref, before it persisted an explicit primary marker. */
function signedLegacyApproval(ticket: TicketCreated, signer: StaffId, old: DeskRequest, caseId: CaseId, ref: string) {
  for (const purpose of ticket.skill === 'refunds' ? ['service','refund_review'] : ['service']) {
    const body = {
      requestId:old.id, caseId, title:ticket.title, brief:ticket.brief.problem[0], team:ticket.team,
      priority:ticket.priority, scope:ticket.scope.level, needsAccess:ticket.needsAccess, purpose,
      ...(ticket.dueBy && {dueBy:ticket.dueBy}), source:{kind:'conversation',ref},
    }
    if (deskDigest(signer, body) === old.signature) return true
  }
  return false
}

function withApproval(caseId: CaseId, filing: CallTicketFiling, ledger: EventEnvelope[]): CallTicketFiling {
  if (filing.status !== 'operator') return filing
  const deskTickets = new Map<TicketId,TicketCreated>()
  for (const {actor, payload} of ledger) {
    if (actor.kind !== 'staff') continue
    if (payload.type === 'ticket.created' && payload.derivedFrom.playbookId === DESK_PLAYBOOK && payload.caseIds[0] === caseId)
      deskTickets.set(payload.ticketId,payload)
    if (payload.type !== 'ticket.updated' || !payload.deskRequest) continue
    const primary = payload.deskRequest.primaryCall
    const ticket = deskTickets.get(payload.ticketId)
    const approved = primary ? primary.caseId === caseId && primary.ref === filing.ref :
      ticket && payload.reason === 'Created by the service desk' &&
      signedLegacyApproval(ticket,actor.staffId,payload.deskRequest,caseId,filing.ref)
    if (approved) return {ref:filing.ref, status:'approved', ticketIds:[payload.ticketId], ...(filing.ended && {ended:true})}
  }
  return filing
}

export function caseCallFiling(deps: HttpDeps, caseId: CaseId, ledger = deps.engine.eventsOfCase(caseId)): CallTicketFiling | undefined {
  const { start, generation } = latestCall(ledger)
  const room = deps.phoneTicketFiling?.(caseId, generation, start < 0 ? 0 : Date.parse(ledger[start]!.at))
  // The room ID is distinct from the case's voice lifecycle ID. Its receipt commits with all ticket writes.
  if (room) return receipt(room.ref, deps.engine.world().cases[caseId]?.facts[prefix + room.ref]?.value, room.ended) ?? withApproval(caseId, room, ledger)
  // Archived rooms can outlive the local phone database. Ignore receipts from earlier conversations.
  for (let i = ledger.length - 1; i >= Math.max(start, 0); i--) {
    const event = ledger[i]!
    const p = event.payload
    if (event.actor.kind === 'staff' && p.type === 'ticket.updated' && p.deskRequest?.primaryCall?.caseId === caseId)
      return {ref:p.deskRequest.primaryCall.ref, status:'approved', ticketIds:[p.ticketId]}
    if (p.type !== 'facts.asserted' || event.actor.kind !== 'system' || event.actor.component !== 'case-phone') continue
    for (const { key, value } of p.assertions) {
      const filed = key.startsWith(prefix) && receipt(key.slice(prefix.length), value)
      if (filed) return filed
    }
  }
  return generation ? withApproval(caseId, {ref:generation, status:'operator', ticketIds:[]}, ledger) : undefined
}
