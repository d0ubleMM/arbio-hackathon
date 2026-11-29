import { describe, expect, it } from 'vitest'
import type { CallTicketFiling, EventEnvelope, FactValue, HttpDeps } from '@core/contracts'
import { caseCallFiling } from './call-filing'

const caseId = 'case-1' as never
const staff = { kind: 'staff', staffId: 'stf-1' } as const

function deps(room: CallTicketFiling & { started?: number }, ledger: unknown[] = [], facts: Record<string, { value: FactValue }> = {}) {
  return {
    engine: { eventsOfCase: () => ledger as EventEnvelope[], world: () => ({ cases: { [caseId]: { facts } } }) },
    phoneTicketFiling: () => room,
  } as unknown as HttpDeps
}

describe('proposal readiness of an operator call in the case view', () => {
  it('passes draftReady through while the operator has not approved a ticket', () => {
    expect(caseCallFiling(deps({ ref: 'room-1', status: 'operator', ticketIds: [], draftReady: true }), caseId))
      .toEqual({ ref: 'room-1', status: 'operator', ticketIds: [], draftReady: true })
    expect(caseCallFiling(deps({ ref: 'room-1', status: 'operator', ticketIds: [] }), caseId))
      .toEqual({ ref: 'room-1', status: 'operator', ticketIds: [] })
  })

  it('drops it once the primary ticket was approved, so no second proposal appears', () => {
    const approval = { actor: staff, payload: { type: 'ticket.updated', ticketId: 'desk-1', changes: {}, reason: 'Created by the service desk',
      deskRequest: { id: 'r-1', signature: 's', primaryCall: { caseId, ref: 'room-1' } } } }
    expect(caseCallFiling(deps({ ref: 'room-1', status: 'operator', ticketIds: [], draftReady: true }, [approval]), caseId))
      .toEqual({ ref: 'room-1', status: 'approved', ticketIds: ['desk-1'] })
  })

  it('drops it next to a filing receipt', () => {
    const facts = { 'phone.followup.room-1': { value: ['filed', 't-1'] } }
    expect(caseCallFiling(deps({ ref: 'room-1', status: 'operator', ticketIds: [], draftReady: true }, [], facts), caseId))
      .toEqual({ ref: 'room-1', status: 'filed', ticketIds: ['t-1'] })
  })
})
