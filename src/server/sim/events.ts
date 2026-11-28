import { asId } from '@core/contracts'
import type {
  CaseId,
  Contractor,
  DeviceEventReceived,
  ExternalMessageReceived,
  GuestId,
  InboundChannelMessage,
  IsoTime,
  JobUpdated,
  MessageId,
  NewEvent,
  Party,
  PartyRole,
  PlannedJob,
  Reservation,
  ReservationId,
  SimWorldEvent,
  SimWorldEventResponse,
  Unit,
} from '@core/contracts'
import {
  contractorOfParty,
  eventSlug,
  hasAddress,
  isGuest,
  isoOf,
  nameKey,
  openCaseOf,
  openOrFindCase,
  partyOf,
  reservationOf,
  scopeTarget,
  unitOf,
  type SimContext,
} from './lookup'
import { questionContacts } from './observe'
import { channelIn, datesIn, guestCountIn, parseDeviceText, parseJobChange, resolveYear } from './parse'

/**
 * Who an event comes from. A phone call "by System" is the answer of whoever the system had someone call
 * for this apartment; without such a request it is the unit's building management, the one party the pack
 * gives no name of its own (S04: "weekend recording, call back on Monday").
 */
function senderOf(ctx: SimContext, event: SimWorldEvent): Party | undefined {
  const party = partyOf(ctx, event)
  if (event.kind !== 'phone_call' || (party !== undefined && party.role !== 'system')) return party
  const unit = unitOf(ctx, event)
  if (unit === undefined) return party
  const responsible = ctx.deps.directory.partiesForUnit(unit.id).filter((p) => p.role !== 'team' && p.role !== 'staff')
  const world = ctx.deps.engine.world()
  const asked = questionContacts(ctx, world)
    .filter((contact) => contact.channel === 'phone' && responsible.some((p) => p.id === contact.partyId))
    .at(-1)
  const callee = asked === undefined ? undefined : responsible.find((p) => p.id === asked.partyId)
  if (callee !== undefined) return callee
  const managers = responsible.filter((p) => p.role === 'building_management')
  return managers.length === 1 ? managers[0] : party
}

/**
 * Maps one event of the replayed day (SimWorldEvent) to our events, by kind and by who it comes from, and
 * hands it to the engine. Answers the cases the event touched or opened.
 */
export async function deliverEvent(ctx: SimContext, event: SimWorldEvent): Promise<SimWorldEventResponse> {
  const seqBefore = ctx.deps.engine.world().seq
  const outcome = await route(ctx, event)
  if (!outcome.ok) return { ok: false, reason: outcome.reason, caseIds: [] }
  return { ok: true, caseIds: touchedCases(ctx, seqBefore, outcome.caseIds) }
}

type Outcome = { ok: true; caseIds: CaseId[] } | { ok: false; reason: string }

const done = (caseIds: CaseId[] = []): Outcome => ({ ok: true, caseIds })
const fail = (reason: string): Outcome => ({ ok: false, reason })

function touchedCases(ctx: SimContext, seqBefore: number, direct: CaseId[]): string[] {
  const touched = new Set<string>(direct)
  for (const c of Object.values(ctx.deps.engine.world().cases)) {
    if (c.lastSeq > seqBefore) touched.add(c.id)
  }
  return [...touched].sort()
}

function route(ctx: SimContext, event: SimWorldEvent): Promise<Outcome> {
  switch (event.kind) {
    case 'guest_message':
      return guestMessage(ctx, event)
    case 'phone_call':
    case 'technician_note':
    case 'partner_update':
      return fromSomeone(ctx, event)
    case 'email':
      return external(ctx, event, 'email')
    case 'device_event':
      return deviceEvent(ctx, event)
    case 'arrival':
    case 'checkout':
      return stayChanged(ctx, event)
    case 'cleaning':
      return cleaning(ctx, event)
    case 'new_booking':
      return newBooking(ctx, event)
    case 'automation':
      return external(ctx, event, 'other', { name: 'System', role: 'system' })
    case 'outside_world':
      return external(ctx, event, 'web', isSystem(event.by) ? { name: 'Status page', role: 'system' } : { name: event.by, role: 'other' })
    case 'review':
      return external(ctx, event, 'review', { name: 'Guest', role: 'guest' })
  }
}

function isSystem(by: string): boolean {
  return nameKey(by) === 'system'
}

function messageId(event: SimWorldEvent): MessageId {
  return asId<MessageId>(`sim-${eventSlug(event.id)}`)
}

