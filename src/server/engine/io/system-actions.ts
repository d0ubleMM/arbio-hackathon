import { isoTime } from '@core/contracts'
import type { SecretRef,
  CaseState,
  EventEnvelope,
  IsoTime,
  JobUpdated,
  NewEvent,
  OutboundRequested,
  PlannedJob,
  Reservation,
  StayChanged,
  SystemActionCompleted,
  SystemActionRequested,
  SystemPrecondition,
  WorldState,
} from '@core/contracts'
import { EFFECTS_ACTOR, newEvent, type IoContext } from './context'
import { timezoneOf } from './lookup'
import { secretInstant } from './outbound'
import { atLocalTime, hoursBetween, parseClockTime } from './time'

/**
 * System actions: what the system does itself once the decision module requested it under the policy.
 * Every outcome ends in system_action.completed with a closed detail.
 */

export type ActionDetail =
  | 'delivery_requested'
  | 'granted'
  | 'sent'
  | 'precondition_failed'
  | 'requested_time_unknown'
  | 'not_later'
  | 'not_earlier'
  | 'cleaning_started'
  | 'cleaning_not_finished'
  | 'no_secret'
  | 'outside_stay'
  | 'no_contact'
  | 'no_reservation'
  | 'policy_denied'

const LATE_CHECKOUT_TIME = 'late_checkout.requested_time'
const EARLY_CHECKIN_TIME = 'early_checkin.requested_time'

function completed(event: EventEnvelope<SystemActionRequested>, ok: boolean, detail: ActionDetail): NewEvent<SystemActionCompleted> {
  const { caseId, action, ruleId } = event.payload
  return newEvent(EFFECTS_ACTOR, { type: 'system_action.completed', caseId, action, ruleId, ok, detail }, event)
}

function preconditionOf(ctx: IoContext, caseState: CaseState, ruleId: string): SystemPrecondition | undefined {
  const playbook = caseState.playbookId === null ? undefined : ctx.deps.playbooks.byId[caseState.playbookId]
  const own = playbook?.systemActions.find(rule => rule.id === ruleId)
  if (own !== undefined) return own.precondition
  return ctx.deps.playbooks.all.flatMap(candidate => candidate.systemActions).find(rule => rule.id === ruleId)?.precondition
}

function otherStays(ctx: IoContext, reservation: Reservation): Reservation[] {
  return ctx.deps.directory.listReservationsForUnit(reservation.unitId).filter(other => other.id !== reservation.id && other.status !== 'cancelled')
}

function departureCleaning(ctx: IoContext, reservation: Reservation): PlannedJob | undefined {
  const jobs = ctx.deps.directory.listJobs({ reservationId: reservation.id }).filter(job => job.department === 'housekeeping' && job.status !== 'cancelled')
  return jobs.sort((a, b) => (b.scheduledAt ?? '').localeCompare(a.scheduledAt ?? ''))[0]
}

function requestedTime(caseState: CaseState, key: string): { hour: number; minute: number } | undefined {
  return parseClockTime(caseState.facts[key]?.value)
}

// ---------------------------------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------------------------------

/** The rule that reveals the code of the backup key box (data/seed/playbooks/access.ts). */
const BACKUP_KEY_CODE_RULE = 'send_backup_key_code'

/**
 * The guest's own stay is running: checkIn <= now < checkOut, and the booking was not cancelled. The times
 * decide, not the status field: the status of the reference data lags behind (a stay can still read
 * 'upcoming' after its check-in).
 */
function stayIsRunning(reservation: Reservation, now: IsoTime): boolean {
  if (reservation.status === 'cancelled') return false
  const at = Date.parse(now)
  const from = Date.parse(reservation.checkIn)
  const until = Date.parse(reservation.checkOut)
  return Number.isFinite(at) && Number.isFinite(from) && Number.isFinite(until) && from <= at && at < until
}

