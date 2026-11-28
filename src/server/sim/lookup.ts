import { asId } from '@core/contracts'
import type {
  BuildingId,
  CaseId,
  CaseState,
  Contractor,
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

/** The newest case of the reservation that is not resolved. */
export function openCaseOf(ctx: SimContext, reservationId: ReservationId): CaseState | undefined {
  const cases = ctx.deps.core.state.casesOfReservation(ctx.deps.engine.world(), reservationId)
  return cases
    .filter((c) => c.status !== 'resolved')
    .sort((left, right) => (left.openedAt < right.openedAt ? 1 : left.openedAt > right.openedAt ? -1 : 0))[0]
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