async function submit(ctx: SimContext, events: NewEvent[]): Promise<void> {
  await ctx.deps.engine.submit(events)
}

// ---------------------------------------------------------------------------------------------------
// Guests
// ---------------------------------------------------------------------------------------------------

/** Attachments arrive as descriptions ("photo: red bites ..."); they are kept with the text. */
function withAttachments(text: string, attachments: readonly string[] | undefined): string {
  if (attachments === undefined || attachments.length === 0) return text
  return [text, ...attachments.map((attachment) => `[${attachment}]`)].join('\n')
}

async function guestMessage(ctx: SimContext, event: SimWorldEvent): Promise<Outcome> {
  const reservation = reservationOf(ctx, event)
  if (reservation === undefined) return fail('unknown reservation')
  const caseId = await openOrFindCase(ctx, reservation, 'guest')
  await submit(ctx, [
    {
      actor: { kind: 'guest', reservationId: reservation.id },
      payload: {
        type: 'guest.message_received',
        caseId,
        messageId: messageId(event),
        text: withAttachments(event.text, event.refs.attachments),
        via: 'chat',
        mediaIds: [],
      },
    },
  ])
  return done([caseId])
}

// ---------------------------------------------------------------------------------------------------
// Contractors and outside parties
// ---------------------------------------------------------------------------------------------------

const CONTRACTOR_ROLES: ReadonlySet<PartyRole> = new Set(['technician', 'cleaner', 'cleaning_partner', 'staff'])

/** A phone call, note or update: through the contractor intake when it comes from a contractor, else external. */
async function fromSomeone(ctx: SimContext, event: SimWorldEvent): Promise<Outcome> {
  if (isGuest(event.by)) return guestCall(ctx, event)
  const party = senderOf(ctx, event)
  const sender = party === undefined || !CONTRACTOR_ROLES.has(party.role) ? undefined : contractorSender(ctx, event, party)
  if (sender === undefined) return external(ctx, event, event.kind === 'phone_call' ? 'phone' : 'other')
  const message: InboundChannelMessage = {
    providerMessageId: `sim-${eventSlug(event.id)}`,
    fromE164: sender.contractor.contact.addressE164,
    at: asId<IsoTime>(isoOf(event.at)),
    text: sender.text,
  }
  await ctx.deps.engine.handleContractorMessages([message])
  return done()
}

/**
 * A guest on the phone: a note for the case that is in conversation with them, the same case their next
 * message goes to (openCaseOf), so that a second open case of the stay does not answer the call as well.
 * Without an open case the note relates to the reservation, as every other outside message does.
 */
function guestCall(ctx: SimContext, event: SimWorldEvent): Promise<Outcome> {
  const reservation = reservationOf(ctx, event)
  const current = reservation === undefined ? undefined : openCaseOf(ctx, reservation.id)
  return external(ctx, event, 'phone', { name: 'Guest', role: 'guest' }, current?.id)
}

/**
 * The contractor whose address the message comes from. A cleaner without a number of their own (the pack's
 * cleaners have none) speaks through their cleaning partner, with their name in front.
 */
function contractorSender(ctx: SimContext, event: SimWorldEvent, party: Party): { contractor: Contractor; text: string } | undefined {
  const own = contractorOfParty(ctx, party)
  if (own !== undefined && hasAddress(own)) return { contractor: own, text: event.text }
  if (own === undefined) return undefined
  const unit = unitOf(ctx, event)
  const partner = ctx.deps.directory
    .listContractors(unit === undefined ? { team: own.team } : { team: own.team, buildingId: unit.buildingId })
    .find((candidate) => candidate.id !== own.id && hasAddress(candidate) && candidate.kind !== 'cleaner' && candidate.kind !== 'staff')
  return partner === undefined ? undefined : { contractor: partner, text: `${party.name}: ${event.text}` }
}

async function external(
  ctx: SimContext,
  event: SimWorldEvent,
  channel: ExternalMessageReceived['channel'],
  fixed?: { name: string; role: PartyRole },
  caseId?: CaseId,
): Promise<Outcome> {
  const party = fixed === undefined ? senderOf(ctx, event) : undefined
  const sender = fixed ?? (party === undefined ? { name: event.by, role: 'other' as const } : { name: party.name, role: party.role })
  const payload: ExternalMessageReceived = {
    type: 'external.message_received',
    messageId: messageId(event),
    party: party === undefined ? sender : { ...sender, partyId: party.id },
    channel,
    text: event.text,
    relatesTo: caseId === undefined ? relatesTo(ctx, event, party) : { ...relatesTo(ctx, event, party), caseId },
    mediaIds: [],
  }
  await submit(ctx, [{ actor: { kind: 'external', partyRole: sender.role, partyName: sender.name }, payload }])
  return done()
}

