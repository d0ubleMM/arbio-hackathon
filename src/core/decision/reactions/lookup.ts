import type {
  CaseClassified,
  CaseOpened,
  CaseState,
  CoreDeps,
  Directory,
  FactAssertion,
  FactSpec,
  FactValue,
  GuestMessageReceived,
  JobUpdated,
  KnowledgeScope,
  KnowledgeStored,
  NewEvent,
  Reservation,
  ReservationUpserted,
  StayChanged,
  WorldState,
} from '@core/contracts'
import { caseOf, emit, factsAsserted, nowIso, nowOf, playbookOf, timeZoneOf, type ReactionInput } from './context'
import { noticeFacts } from './heating-notice'
import { hasValue } from './facts'

/**
 * Facts a playbook looks up instead of asking (FactSpec.source 'unit_attribute' and 'reservation'). Playbook
 * conditions read only the case's facts, so these are asserted into the case with provenance system: when the
 * case gets its playbook, and again when what they come from changes (the booking, the job plan, stored
 * knowledge). Only values that differ from what the case holds are asserted, so every trigger is idempotent.
 * What cannot be looked up stays missing; the agent then asks the back office once.
 */

// ---------------------------------------------------------------------------------------------------
// The booking, the calendar and the job plan
// ---------------------------------------------------------------------------------------------------

/** What the booking-derived facts are computed from. */
interface Stay {
  reservation: Reservation
  directory: Directory
  now: Date
  timeZone: string
}

const DAY_MS = 24 * 60 * 60_000
/** Same hour as the proactive layer's evening arrival, so that both read "tonight" alike. */
const EVENING_HOUR = 18

function localMoment(date: Date, timeZone: string): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(date)
  const value = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? ''
  return { day: `${value('year')}-${value('month')}-${value('day')}`, hour: Number(value('hour')) }
}

function dayOf(iso: string, timeZone: string): string | undefined {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? localMoment(new Date(ms), timeZone).day : undefined
}

function arrivesToday(stay: Stay): boolean {
  const checkInDay = dayOf(stay.reservation.checkIn, stay.timeZone)
  return stay.reservation.status === 'upcoming' && checkInDay !== undefined && checkInDay === localMoment(stay.now, stay.timeZone).day
}

function arrivesTonight(stay: Stay): boolean {
  const checkIn = Date.parse(stay.reservation.checkIn)
  return arrivesToday(stay) && localMoment(new Date(checkIn), stay.timeZone).hour >= EVENING_HOUR
}

/** As the proactive layer counts them: from now (or the check-in, if later) to the check-out, rounded. */
function nightsRemaining(stay: Stay): number {
  const from = Math.max(stay.now.getTime(), Date.parse(stay.reservation.checkIn))
  return Math.max(0, Math.round((Date.parse(stay.reservation.checkOut) - from) / DAY_MS))
}

function sameDayArrival(stay: Stay): boolean | undefined {
  const departure = dayOf(stay.reservation.checkOut, stay.timeZone)
  if (departure === undefined) return undefined
  return stay.directory
    .listReservationsForUnit(stay.reservation.unitId)
    .some((other) => other.id !== stay.reservation.id && other.status !== 'cancelled' && dayOf(other.checkIn, stay.timeZone) === departure)
}

/** A repair that is underway, or planned before the check-in and not started yet. Unscheduled jobs do not count. */
function repairPlanned(stay: Stay): boolean {
  const checkIn = Date.parse(stay.reservation.checkIn)
  return stay.directory.listJobs({ unitId: stay.reservation.unitId }).some((job) => {
    if (job.department !== 'maintenance') return false
    if (job.status === 'in_progress') return true
    return job.status === 'not_started' && job.scheduledAt !== undefined && Date.parse(job.scheduledAt) < checkIn
  })
}

type ReservationSource = { from: string; derive: (stay: Stay) => FactValue | undefined } | { assertedBy: string }

