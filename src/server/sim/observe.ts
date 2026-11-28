import type {
  CaseState,
  Money,
  Party,
  QuestionState,
  SimObservation,
  TicketState,
  WorldState,
} from '@core/contracts'
import { contractorRole, nameKey, observedRole, type SimContext } from './lookup'
import { scrubText } from './parse'

/**
 * What the system has done so far, for the replayer's conditions and screen. Built from the world, the
 * directory and the outbox. No secrets, no codes, no phone numbers or e-mail addresses: every free text
 * goes through scrubText, and outside parties appear by name and role only.
 */
export function buildObservation(ctx: SimContext): SimObservation {
  const world = ctx.deps.engine.world()
  const tickets = Object.values(world.tickets).sort(byCreated).map((ticket) => observeTicket(ctx, ticket))
  return {
    now: ctx.deps.clock.now().toISOString(),
    contacted: contacted(ctx, world),
    cases: Object.values(world.cases).sort(byOpened).map((c) => observeCase(ctx, world, c)),
    tickets,
    questions: Object.values(world.questions).sort(byAsked).map((question) => observeQuestion(world, question)),
    guestMessages: guestMessages(ctx, world),
  }
}

const byOpened = (left: CaseState, right: CaseState): number => compare(left.openedAt, right.openedAt) || compare(left.id, right.id)
const byCreated = (left: TicketState, right: TicketState): number => compare(left.createdAt, right.createdAt) || compare(left.id, right.id)
const byAsked = (left: QuestionState, right: QuestionState): number => compare(left.askedAt, right.askedAt) || compare(left.id, right.id)

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

// ---------------------------------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------------------------------

function observeCase(ctx: SimContext, world: WorldState, c: CaseState): SimObservation['cases'][number] {
  const situationId = ctx.situations.ofReservation(c.reservationId)
  const observed: SimObservation['cases'][number] = {
    caseId: c.id,
    reservationResourceId: c.reservationId,
    unitResourceId: c.unitId,
    category: c.category,
    status: c.status,
    handledBy: c.owner.kind === 'staff' || c.status === 'handed_over' ? 'team' : 'assistant',
    headline: headline(ctx, world, c),
  }
  if (situationId !== undefined) observed.situationId = situationId
  return observed
}