function deliverSecret(ctx: IoContext, event: EventEnvelope<SystemActionRequested>, caseState: CaseState, wifi: boolean): NewEvent[] {
  const { directory, security } = ctx.deps
  const reservation = directory.getReservation(caseState.reservationId)
  if (reservation === undefined) return [completed(event, false, 'no_reservation')]
  if (ctx.deps.channels.contractor.channel !== 'web' && directory.getGuest(reservation.guestId)?.phoneE164 === undefined) return [completed(event, false, 'no_contact')]
  const backupKeyBox = !wifi && event.payload.ruleId === BACKUP_KEY_CODE_RULE
  // The key box holds a physical key and its code is the same for every stay: nothing but this check limits
  // it to the guest who lives in the flat right now.
  if (backupKeyBox && !stayIsRunning(reservation, ctx.now())) return [completed(event, false, 'outside_stay')]
  const name = wifi ? 'wifi_password' : backupKeyBox ? 'lockbox_code' : 'door_code'
  const secret: SecretRef = { unitId: reservation.unitId, name, reservationId: reservation.id }
  // Only whether a value exists is looked at here; the value itself is resolved again at delivery.
  if (security.secrets.resolve(secret, secretInstant(ctx.now(), reservation.checkIn)) === undefined) return [completed(event, false, 'no_secret')]
  const request: OutboundRequested = {
    type: 'outbound.requested',
    effectId: ctx.deps.ids.next('effect'),
    to: { kind: 'guest', reservationId: reservation.id },
    channel: 'web',
    content: { kind: 'secret', secret, template: wifi ? 'wifi' : 'access_code' },
    relatesTo: { caseId: caseState.id },
  }
  const results:NewEvent[] = [newEvent(EFFECTS_ACTOR, request, event)]
  if (name === 'door_code' && ctx.deps.channels.contractor.channel === 'web') {
    const entrance:SecretRef = {...secret,name:'building_code'}
    if (security.secrets.resolve(entrance,secretInstant(ctx.now(),reservation.checkIn))) {
      results.push(newEvent(EFFECTS_ACTOR, {...request,effectId:ctx.deps.ids.next('effect'),
        content:{kind:'secret',secret:entrance,template:'access_code'}}, event))
    }
  }
  return [...results, completed(event, true, 'delivery_requested')]
}

// ---------------------------------------------------------------------------------------------------
// Late check-out and early check-in
// ---------------------------------------------------------------------------------------------------

function lateCheckout(ctx: IoContext, event: EventEnvelope<SystemActionRequested>, caseState: CaseState): NewEvent[] {
  const { directory } = ctx.deps
  const reservation = directory.getReservation(caseState.reservationId)
  if (reservation === undefined) return [completed(event, false, 'no_reservation')]
  const time = requestedTime(caseState, LATE_CHECKOUT_TIME)
  if (time === undefined) return [completed(event, false, 'requested_time_unknown')]
  const newCheckOut = atLocalTime(reservation.checkOut, time, timezoneOf(directory, caseState.buildingId))
  if (newCheckOut <= reservation.checkOut) return [completed(event, false, 'not_later')]
  const next = otherStays(ctx, reservation)
    .filter(other => other.checkIn >= reservation.checkOut)
    .sort((a, b) => a.checkIn.localeCompare(b.checkIn))[0]
  if (!gapHolds(preconditionOf(ctx, caseState, event.payload.ruleId), newCheckOut, next?.checkIn)) return [completed(event, false, 'precondition_failed')]
  const cleaning = departureCleaning(ctx, reservation)
  if (cleaning !== undefined && cleaning.status !== 'not_started') return [completed(event, false, 'cleaning_started')]
  const events: NewEvent[] = []
  // HOW_WE_WORK #1: the cleaning time moves with the check-out time, keeping the planned distance to it.
  if (cleaning !== undefined) {
    const shiftMs = Date.parse(newCheckOut) - Date.parse(reservation.checkOut)
    const scheduledAt = cleaning.scheduledAt === undefined ? newCheckOut : isoTime(new Date(Math.max(Date.parse(cleaning.scheduledAt) + shiftMs, Date.parse(newCheckOut))))
    const moved: JobUpdated = { type: 'job.updated', job: { ...cleaning, scheduledAt }, change: 'rescheduled', by: 'agent', reason: 'late_checkout_granted' }
    events.push(newEvent(EFFECTS_ACTOR, moved, event))
  }
  const stay: StayChanged = { type: 'stay.changed', reservationId: reservation.id, change: 'check_out_moved', checkOut: newCheckOut }
  return [...events, newEvent(EFFECTS_ACTOR, stay, event), completed(event, true, 'granted')]
}