const PROACTIVE = 'the proactive layer, from the issue it detected (locks, calendar, job plan, open tickets)'
const CENTRAL_OPS = 'Central Ops, answering a back-office question'
const BACK_OFFICE = 'the back office, answering a question'

/**
 * Every reservation-sourced fact of the seed playbooks (stay-facts.ts, technical-facts.ts) and where its value
 * comes from. Rows with `derive` are computed here, in the building's time zone at deps.clock now. Rows with
 * `assertedBy` are not guessed here: the component named asserts them, otherwise they stay missing.
 */
export const RESERVATION_FACTS: Readonly<Record<string, ReservationSource>> = {
  'reservation.channel': { from: 'Reservation.channel', derive: (s) => s.reservation.channel },
  'reservation.nights': { from: 'Reservation.nights', derive: (s) => s.reservation.nights },
  'reservation.travel_purpose': { from: 'Reservation.travelPurpose', derive: (s) => s.reservation.travelPurpose },
  'stay.status': { from: 'Reservation.status; a cancelled booking has no stay status', derive: (s) => (s.reservation.status === 'cancelled' ? undefined : s.reservation.status) },
  'stay.arrives_today': { from: 'status upcoming and the check-in falls on today', derive: arrivesToday },
  'stay.arrives_tonight': { from: 'arrives today and the booked check-in is at or after 18:00 local time', derive: arrivesTonight },
  'stay.nights_remaining': { from: 'nights from now (or the check-in, if later) to the check-out, rounded', derive: nightsRemaining },
  'stay.same_day_arrival': { from: 'calendar: another booking of the flat checks in on the check-out day', derive: sameDayArrival },
  'early_checkin.repair_planned': { from: 'job plan: a maintenance job of the flat in progress, or scheduled before the check-in', derive: repairPlanned },
  'access.lock_battery_low': { assertedBy: PROACTIVE },
  'access.lock_battery_percent': { assertedBy: PROACTIVE },
  'access.device_offline': { assertedBy: PROACTIVE },
  'access.guest_at_door': { assertedBy: PROACTIVE },
  'access.code_changes_during_stay': { assertedBy: PROACTIVE },
  'access.no_backup_key': { assertedBy: PROACTIVE },
  'access.backup_code_sent': { assertedBy: 'the decision module once the key box code was delivered to the verified guest (reactions/system-actions.ts)' },
  'appliance.broken_item_needed': { assertedBy: PROACTIVE },
  'cleanliness.cleaning_before_checkout': { assertedBy: PROACTIVE },
  'cleanliness.cleaning_after_arrival': { assertedBy: PROACTIVE },
  'late_checkout.cleaning_too_early': { assertedBy: PROACTIVE },
  'building.heating_notice': { assertedBy: 'the scheduled interruption supplied by building management' },
  'building.heating_notice_overrun': { assertedBy: 'a subsequent report after the scheduled interruption' },
  'heating.building_outage_at_arrival': { assertedBy: PROACTIVE },
  'double_booking.both_paid': { assertedBy: PROACTIVE },
  'double_booking.found_ahead': { assertedBy: PROACTIVE },
  'double_booking.move_needed': { assertedBy: CENTRAL_OPS },
  'double_booking.replacement_found': { assertedBy: CENTRAL_OPS },
  'double_booking.replacement_held': { assertedBy: CENTRAL_OPS },
  'double_booking.downgrade': { assertedBy: CENTRAL_OPS },
  'stay_extension.same_unit_available': { assertedBy: CENTRAL_OPS },
  'parking.space_free': { assertedBy: BACK_OFFICE },
  'compensation_claim.problem_confirmed': { assertedBy: BACK_OFFICE },
  'parking.booked': { assertedBy: 'nobody yet: parking fees are not part of the booking data' },
  'parking.paid': { assertedBy: 'nobody yet: the payment system is not connected' },
}