function relatesTo(ctx: SimContext, event: SimWorldEvent, party: Party | undefined): ExternalMessageReceived['relatesTo'] {
  const reservation = reservationOf(ctx, event)
  const unit = unitOf(ctx, event)
  const target: ExternalMessageReceived['relatesTo'] = {}
  if (reservation !== undefined) target.reservationId = reservation.id
  if (unit !== undefined) {
    target.unitId = unit.id
    target.buildingId = unit.buildingId
    return target
  }
  return party === undefined ? target : { ...target, ...scopeTarget(ctx, party) }
}

// ---------------------------------------------------------------------------------------------------
// Devices, stays, jobs
// ---------------------------------------------------------------------------------------------------

async function deviceEvent(ctx: SimContext, event: SimWorldEvent): Promise<Outcome> {
  const unit = unitOf(ctx, event)
  const deviceId = deviceIdOf(ctx, event, unit)
  const parsed = parseDeviceText(event.text)
  const device = ctx.deps.directory.getLockDevice(deviceId)
  const unitId = device !== undefined && device.unitIds.length === 1 ? device.unitIds[0] : unit?.id
  const payload: DeviceEventReceived = { type: 'device.event_received', deviceId, kind: parsed.kind, text: event.text }
  if (parsed.batteryLevel !== undefined) payload.batteryLevel = parsed.batteryLevel
  if (unitId !== undefined) {
    payload.unitId = unitId
    const buildingId = ctx.deps.directory.getUnit(unitId)?.buildingId
    if (buildingId !== undefined) payload.buildingId = buildingId
  }
  const reservationId = event.refs.reservationResourceId
  if (parsed.kind === 'unlocked' && parsed.personalCode && reservationId !== undefined && ctx.deps.directory.getReservation(asId<ReservationId>(reservationId)) !== undefined) {
    payload.reservationId = asId<ReservationId>(reservationId)
  }
  await submit(ctx, [{ actor: { kind: 'device', deviceId }, payload }])
  return done()
}

/** The lock named in the refs, else the unit's building door pin pad, else a stable stand-in for the building door. */
function deviceIdOf(ctx: SimContext, event: SimWorldEvent, unit: Unit | undefined): string {
  if (event.refs.smartLockResourceId !== undefined) return event.refs.smartLockResourceId
  if (unit === undefined) return `unknown-device-${event.situationId.toLowerCase()}`
  const devices = ctx.deps.directory.listLockDevices(unit.id)
  const door = devices.find((device) => /door|t(ü|ue)r/i.test(device.name) && device.kind !== 'smart_lock') ?? devices[0]
  return door?.id ?? `building-door-${unit.buildingId}`
}

async function stayChanged(ctx: SimContext, event: SimWorldEvent): Promise<Outcome> {
  const reservation = reservationOf(ctx, event)
  if (reservation === undefined) return fail('unknown reservation')
  await submit(ctx, [
    {
      actor: { kind: 'system', component: 'channel_manager' },
      payload: { type: 'stay.changed', reservationId: reservation.id, change: event.kind === 'arrival' ? 'arrived' : 'departed' },
    },
  ])
  return done()
}

async function cleaning(ctx: SimContext, event: SimWorldEvent): Promise<Outcome> {
  const party = senderOf(ctx, event)
  const job = matchingJob(ctx, event, party)
  if (job === undefined) return external(ctx, event, 'other')
  const change = parseJobChange(event.text)
  const at = asId<IsoTime>(isoOf(event.at))
  const next: PlannedJob = { ...job, assignees: [...job.assignees], notes: job.notes === undefined ? event.text : `${job.notes}\n${event.text}` }
  if (change === 'started') next.status = 'in_progress'
  if (change === 'finished') {
    next.status = 'finished'
    next.finishedAt = at
  }
  const payload: JobUpdated = { type: 'job.updated', job: next, change, by: party?.name ?? event.by, reason: event.text }
  const actor: NewEvent['actor'] =
    party?.contractorId === undefined ? { kind: 'system', component: 'job_plan' } : { kind: 'contractor', contractorId: party.contractorId }
  await submit(ctx, [{ actor, payload }])
  return done()
}

