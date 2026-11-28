import type { ExternalTicket, SimulatedTicketSystem } from '@core/contracts'

/** The company's existing ticket system, simulated in memory. Unknown ids fail like a real system would. */

type StoredTicket = { externalId: string; comments: string[]; closed?: string } & ExternalTicket

function copy(ticket: StoredTicket): StoredTicket {
  return { ...ticket, comments: [...ticket.comments] }
}

/** Only fields of ExternalTicket that are actually set; an explicit undefined does not erase anything. */
function definedPatch(patch: Partial<ExternalTicket>): Partial<ExternalTicket> {
  return Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))
}

export function createSimulatedTicketSystem(): SimulatedTicketSystem {
  const tickets = new Map<string, StoredTicket>()
  let counter = 0

  const find = (externalId: string): StoredTicket => {
    const ticket = tickets.get(externalId)
    if (ticket === undefined) throw new Error(`simulated ticket system: unknown ticket ${externalId}`)
    return ticket
  }

  return {
    name: 'simulated',

    async create(ticket) {
      counter += 1
      const externalId = `SIM-${String(counter).padStart(5, '0')}`
      tickets.set(externalId, { ...ticket, externalId, comments: [] })
      return { externalId }
    },

    async update(externalId, patch) {
      const ticket = find(externalId)
      tickets.set(externalId, { ...ticket, ...definedPatch(patch) })
    },

    async comment(externalId, text) {
      const ticket = find(externalId)
      tickets.set(externalId, { ...ticket, comments: [...ticket.comments, text] })
    },

    async close(externalId, reason) {
      const ticket = find(externalId)
      tickets.set(externalId, { ...ticket, status: 'closed', closed: reason })
    },

    list() {
      return [...tickets.values()].map(copy)
    },
  }
}