function stayOf(deps: CoreDeps, c: CaseState): Stay | undefined {
  const reservation = deps.directory.getReservation(c.reservationId)
  return reservation === undefined ? undefined : { reservation, directory: deps.directory, now: nowOf(deps), timeZone: timeZoneOf(c, deps) }
}

// ---------------------------------------------------------------------------------------------------
// Values: the type the spec declares, never a secret
// ---------------------------------------------------------------------------------------------------

const MAX_TEXT = 500
const NUMBER_TEXT = /^-?\d+(\.\d+)?$/
/** Attribute keys that name a credential. Values live in the vault and only reach a guest through the outbox. */
const SECRET_KEY = /(?:^|[._])(?:password|passwort|passcode|kennwort|pin|code|secret)s?$/i
/** A code word followed by digits, e.g. "key box in the bike room, code 4711" stored as knowledge. */
const SECRET_VALUE = /\b(?:code|pin|passwor[dt]|passcode|kennwort)\b[^\n]{0,12}\d/i

function namesSecret(attributeKey: string, secretNames: readonly string[]): boolean {
  const normalized = attributeKey.toLowerCase().replace(/[^a-z0-9]+/g, '_')
  return SECRET_KEY.test(attributeKey) || secretNames.some((name) => normalized === name || normalized.endsWith(`_${name}`))
}

function holdsSecret(value: FactValue): boolean {
  return typeof value === 'string' && SECRET_VALUE.test(value)
}

/** The value in the type the spec declares (enum options, boolean, number, text), or undefined if it does not fit. */
export function fitted(spec: FactSpec, raw: unknown): FactValue | undefined {
  switch (spec.type) {
    case 'boolean':
      if (typeof raw === 'boolean') return raw
      return raw === 'true' ? true : raw === 'false' ? false : undefined
    case 'number': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && NUMBER_TEXT.test(raw.trim()) ? Number(raw.trim()) : Number.NaN
      return Number.isFinite(n) ? n : undefined
    }
    case 'enum':
      return typeof raw === 'string' && (spec.options ?? []).includes(raw) ? raw : undefined
    case 'text': {
      const text = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : ''
      return text === '' ? undefined : text.slice(0, MAX_TEXT)
    }
  }
}

function unitValue(input: ReactionInput, c: CaseState, spec: FactSpec): FactValue | undefined {
  const key = spec.attributeKey ?? spec.key
  if (namesSecret(key, input.deps.directory.getUnit(c.unitId)?.secrets ?? [])) return undefined
  const found = input.deps.knowledge.lookupAttribute(input.world, c.unitId, key, input.deps.directory)
  const value = found === undefined ? undefined : fitted(spec, found.value)
  return value === undefined || holdsSecret(value) ? undefined : value
}

function reservationValue(spec: FactSpec, stay: Stay | undefined): FactValue | undefined {
  const source = Object.hasOwn(RESERVATION_FACTS, spec.key) ? RESERVATION_FACTS[spec.key] : undefined
  if (stay === undefined || source === undefined || !('derive' in source)) return undefined
  return fitted(spec, source.derive(stay))
}

// ---------------------------------------------------------------------------------------------------
// What changes in the case
// ---------------------------------------------------------------------------------------------------

/** fill: also facts the case does not know yet. refresh: only system facts whose value moved (time passed). */
type Mode = 'fill' | 'refresh'

function sameValue(a: FactValue, b: FactValue): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Whether the looked-up value goes into the case. What a guest, a colleague or a craftsman stated is never
 * overwritten by reference data; a model's reading is (and becomes a confirmed fact the work rules can use).
 */
function replaces(current: FactAssertion | undefined, value: FactValue, mode: Mode): boolean {
  if (!hasValue(current)) return mode === 'fill'
  if (current.provenance === 'system') return !sameValue(current.value, value)
  return mode === 'fill' && current.provenance === 'inferred'
}