/** The housekeeping job of the situation's unit nearest in time, the party's own jobs first. */
function matchingJob(ctx: SimContext, event: SimWorldEvent, party: Party | undefined): PlannedJob | undefined {
  const unit = unitOf(ctx, event)
  if (unit === undefined) return undefined
  const at = Date.parse(event.at)
  const jobs = ctx.deps.directory.listJobs({ unitId: unit.id }).filter((job) => job.department === 'housekeeping' && job.status !== 'cancelled')
  const own = party === undefined ? [] : jobs.filter((job) => job.assignees.some((name) => nameKey(name) === nameKey(party.name)))
  const pool = own.length > 0 ? own : jobs
  const distance = (job: PlannedJob): number => (job.scheduledAt === undefined ? Infinity : Math.abs(Date.parse(job.scheduledAt) - at))
  return [...pool].sort((left, right) => distance(left) - distance(right))[0]
}

// ---------------------------------------------------------------------------------------------------
// New bookings
// ---------------------------------------------------------------------------------------------------

const DAY_MS = 24 * 3_600_000

async function newBooking(ctx: SimContext, event: SimWorldEvent): Promise<Outcome> {
  const unit = bookedUnit(ctx, event)
  if (unit === undefined) return fail('booking names no known apartment')
  const dates = datesIn(event.text)
  const [first, second] = dates
  if (first === undefined || second === undefined) return fail('booking has no dates')
  const reservation = buildReservation(ctx, event, unit, first, second)
  if (reservation === undefined) return fail('booking dates are not valid')
  await submit(ctx, [
    {
      actor: { kind: 'system', component: 'channel_manager' },
      payload: {
        type: 'reservation.upserted',
        reservation,
        guest: { id: reservation.guestId, displayName: 'New guest', language: 'en' },
        source: 'sim',
      },
    },
  ])
  return done()
}

function bookedUnit(ctx: SimContext, event: SimWorldEvent): Unit | undefined {
  const { directory } = ctx.deps
  if (event.refs.unitResourceId !== undefined) return unitOf(ctx, event)
  const text = nameKey(event.text)
  const units = directory.listBuildings().flatMap((building) => directory.listUnitsInBuilding(building.id))
  const named = units.filter((unit) => [unit.label, unit.listing?.name].some((name) => name !== undefined && text.includes(nameKey(name))))
  return named.length === 1 ? named[0] : undefined
}

function buildReservation(
  ctx: SimContext,
  event: SimWorldEvent,
  unit: Unit,
  from: { day: number; month: number },
  to: { day: number; month: number },
): Reservation | undefined {
  const reference = new Date(Date.parse(event.at))
  const template = ctx.deps.directory.listReservationsForUnit(unit.id).at(-1)
  const checkIn = atTimeOf(resolveYear(from, reference), template?.checkIn, 14)
  const checkOut = atTimeOf(resolveYear(to, new Date(checkIn)), template?.checkOut, 9)
  const nights = Math.round((checkOut - checkIn) / DAY_MS)
  if (!Number.isFinite(nights) || nights < 1) return undefined
  const guestCount = guestCountIn(event.text) ?? 1
  const slug = eventSlug(event.id)
  const reservation: Reservation = {
    id: asId<ReservationId>(`rsv-sim-${slug}`),
    unitId: unit.id,
    guestId: asId<GuestId>(`gst-sim-${slug}`),
    checkIn: asId<IsoTime>(new Date(checkIn).toISOString()),
    checkOut: asId<IsoTime>(new Date(checkOut).toISOString()),
    channel: channelIn(event.text),
    status: checkIn <= ctx.deps.clock.now().getTime() ? 'in_house' : 'upcoming',
    guestCount,
    nights,
    totalPrice: { amountMinor: (template?.nightlyRate?.amountMinor ?? 0) * nights, currency: 'EUR' },
    party: { adults: guestCount, children: 0, infants: 0, pets: 0 },
    lifecycleState: 'booked',
    paymentState: 'paid',
  }
  if (template?.nightlyRate !== undefined) reservation.nightlyRate = template.nightlyRate
  return reservation
}

/** The day at the time of day the unit's bookings use (UTC), or the given hour. */
function atTimeOf(date: { year: number; month: number; day: number }, templateIso: string | undefined, fallbackHourUtc: number): number {
  const template = templateIso === undefined ? undefined : new Date(Date.parse(templateIso))
  const hours = template?.getUTCHours() ?? fallbackHourUtc
  const minutes = template?.getUTCMinutes() ?? 0
  return Date.UTC(date.year, date.month - 1, date.day, hours, minutes)
}
