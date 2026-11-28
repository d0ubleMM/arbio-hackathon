import { asId } from '@core/contracts'
import type {
  AgentMessageKind,
  BuildingId,
  CaseId,
  CaseState,
  Contractor,
  EventEnvelope,
  EventType,
  LanguageTag,
  Party,
  PartyRole,
  Reservation,
  ReservationId,
  SimDeps,
  SimWorldEvent,
  Unit,
  UnitId,
} from '@core/contracts'
import type { SituationIndex } from './situations'

/** What every handler of a replayed event needs. */
export interface SimContext {
  deps: SimDeps
  situations: SituationIndex
}

/** Lower case, without accents, ß as ss, punctuation as spaces (as the directory compares names). */
export function nameKey(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/ß/g, 'ss')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** "S01#2" -> "s01-2": a stable suffix for ids derived from a replayed event. */
export function eventSlug(eventId: string): string {
  return eventId.toLowerCase().replace(/[^a-z0-9]+/g, '-')
}

export function isoOf(at: string): string {
  return new Date(Date.parse(at)).toISOString()
}

/** The reservation an event is about: its refs, else the first reservation of its situation. */
export function reservationOf(ctx: SimContext, event: SimWorldEvent): Reservation | undefined {
  const fromRefs = event.refs.reservationResourceId
  if (fromRefs !== undefined) return ctx.deps.directory.getReservation(asId<ReservationId>(fromRefs))
  const first = ctx.situations.get(event.situationId)?.reservationIds[0]
  return first === undefined ? undefined : ctx.deps.directory.getReservation(first)
}

/** The unit an event is about: its refs, the reservation's unit, else the first unit of its situation. */
export function unitOf(ctx: SimContext, event: SimWorldEvent): Unit | undefined {
  const { directory } = ctx.deps
  if (event.refs.unitResourceId !== undefined) return directory.getUnit(asId<UnitId>(event.refs.unitResourceId))
  const reservation = reservationOf(ctx, event)
  if (reservation !== undefined) return directory.getUnit(reservation.unitId)
  const first = ctx.situations.get(event.situationId)?.unitIds[0]
  return first === undefined ? undefined : directory.getUnit(first)
}

export function guestLanguage(ctx: SimContext, reservation: Reservation): LanguageTag {
  return ctx.deps.directory.getGuest(reservation.guestId)?.language ?? 'en'
}

/** The rows of the status table (contracts/state.ts) after which a case waits for the guest. */
const ASKS: ReadonlySet<EventType> = new Set<EventType>(['plan.proposed', 'compensation.offered', 'human.offered', 'live.session_offered', 'verification.requested'])
/** Agent messages that ask something of the guest. status, holding, info, closing and safety ask nothing. */
const ASKING_KINDS: ReadonlySet<AgentMessageKind> = new Set<AgentMessageKind>(['question', 'instruction', 'check', 'offer'])
/** What a guest does in a case: writing, sending media, and every tap that answers the assistant. */
const GUEST_ACTS: ReadonlySet<EventType> = new Set<EventType>([
  'guest.message_received',
  'guest.media_received',
  'finding.confirmed',
  'plan.confirmed',
  'plan.correction_requested',
  'self_help.result',
  'resolution.reported',
  'human.offer_answered',
  'human.requested',
  'compensation.answered',
  'verification.completed',
  'live.session_started',
  'live.session_completed',
])

/** Where a case stands in the conversation, as positions in the event log (seq; 0: never). */
interface Standing {
  /** The last event in which the assistant asked the guest something. */
  asked: number
  /** The last event in which the assistant or the team said anything to the guest. */
  said: number
  /** The last event in which the guest wrote or answered in this case. */
  heard: number
  /** The first event of the case: its opening. */
  opened: number
}

function standingOf(events: readonly EventEnvelope[]): Standing {
  const standing: Standing = { asked: 0, said: 0, heard: 0, opened: events[0]?.seq ?? 0 }
  for (const { seq, payload } of events) {
    if (payload.type === 'agent.message_sent') {
      standing.said = Math.max(standing.said, seq)
      if (ASKING_KINDS.has(payload.kind)) standing.asked = Math.max(standing.asked, seq)
    } else if (ASKS.has(payload.type)) {
      standing.said = Math.max(standing.said, seq)
      standing.asked = Math.max(standing.asked, seq)
    } else if (payload.type === 'staff.message_sent') {
      standing.said = Math.max(standing.said, seq)
    } else if (GUEST_ACTS.has(payload.type)) {
      standing.heard = Math.max(standing.heard, seq)
    } else if (payload.type === 'case.history_imported') {
      // The conversation from before the takeover: it counts with the position of its import.
      if (payload.messages.some((message) => message.from === 'guest')) standing.heard = Math.max(standing.heard, seq)
      if (payload.messages.some((message) => message.from === 'staff')) standing.said = Math.max(standing.said, seq)
    }
  }
  return standing
}