function lookupAssertions(input: ReactionInput, c: CaseState, mode: Mode): FactAssertion[] {
  const playbook = playbookOf(c, input.deps)
  if (playbook === undefined) return []
  const stay = stayOf(input.deps, c)
  const at = nowIso(input.deps)
  return playbook.facts.flatMap((spec): FactAssertion[] => {
    if (spec.source !== 'unit_attribute' && spec.source !== 'reservation') return []
    const value = spec.source === 'unit_attribute' ? unitValue(input, c, spec) : reservationValue(spec, stay)
    const current = Object.hasOwn(c.facts, spec.key) ? c.facts[spec.key] : undefined
    if (value === undefined || !replaces(current, value, mode)) return []
    return [{ key: spec.key, value, provenance: 'system', at, sourceEventId: input.event.id }]
  })
}

function assertFor(input: ReactionInput, cases: CaseState[], mode: Mode): NewEvent[] {
  return emit(
    input,
    cases.flatMap((c) => {
      const assertions = [...lookupAssertions(input, c, mode), ...noticeFacts(c, input.deps, nowIso(input.deps), input.event.id)]
      return assertions.length === 0 ? [] : [factsAsserted(c.id, 'lookup', assertions)]
    }),
  )
}

function looksUp(c: CaseState): boolean {
  return c.status !== 'resolved' && c.playbookId !== null
}

function casesWhere(world: WorldState, keep: (c: CaseState) => boolean): CaseState[] {
  return Object.values(world.cases).filter((c) => looksUp(c) && keep(c))
}

function inScope(c: CaseState, scope: KnowledgeScope): boolean {
  if (scope.level === 'unit') return c.unitId === scope.unitId
  if (scope.level === 'building') return c.buildingId === scope.buildingId
  return scope.level === 'global'
}

// ---------------------------------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------------------------------

/** The case got its playbook (or an open case with a playbook was announced again): everything it looks up. */
export function onClassifiedLookup(input: ReactionInput<CaseClassified | CaseOpened>): NewEvent[] {
  const c = caseOf(input.world, input.event.payload.caseId)
  return c === undefined || !looksUp(c) ? [] : assertFor(input, [c], 'fill')
}

/** A guest writes: what depends on the clock (today, tonight, nights left) is brought up to date. */
export function onGuestMessageLookup(input: ReactionInput<GuestMessageReceived>): NewEvent[] {
  const c = caseOf(input.world, input.event.payload.caseId)
  return c === undefined || !looksUp(c) ? [] : assertFor(input, [c], 'refresh')
}

/** A stay changed: its cases, and the other cases of the flat, whose same-day arrival may have moved. */
export function onStayChangedLookup(input: ReactionInput<StayChanged>): NewEvent[] {
  const reservationId = input.event.payload.reservationId
  const unitId = input.deps.directory.getReservation(reservationId)?.unitId
  return assertFor(input, casesWhere(input.world, (c) => c.reservationId === reservationId || c.unitId === unitId), 'fill')
}

export function onReservationUpsertedLookup(input: ReactionInput<ReservationUpserted>): NewEvent[] {
  const { id, unitId } = input.event.payload.reservation
  return assertFor(input, casesWhere(input.world, (c) => c.reservationId === id || c.unitId === unitId), 'fill')
}

/** A back-office answer stored as knowledge fills the unit facts of every open case it applies to. */
export function onKnowledgeStoredLookup(input: ReactionInput<KnowledgeStored>): NewEvent[] {
  const scope = input.event.payload.scope
  return assertFor(input, casesWhere(input.world, (c) => inScope(c, scope)), 'fill')
}

export function onJobUpdatedLookup(input: ReactionInput<JobUpdated>): NewEvent[] {
  const unitId = input.event.payload.job.unitId
  return assertFor(input, casesWhere(input.world, (c) => c.unitId === unitId), 'fill')
}