/** Hours between the two instants, as the rule's precondition demands. Without a neighbouring stay it holds. */
function gapHolds(precondition: SystemPrecondition | undefined, from: IsoTime, to: IsoTime | undefined): boolean {
  if (to === undefined) return true
  const gap = hoursBetween(from, to)
  return gap >= (precondition?.hours ?? 0)
}

function earlyCheckin(ctx: IoContext, event: EventEnvelope<SystemActionRequested>, caseState: CaseState): NewEvent[] {
  const { directory } = ctx.deps
  const reservation = directory.getReservation(caseState.reservationId)
  if (reservation === undefined) return [completed(event, false, 'no_reservation')]
  const now = ctx.now()
  const time = requestedTime(caseState, EARLY_CHECKIN_TIME)
  const requested = time === undefined ? now : atLocalTime(reservation.checkIn, time, timezoneOf(directory, caseState.buildingId))
  // The guest goes in when it is granted, never before now.
  const newCheckIn = requested < now ? now : requested
  if (newCheckIn >= reservation.checkIn) return [completed(event, false, 'not_earlier')]
  const previous = otherStays(ctx, reservation)
    .filter(other => other.checkOut <= reservation.checkIn)
    .sort((a, b) => b.checkOut.localeCompare(a.checkOut))[0]
  if (previous !== undefined) {
    if (!gapHolds(preconditionOf(ctx, caseState, event.payload.ruleId), previous.checkOut, newCheckIn)) return [completed(event, false, 'precondition_failed')]
    const cleaning = departureCleaning(ctx, previous)
    if (cleaning === undefined || cleaning.status !== 'finished') return [completed(event, false, 'cleaning_not_finished')]
  }
  const stay: StayChanged = { type: 'stay.changed', reservationId: reservation.id, change: 'check_in_moved', checkIn: newCheckIn }
  return [newEvent(EFFECTS_ACTOR, stay, event), completed(event, true, 'granted')]
}

// ---------------------------------------------------------------------------------------------------

export function performSystemAction(ctx: IoContext, event: EventEnvelope<SystemActionRequested>, world: WorldState): NewEvent[] {
  const caseState = world.cases[event.payload.caseId]
  if (caseState === undefined) return [completed(event, false, 'no_reservation')]
  const done = caseState.systemActions.find(action => action.ruleId === event.payload.ruleId && action.status === 'done')
  if (done !== undefined) return []
  // The request carries the policy's verdict; nothing that was not allowed is carried out here.
  if (event.payload.policy.outcome !== 'allow' && event.payload.policy.outcome !== 'allow_clipped') return [completed(event, false, 'policy_denied')]
  switch (event.payload.action) {
    case 'resend_access_code':
      return deliverSecret(ctx, event, caseState, false)
    case 'share_wifi_credentials':
      return deliverSecret(ctx, event, caseState, true)
    case 'grant_late_checkout':
      return lateCheckout(ctx, event, caseState)
    case 'grant_early_checkin':
      return earlyCheckin(ctx, event, caseState)
    case 'send_unit_info':
      return [completed(event, true, 'sent')]
  }
}