/**
 * The case of the reservation that is in conversation with the guest: where a message of the guest belongs
 * when the reservation has several open cases (S02: Daniel's lockout next to his arrival information).
 * Resolved cases never. Among the others, in this order:
 *   1. the case with a pending ask to the guest (a question, an instruction, a check, an offer, a proposed
 *      plan, an offered person, call or refund, a requested verification): the guest's next message is most
 *      likely the answer. An ask is pending until the guest reacts, in whichever case: after that it no
 *      longer holds the conversation, so an old unanswered ask cannot pull later messages away from the case
 *      the guest is talking with. Among several pending asks the latest one counts.
 *   2. the case whose message to the guest is the latest. A message that asks nothing (a status, "we will
 *      come back to you") decides only here, so an automatic update never outweighs a pending ask.
 *   3. the case the guest last wrote or answered in.
 *   4. the case opened last.
 * "Latest" is the position in the event log, not the time: the replayer's clock stands still between two
 * calls, so messages of one simulated instant share their time but never their position. The case id
 * breaks what is left, so the choice never depends on the order the cases are listed in.
 */
export function openCaseOf(ctx: SimContext, reservationId: ReservationId): CaseState | undefined {
  const { core, engine } = ctx.deps
  const all = core.state.casesOfReservation(engine.world(), reservationId).map((c) => ({ c, standing: standingOf(engine.eventsOfCase(c.id)) }))
  const lastHeard = Math.max(0, ...all.map((entry) => entry.standing.heard))
  const ranked = all
    .filter((entry) => entry.c.status !== 'resolved')
    .map(({ c, standing }) => ({ c, rank: [standing.asked > lastHeard ? standing.asked : 0, standing.said, standing.heard, standing.opened, Date.parse(c.openedAt) || 0] }))
  ranked.sort((left, right) => {
    for (const [index, value] of left.rank.entries()) {
      const other = right.rank[index] ?? 0
      if (value !== other) return other - value
    }
    return left.c.id < right.c.id ? -1 : left.c.id > right.c.id ? 1 : 0
  })
  return ranked[0]?.c
}

export async function openOrFindCase(ctx: SimContext, reservation: Reservation, source: 'guest' | 'import'): Promise<CaseId> {
  const existing = openCaseOf(ctx, reservation.id)
  if (existing !== undefined) return existing.id
  return ctx.deps.engine.openCase({ reservationId: reservation.id, channel: 'channel_manager', language: guestLanguage(ctx, reservation), source })
}

export function contractorOfParty(ctx: SimContext, party: Party): Contractor | undefined {
  return party.contractorId === undefined ? undefined : ctx.deps.directory.getContractor(party.contractorId)
}

export function hasAddress(contractor: Contractor): boolean {
  return contractor.contact.addressE164.trim() !== ''
}

const BUILDING_MANAGEMENT_WORDS = /(building management|hausverwaltung|haus-?verwaltung|property management company)/i

/**
 * The party behind "by". "System" stands for the building management when the text says so (S04: "If
 * someone calls the building management: weekend recording ..."); then the building management responsible
 * for the unit is the sender, if there is exactly one.
 */
export function partyOf(ctx: SimContext, event: SimWorldEvent): Party | undefined {
  const party = ctx.deps.directory.findPartyByName(event.by)
  if (party !== undefined && party.role !== 'system') return party
  if (BUILDING_MANAGEMENT_WORDS.test(event.text)) {
    const unit = unitOf(ctx, event)
    const managers = unit === undefined ? [] : ctx.deps.directory.partiesForUnit(unit.id).filter((p) => p.role === 'building_management')
    if (managers.length === 1) return managers[0]
  }
  return party
}

export function isGuest(by: string): boolean {
  return nameKey(by) === 'guest'
}

/** Where the party is responsible, as one unit or building, if its scope says so unambiguously. */
export function scopeTarget(ctx: SimContext, party: Party): { unitId?: UnitId; buildingId?: BuildingId } {
  const { directory } = ctx.deps
  for (const scope of party.scope ?? []) {
    if (scope.level === 'unit') {
      const unit = directory.getUnit(asId<UnitId>(scope.id))
      if (unit !== undefined) return { unitId: unit.id, buildingId: unit.buildingId }
    }
    if (scope.level === 'building' && directory.getBuilding(asId<BuildingId>(scope.id)) !== undefined) return { buildingId: asId<BuildingId>(scope.id) }
    if (scope.level === 'property') {
      const buildings = directory.listBuildings().filter((building) => building.propertyId === scope.id)
      if (buildings.length === 1 && buildings[0] !== undefined) return { buildingId: buildings[0].id }
    }
  }
  return {}
}

export type ObservedRole = 'owner' | 'technician' | 'cleaner' | 'building_management' | 'staff' | 'guest' | 'other'

export function observedRole(role: PartyRole): ObservedRole {
  switch (role) {
    case 'owner':
    case 'technician':
    case 'cleaner':
    case 'building_management':
    case 'staff':
    case 'guest':
      return role
    case 'cleaning_partner':
      return 'cleaner'
    case 'team':
      return 'staff'
    case 'system':
    case 'other':
      return 'other'
  }
}

export function contractorRole(contractor: Contractor): ObservedRole {
  switch (contractor.kind) {
    case 'technician':
      return 'technician'
    case 'cleaner':
    case 'cleaning_partner':
      return 'cleaner'
    case 'building_management':
      return 'building_management'
    case 'staff':
      return 'staff'
    case undefined:
      return contractor.team === 'cleaning' ? 'cleaner' : 'technician'
  }
}