function headline(ctx: SimContext, world: WorldState, c: CaseState): string {
  const unit = ctx.deps.directory.getUnit(c.unitId)?.label ?? c.unitId
  const issue = c.issueKeys.map((key) => world.issues[key]).find((entry) => entry !== undefined)
  if (issue !== undefined) return scrubText(`${issue.summary} (${unit})`)
  const topic = c.category === null ? 'New conversation' : capitalise(c.category.replace(/_/g, ' '))
  return `${topic}, ${unit}`
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

// ---------------------------------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------------------------------

type TicketKind = NonNullable<SimObservation['tickets'][number]['kind']>

const TECHNICAL: ReadonlySet<string> = new Set([
  'heating',
  'hot_water',
  'tap',
  'water_leak',
  'electricity',
  'appliance',
  'wifi',
  'mould',
  'smoke_detector',
  'gas_or_fire',
])

/** What kind of work a ticket is, from its skill, category and team. */
export function ticketKind(ticket: Pick<TicketState, 'team' | 'category' | 'skill' | 'derivedFrom'>): TicketKind {
  const skill = ticket.skill ?? ''
  const rule = ticket.derivedFrom.workRuleId
  if (skill === 'relocation' || /relocat|move_guest|rebook/.test(rule) || ticket.category === 'double_booking') return 'relocation'
  if (ticket.category === 'pests' && ticket.team === 'maintenance') return 'pest_control'
  if (skill === 'pest_control') return 'pest_control'
  if (ticket.team === 'cleaning') return 'cleaning'
  if (ticket.team === 'guest_experience' || ticket.team === 'finance' || ['compensation', 'refunds', 'payments'].includes(skill)) return 'compensation'
  if (ticket.category === 'access' || ['smart_lock', 'locksmith', 'key_handover', 'key_check'].includes(skill)) return 'access'
  if (skill === 'supplies' || ticket.category === 'item_request' || ticket.category === 'missing_item') return 'item_delivery'
  if (ticket.team === 'maintenance' || TECHNICAL.has(ticket.category)) return 'repair'
  if (ticket.team === 'guest_comms' || ticket.team === 'central_ops' || ticket.team === 'local_ops') return 'information'
  return 'other'
}

function observeTicket(ctx: SimContext, ticket: TicketState): SimObservation['tickets'][number] {
  const observed: SimObservation['tickets'][number] = {
    ticketId: ticket.id,
    title: scrubText(ticket.title),
    kind: ticketKind(ticket),
    team: ticket.team,
    scopeLevel: ticket.scope.level,
    priority: ticket.priority,
    status: ticket.status,
    caseIds: [...ticket.caseIds],
  }
  const assignee = ticket.contractorId === undefined ? undefined : ctx.deps.directory.getContractor(ticket.contractorId)?.name
  if (assignee !== undefined) observed.assignee = assignee
  if (ticket.dueBy !== undefined) observed.dueBy = ticket.dueBy
  const last = ticket.changes.at(-1)
  observed.lastChange = last === undefined ? { at: ticket.createdAt, reason: 'Created' } : { at: last.at, reason: scrubText(last.reason) }
  return observed
}

// ---------------------------------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------------------------------

function observeQuestion(world: WorldState, question: QuestionState): SimObservation['questions'][number] {
  const waitingGuests = question.caseIds.filter((caseId) => {
    const c = world.cases[caseId]
    return c !== undefined && c.status !== 'resolved'
  }).length
  return { questionId: question.id, text: scrubText(question.text), waitingGuests, status: question.status }
}

// ---------------------------------------------------------------------------------------------------
// Contacts with outside parties
// ---------------------------------------------------------------------------------------------------

type Contact = SimObservation['contacted'][number]

function contacted(ctx: SimContext, world: WorldState): Contact[] {
  const fromOutbox = outboxContacts(ctx, world)
  const seen = new Set(fromOutbox.map((contact) => `${contact.partyId ?? contact.party}|${contact.ticketId ?? ''}`))
  const dispatches = dispatchContacts(ctx, world).filter((contact) => !seen.has(`${contact.partyId ?? contact.party}|${contact.ticketId ?? ''}`))
  return [...fromOutbox, ...dispatches, ...questionContacts(ctx, world)].sort((left, right) => compare(left.at, right.at))
}

function partyOfContractor(ctx: SimContext, contractorId: string): Party | undefined {
  return ctx.deps.directory.listParties().find((party) => party.contractorId === contractorId)
}

/** The contractor's ticket a message most likely belongs to: the latest one dispatched before it. */
function ticketOfContractor(world: WorldState, contractorId: string, at: string): TicketState | undefined {
  const own = Object.values(world.tickets).filter((ticket) => ticket.contractorId === contractorId)
  const before = own.filter((ticket) => (ticket.dispatchedAt ?? ticket.createdAt) <= at)
  const pool = before.length > 0 ? before : own
  return pool.sort((left, right) => compare(right.dispatchedAt ?? right.createdAt, left.dispatchedAt ?? left.createdAt))[0]
}

/** Sends through the contractor channel. Addresses that are no contractor's (guests, unknown) are left out. */
function outboxContacts(ctx: SimContext, world: WorldState): Contact[] {
  const contacts: Contact[] = []
  for (const sent of ctx.deps.outbox()) {
    const contractor = ctx.deps.directory.findContractorByAddress(sent.to)
    if (contractor === undefined) continue
    const party = partyOfContractor(ctx, contractor.id)
    const contact: Contact = {
      at: sent.at,
      party: party?.name ?? contractor.name,
      partyRole: party === undefined ? contractorRole(contractor) : observedRole(party.role),
      channel: ctx.deps.contractorChannel.channel,
      text: scrubText(sent.text),
    }
    if (party !== undefined) contact.partyId = party.id
    attachTicket(contact, ticketOfContractor(world, contractor.id, sent.at))
    contacts.push(contact)
  }
  return contacts
}

/** Tickets dispatched to a contractor whose job message is not in the outbox (another channel, or a reset outbox). */
function dispatchContacts(ctx: SimContext, world: WorldState): Contact[] {
  const contacts: Contact[] = []
  for (const ticket of Object.values(world.tickets)) {
    if (ticket.contractorId === undefined || ticket.dispatchedAt === undefined) continue
    const contractor = ctx.deps.directory.getContractor(ticket.contractorId)
    if (contractor === undefined) continue
    const party = partyOfContractor(ctx, contractor.id)
    const contact: Contact = {
      at: ticket.dispatchedAt,
      party: party?.name ?? contractor.name,
      partyRole: party === undefined ? contractorRole(contractor) : observedRole(party.role),
      channel: contractor.contact.channel,
      text: scrubText(`Job: ${ticket.title}`),
    }
    if (party !== undefined) contact.partyId = party.id
    attachTicket(contact, ticket)
    contacts.push(contact)
  }
  return contacts
}

function attachTicket(contact: Contact, ticket: TicketState | undefined): void {
  if (ticket === undefined) return
  contact.ticketId = ticket.id
  const caseId = ticket.caseIds[0]
  if (caseId !== undefined) contact.caseId = caseId
}

const CALL = /\b(call|ring|phone|anruf\w*|anrufen|telefon\w*)\b/i
const WRITE = /\b(write|e-?mail|mail|schreib\w*|inform\w*|inform)\b/i
const OWNER = /\b(owner|eigent(ü|ue)mer\w*|vermieter\w*)\b/i
const BUILDING_MANAGEMENT = /(building management|hausverwaltung)/i

/**
 * Outside parties the system asked the back office to reach: exception questions about a call, and
 * ownership questions (owners talk only to Property Management, so the system never writes to them itself).
 */
export function questionContacts(ctx: SimContext, world: WorldState): Contact[] {
  const contacts: Contact[] = []
  for (const question of Object.values(world.questions)) {
    if (question.status === 'withdrawn') continue
    const asksToCall = question.kind === 'exception' && CALL.test(question.text)
    if (!asksToCall && question.kind !== 'ownership') continue
    const caseState = question.caseIds.map((caseId) => world.cases[caseId]).find((c) => c !== undefined)
    for (const party of partiesNamedIn(ctx, world, question, caseState)) {
      const contact: Contact = {
        at: question.askedAt,
        party: party.name,
        partyRole: observedRole(party.role),
        partyId: party.id,
        channel: CALL.test(question.text) ? 'phone' : WRITE.test(question.text) || question.kind === 'ownership' ? 'email' : 'phone',
        text: scrubText(question.text),
      }
      if (caseState !== undefined) contact.caseId = caseState.id
      if (question.ticketId !== undefined) contact.ticketId = question.ticketId
      contacts.push(contact)
    }
  }
  return contacts
}

/** Parties named in the question, its ticket's contractor, else the owner or building management of the unit. */
function partiesNamedIn(ctx: SimContext, world: WorldState, question: QuestionState, caseState: CaseState | undefined): Party[] {
  const { directory } = ctx.deps
  const text = ` ${nameKey(question.text)} `
  const named = directory.listParties().filter((party) => party.role !== 'team' && party.role !== 'system' && text.includes(` ${nameKey(party.name)} `))
  if (named.length > 0) return named
  const contractorId = question.ticketId === undefined ? undefined : world.tickets[question.ticketId]?.contractorId
  const ofTicket = contractorId === undefined ? undefined : partyOfContractor(ctx, contractorId)
  if (ofTicket !== undefined) return [ofTicket]
  if (caseState === undefined) return []
  const responsible = directory.partiesForUnit(caseState.unitId)
  if (question.kind === 'ownership' || OWNER.test(question.text)) return responsible.filter((party) => party.role === 'owner')
  if (BUILDING_MANAGEMENT.test(question.text)) return responsible.filter((party) => party.role === 'building_management')
  return []
}

// ---------------------------------------------------------------------------------------------------
// Messages to and from guests
// ---------------------------------------------------------------------------------------------------

type GuestMessage = SimObservation['guestMessages'][number]

const FROM: Readonly<Record<'guest' | 'agent' | 'staff', GuestMessage['from']>> = { guest: 'guest', agent: 'assistant', staff: 'team' }

function guestMessages(ctx: SimContext, world: WorldState): GuestMessage[] {
  const messages: GuestMessage[] = []
  for (const c of Object.values(world.cases)) {
    const offers = offersOfCase(ctx, c)
    for (const entry of c.transcript) {
      if (entry.from === 'automation') continue
      const message: GuestMessage = {
        messageId: entry.id,
        at: entry.at,
        reservationResourceId: c.reservationId,
        from: FROM[entry.from],
        text: scrubText(entry.text),
      }
      const offer = offers.get(entry.id)
      if (offer !== undefined) message.offer = offer
      messages.push(message)
    }
  }
  return messages.sort((left, right) => compare(left.at, right.at) || compare(left.messageId, right.messageId))
}

type Offer = NonNullable<GuestMessage['offer']>

/**
 * Which agent message carried which compensation offer: each compensation.offered goes to the nearest
 * agent message of kind offer in the case's log, else to the nearest agent message.
 */
function offersOfCase(ctx: SimContext, c: CaseState): Map<string, Offer> {
  const events = ctx.deps.engine.eventsOfCase(c.id)
  const offered = events.flatMap((event) => (event.payload.type === 'compensation.offered' ? [{ seq: event.seq, amount: event.payload.amount }] : []))
  const result = new Map<string, Offer>()
  if (offered.length === 0) return result
  const sent = events.flatMap((event) => (event.payload.type === 'agent.message_sent' ? [{ seq: event.seq, messageId: event.payload.messageId, kind: event.payload.kind }] : []))
  const price = ctx.deps.directory.getReservation(c.reservationId)?.totalPrice.amountMinor ?? 0
  for (const offer of offered) {
    const preferred = sent.filter((message) => message.kind === 'offer')
    const pool = preferred.length > 0 ? preferred : sent
    const nearest = [...pool].sort((left, right) => Math.abs(left.seq - offer.seq) - Math.abs(right.seq - offer.seq))[0]
    if (nearest === undefined) continue
    result.set(nearest.messageId, offerOf(offer.amount, price))
  }
  return result
}

function offerOf(amount: Money, priceMinor: number): Offer {
  const offer: Offer = { amountEur: amount.amountMinor / 100 }
  if (priceMinor > 0) offer.percent = Math.round((amount.amountMinor / priceMinor) * 100)
  return offer
}
