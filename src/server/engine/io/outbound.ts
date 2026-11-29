import { currentServiceVoucher } from '@core/compensation-request'
import { serviceBookingAllows } from '@core/service-recovery/state'
import type {
  ContractorId,
  EventEnvelope,
  IsoTime,
  LanguageTag,
  MediaId,
  NewEvent,
  OutboundContent,
  OutboundRequested,
  ReservationId,
  ResolvedOutbound,
  SecretName,
  SecretRef,
  TicketDispatched,
  TicketDispatchFailed,
  TicketId,
  UnitId,
  VerificationCompleted,
  VerificationRequested,
  WorldState,
} from '@core/contracts'
import { guestOwnsCase } from '@core/guest-access'
import { confirmedEntry } from '@core/decision/reactions/plan'
import { attempt, EFFECTS_ACTOR, errorKind, newEvent, type IoContext } from './context'
import { operatingLanguageOf } from './lookup'
import { isCleanPhoto } from './photo-metadata'
import { accessCodeText, wifiText } from './texts'
import { hoursBetween } from './time'

/** A signed media link lives long enough for the messaging provider to fetch the picture. */
const MEDIA_LINK_TTL_SECONDS = 15 * 60
const MAX_QUICK_REPLIES = 3
const BRAND = 'Arbio'
/** What a guest may receive, by template. A backup code is for the team, never for a guest. */
const GUEST_SECRETS: Record<'access_code' | 'wifi', readonly SecretName[]> = {
  access_code: ['door_code', 'building_code', 'lockbox_code'],
  wifi: ['wifi_password'],
}

type FailureReason =
  | 'guest_changed'
  | 'no_address'
  | 'no_guest_phone'
  | 'unknown_ticket'
  | 'unknown_reservation'
  | 'send_failed'
  | 'no_secret'
  | 'secret_not_for_recipient'
  | 'stay_not_active'
  | 'no_channel_for_staff'
  | 'job_view_failed'
  | 'content_not_for_recipient'

function delivered(event: EventEnvelope<OutboundRequested>, providerMessageId?: string): NewEvent {
  const payload = { type: 'outbound.delivered' as const, effectId: event.payload.effectId, ...(providerMessageId === undefined ? {} : { providerMessageId }) }
  return newEvent(EFFECTS_ACTOR, payload, event)
}

function failed(event: EventEnvelope<OutboundRequested>, reason: FailureReason, retryable: boolean): NewEvent {
  return newEvent(EFFECTS_ACTOR, { type: 'outbound.failed', effectId: event.payload.effectId, reason, retryable }, event)
}

async function send(ctx: IoContext, toE164: string, content: ResolvedOutbound, fields: Record<string, string | undefined>): Promise<string | undefined> {
  const result = await attempt(ctx, 'message send', fields, () => ctx.deps.channels.contractor.send({ toE164, content }), undefined)
  return typeof result?.providerMessageId === 'string' && result.providerMessageId.length > 0 ? result.providerMessageId : undefined
}

// ---------------------------------------------------------------------------------------------------
// Contractors
// ---------------------------------------------------------------------------------------------------

export function signedMediaUrl(ctx: IoContext, mediaId: MediaId): string {
  const base = ctx.deps.config.publicBaseUrl.replace(/\/+$/, '')
  return `${base}/media/${encodeURIComponent(mediaId)}?${ctx.deps.security.tokens.signMediaAccess(mediaId, 'provider', MEDIA_LINK_TTL_SECONDS)}`
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const SECRET_NAMES: readonly SecretName[] = ['door_code', 'wifi_password', 'lockbox_code', 'backup_code', 'building_code']
const MIN_SECRET_LENGTH = 4
const REMOVED = '[…]'

/** A code is also found written in groups ("446 749", "446-749"), but not inside a longer number. */
function secretPattern(value: string): RegExp {
  if (/^\d+$/.test(value)) return new RegExp(`(?<!\\d)${[...value].join('[\\s.\\-]?')}(?!\\d)`, 'g')
  return new RegExp(escape(value), 'gi')
}

/**
 * The codes and passwords of a flat and of one stay in it, as they are valid now and at check-in. They exist
 * only inside the caller's replace loop; nothing here stores or logs them.
 */
function secretValues(ctx: IoContext, unitId: UnitId, reservationId: ReservationId | undefined, checkIn: IsoTime | undefined): string[] {
  const { secrets } = ctx.deps.security
  const now = ctx.now()
  const instants = checkIn === undefined || checkIn <= now ? [now] : [now, checkIn]
  const values = new Set<string>()
  for (const name of SECRET_NAMES) {
    for (const at of instants) {
      for (const ref of [{ unitId, name }, ...(reservationId === undefined ? [] : [{ unitId, name, reservationId }])]) {
        const value = secrets.resolve(ref, at)
        if (value !== undefined && value.length >= MIN_SECRET_LENGTH) values.add(value)
      }
    }
  }
  return [...values]
}

/**
 * A craftsman never gets a guest's phone or e-mail, nor a door code, lockbox code or wifi password, whatever
 * a view, a template or the guest's own words put into the text (a guest who types "my code 446749 does not
 * work" has that sentence in the problem line of the job card). Only these known values are removed: the
 * full reservation redactor would also take the address and the phone numbers the craftsman needs.
 */
export function withoutGuestContacts(text: string, world: WorldState, ticketId: TicketId, ctx: IoContext): string {
  const { directory } = ctx.deps
  let result = text
  const ticket = world.tickets[ticketId]
  const caseIds = ticket?.caseIds ?? []
  const stays: { unitId: UnitId; reservationId?: ReservationId; checkIn?: IsoTime }[] = []
  if (ticket !== undefined && ticket.scope.level !== 'building') stays.push({ unitId: ticket.scope.unitId })
  for (const caseId of caseIds) {
    const caseState = world.cases[caseId]
    const reservationId = caseState?.reservationId
    const reservation = reservationId === undefined ? undefined : directory.getReservation(reservationId)
    const guest = reservation === undefined ? undefined : directory.getGuest(reservation.guestId)
    for (const contact of [guest?.phoneE164, guest?.phoneE164?.replace(/^\+/, ''), guest?.email]) {
      if (contact !== undefined && contact.length >= 5) result = result.replace(new RegExp(escape(contact), 'gi'), REMOVED)
    }
    if (caseState !== undefined) stays.push({ unitId: caseState.unitId, reservationId: caseState.reservationId, ...(reservation?.checkIn === undefined ? {} : { checkIn: reservation.checkIn }) })
  }
  for (const stay of stays) {
    try {
      for (const value of secretValues(ctx, stay.unitId, stay.reservationId, stay.checkIn)) result = result.replace(secretPattern(value), REMOVED)
    } catch (error) {
      ctx.deps.logger.warn('engine io: secrets could not be checked for a craftsman text', { ticketId, error: errorKind(error) })
    }
  }
  return result
}

/**
 * The first photo that may go to a craftsman. The link on the job card serves the stored file as it is, so a
 * photo of a guest, a craftsman or a live session is only handed out if it carries no camera metadata (position,
 * device, capture time): uploads are stored cleaned, but a HEIC file or one stored before that is not. The
 * company's own reference pictures go out as they are.
 */
async function firstStoredMedia(ctx: IoContext, mediaIds: MediaId[]): Promise<MediaId | undefined> {
  for (const mediaId of mediaIds) {
    const meta = await ctx.deps.media.getMeta(mediaId).catch(() => undefined)
    if (meta === undefined || meta.kind !== 'photo') continue
    if (meta.origin === 'reference') return mediaId
    const bytes = await ctx.deps.media.read(mediaId).catch(() => undefined)
    if (bytes !== undefined && isCleanPhoto(bytes, meta.mime)) return mediaId
  }
  return undefined
}

function quickRepliesOf(primary: { id: string; label: string }[], fallback: { id: string; label: string }[]): { id: string; label: string }[] {
  const chosen = primary.length > 0 ? primary : fallback
  return chosen.filter(reply => reply.id.length > 0 && reply.label.length > 0).slice(0, MAX_QUICK_REPLIES)
}

async function renderJobCard(
  ctx: IoContext,
  content: Extract<OutboundContent, { kind: 'job_card' }>,
  world: WorldState,
): Promise<ResolvedOutbound | 'unknown_ticket' | 'job_view_failed'> {
  const { deps } = ctx
  const ticket = world.tickets[content.ticketId]
  if (ticket === undefined) return 'unknown_ticket'
  const language: LanguageTag = operatingLanguageOf(deps.directory, ticket.scope.buildingId)
  let view: ReturnType<typeof deps.core.visibility.contractorJob>
  try {
    view = deps.core.visibility.contractorJob(world, content.ticketId, { directory: deps.directory, playbooks: deps.playbooks, policyRules: deps.policyRules, clock: deps.clock }, language)
  } catch (error) {
    deps.logger.warn('engine io: job view failed', { ticketId: content.ticketId, error: errorKind(error) })
    return 'job_view_failed'
  }
  const text = withoutGuestContacts(view.messageText.trim().length > 0 ? view.messageText : content.text, world, content.ticketId, ctx)
  const quickReplies = quickRepliesOf(view.quickReplies, content.quickReplies)
  const image = await firstStoredMedia(ctx, [...view.mediaIds, ...content.mediaIds])
  const imageUrl = image === undefined ? undefined : signedMediaUrl(ctx, image)
  if (quickReplies.length === 0) return imageUrl === undefined ? { kind: 'text', text } : { kind: 'image', imageUrl, caption: text }
  return { kind: 'interactive', text, quickReplies, ...(imageUrl === undefined ? {} : { imageUrl }) }
}

function dispatchOutcome(event: EventEnvelope<OutboundRequested>, ticketId: TicketId, contractorId: ContractorId, providerMessageId: string | undefined, reason: FailureReason): NewEvent[] {
  if (providerMessageId !== undefined) {
    const dispatched: TicketDispatched = { type: 'ticket.dispatched', ticketId, contractorId, channelMessageId: providerMessageId }
    return [delivered(event, providerMessageId), newEvent(EFFECTS_ACTOR, dispatched, event)]
  }
  const dispatchFailed: TicketDispatchFailed = { type: 'ticket.dispatch_failed', ticketId, contractorId, reason }
  return [failed(event, reason, reason === 'send_failed'), newEvent(EFFECTS_ACTOR, dispatchFailed, event)]
}

async function toContractor(ctx: IoContext, event: EventEnvelope<OutboundRequested>, contractorId: ContractorId, world: WorldState): Promise<NewEvent[]> {
  const { content } = event.payload
  const address = ctx.deps.directory.getContractor(contractorId)?.contact.addressE164
  const fields = { effectId: event.payload.effectId, contractorId }
  if (content.kind === 'job_card') {
    if (address === undefined || address.length === 0) return dispatchOutcome(event, content.ticketId, contractorId, undefined, 'no_address')
    const rendered = await renderJobCard(ctx, content, world)
    if (typeof rendered === 'string') return dispatchOutcome(event, content.ticketId, contractorId, undefined, rendered)
    return dispatchOutcome(event, content.ticketId, contractorId, await send(ctx, address, rendered, fields), 'send_failed')
  }
  if (address === undefined || address.length === 0) return [failed(event, 'no_address', false)]
  if (content.kind === 'secret') return [failed(event, 'secret_not_for_recipient', false)]
  const ticketId = content.kind === 'reminder' ? content.ticketId : event.payload.relatesTo.ticketId
  const text = ticketId === undefined ? content.text : withoutGuestContacts(content.text, world, ticketId, ctx)
  const providerMessageId = await send(ctx, address, { kind: 'text', text }, fields)
  return providerMessageId === undefined ? [failed(event, 'send_failed', true)] : [delivered(event, providerMessageId)]
}

// ---------------------------------------------------------------------------------------------------
// Guests
// ---------------------------------------------------------------------------------------------------

function guestOf(
  ctx: IoContext,
  reservationId: ReservationId,
): { phone?: string; language: LanguageTag; unitId?: string; checkIn?: IsoTime; checkOut?: string; cancelled: boolean } | undefined {
  const reservation = ctx.deps.directory.getReservation(reservationId)
  if (reservation === undefined) return undefined
  const guest = ctx.deps.directory.getGuest(reservation.guestId)
  return {
    ...(guest?.phoneE164 === undefined ? {} : { phone: guest.phoneE164 }),
    language: guest?.language ?? 'en',
    unitId: reservation.unitId,
    checkIn: reservation.checkIn,
    checkOut: reservation.checkOut,
    cancelled: reservation.status === 'cancelled',
  }
}

/** Arbio's check-in guide with the codes goes out two days before arrival; a resend never goes out earlier. */
const CODE_LEAD_HOURS = 48

/**
 * The instant a code has to work: now during the stay, check-in shortly before it. A guest who asks in the
 * morning for tonight's code gets the code that opens the door when they arrive, not "no code".
 */
export function secretInstant(now: IsoTime, checkIn: IsoTime | undefined): IsoTime {
  if (checkIn === undefined || checkIn <= now) return now
  return hoursBetween(now, checkIn) <= CODE_LEAD_HOURS ? checkIn : now
}

/** The secret value exists only inside this function and the provider call; it is never returned or logged. */
function secretText(
  ctx: IoContext,
  secret: SecretRef,
  template: 'access_code' | 'wifi',
  stay: { reservationId: ReservationId; language: LanguageTag; checkIn?: IsoTime },
): string | undefined {
  const { secrets } = ctx.deps.security
  const { reservationId, language } = stay
  const now = secretInstant(ctx.now(), stay.checkIn)
  const ref: SecretRef = { ...secret, reservationId }
  const value = secrets.resolve(ref, now)
  if (value === undefined || value.length === 0) return undefined
  if (template === 'wifi') {
    const ssid = ctx.deps.directory.getUnit(secret.unitId)?.attributes['wifi.ssid']
    return wifiText(language, value, typeof ssid === 'string' && ssid.length > 0 ? ssid : undefined)
  }
  const building = secret.name === 'door_code' ? secrets.resolve({ unitId: secret.unitId, name: 'building_code', reservationId }, now) : undefined
  return accessCodeText(language, value, building)
}

async function secretToGuest(ctx: IoContext, event: EventEnvelope<OutboundRequested>, content: Extract<OutboundContent, { kind: 'secret' }>, reservationId: ReservationId): Promise<NewEvent[]> {
  const guest = guestOf(ctx, reservationId)
  if (guest === undefined) return [failed(event, 'unknown_reservation', false)]
  const { secret } = content
  if (secret.unitId !== guest.unitId || (secret.reservationId !== undefined && secret.reservationId !== reservationId)) return [failed(event, 'secret_not_for_recipient', false)]
  if (!GUEST_SECRETS[content.template].includes(secret.name)) return [failed(event, 'secret_not_for_recipient', false)]
  if (guest.cancelled || (guest.checkOut !== undefined && guest.checkOut <= ctx.now())) return [failed(event, 'stay_not_active', false)]
  if (ctx.deps.channels.contractor.channel === 'web') {
    const value = ctx.deps.security.secrets.resolve({ ...secret, reservationId }, secretInstant(ctx.now(), guest.checkIn))
    return value ? [delivered(event, 'page:' + event.payload.effectId)] : [failed(event, 'no_secret', false)]
  }
  if (guest.phone === undefined) return [failed(event, 'no_guest_phone', false)]
  const text = secretText(ctx, secret, content.template, { reservationId, language: guest.language, ...(guest.checkIn === undefined ? {} : { checkIn: guest.checkIn }) })
  if (text === undefined) return [failed(event, 'no_secret', false)]
  const providerMessageId = await send(ctx, guest.phone, { kind: 'text', text }, { effectId: event.payload.effectId, reservationId })
  return providerMessageId === undefined ? [failed(event, 'send_failed', true)] : [delivered(event, providerMessageId)]
}

async function textToGuest(ctx: IoContext, event: EventEnvelope<OutboundRequested>, text: string, reservationId: ReservationId): Promise<NewEvent[]> {
  const phone = guestOf(ctx, reservationId)?.phone
  if (phone === undefined) return [failed(event, 'no_guest_phone', false)]
  const providerMessageId = await send(ctx, phone, { kind: 'text', text }, { effectId: event.payload.effectId, reservationId })
  return providerMessageId === undefined ? [failed(event, 'send_failed', true)] : [delivered(event, providerMessageId)]
}

// ---------------------------------------------------------------------------------------------------

export async function performOutbound(ctx: IoContext, event: EventEnvelope<OutboundRequested>, world: WorldState): Promise<NewEvent[]> {
  const effect = world.effects[event.payload.effectId]
  if (effect !== undefined && effect.status === 'delivered') return []
  const { to, content, channel, relatesTo } = event.payload
  if (to.kind === 'guest' && relatesTo.caseId && !guestOwnsCase(world.cases[relatesTo.caseId],ctx.deps.directory.getReservation(to.reservationId))) {
    return [failed(event,'guest_changed',false)]
  }
  const onPage = ctx.deps.channels.contractor.channel === 'web'
  if (to.kind === 'contractor' && onPage) {
    if (!ctx.deps.directory.getContractor(to.contractorId)) return [failed(event, 'no_address', false)]
    if (content.kind === 'secret') return [failed(event, 'secret_not_for_recipient', false)]
    if (content.kind !== 'job_card') return [delivered(event)]
    const ticket = world.tickets[content.ticketId]
    if (!ticket || ticket.contractorId !== to.contractorId) return dispatchOutcome(event, content.ticketId, to.contractorId, undefined, 'unknown_ticket')
    return dispatchOutcome(event, ticket.id, to.contractorId, 'page:' + event.payload.effectId, 'send_failed')
  }
  if (content.kind === 'secret') {
    return to.kind === 'guest' ? secretToGuest(ctx, event, content, to.reservationId) : [failed(event, 'secret_not_for_recipient', false)]
  }
  // A guest only ever gets plain text: a job card or a reminder is internal and written for a craftsman.
  if (to.kind === 'guest' && content.kind !== 'text') return [failed(event, 'content_not_for_recipient', false)]
  // The web client reads the conversation from the event log: the message is there already.
  if (channel === 'web' && to.kind !== 'contractor') return [delivered(event)]
  if (to.kind === 'contractor') return toContractor(ctx, event, to.contractorId, world)
  if (to.kind === 'guest') return textToGuest(ctx, event, content.text, to.reservationId)
  return [failed(event, 'no_channel_for_staff', false)]
}

// ---------------------------------------------------------------------------------------------------
// One-time codes
// ---------------------------------------------------------------------------------------------------

export async function performVerification(ctx: IoContext, event: EventEnvelope<VerificationRequested>, world: WorldState): Promise<NewEvent[]> {
  const { deps } = ctx
  const { caseId, purpose, effectId } = event.payload
  const caseState = world.cases[caseId]
  const guest = caseState === undefined ? undefined : guestOf(ctx, caseState.reservationId)
  const fail = (): NewEvent[] => {
    // A failed replacement must not leave the old code usable from another guest channel.
    deps.verificationRequests.clear(caseId, purpose)
    const payload: VerificationCompleted = { type: 'verification.completed', caseId, purpose, ok: false, attempts: 0 }
    return [newEvent(EFFECTS_ACTOR, payload, event)]
  }
  const phone = caseState && deps.verificationRecipient
    ? deps.verificationRecipient(caseState.reservationId)
    : guest?.phone
  if (!phone || !guest || !caseState || !guestOwnsCase(caseState,deps.directory.getReservation(caseState.reservationId))) return fail()
  const voucher = purpose === 'accept_compensation' && currentServiceVoucher(caseState, 'accepted')
  const voucherAuthorized = () => serviceBookingAllows(caseState, deps.directory.getReservation(caseState.reservationId))
  if (voucher && !voucherAuthorized()) return fail()
  const entry = purpose === 'entry_consent' ? confirmedEntry(caseState, ctx.now()) : undefined
  if (purpose === 'entry_consent' && (!entry || entry.confirmationId !== event.causedBy)) return fail()
  // A code by e-mail would need the guest's address; the port only takes a phone number, so it goes by SMS.
  const channel = event.payload.channel === 'email' ? 'sms' : event.payload.channel
  const started = await attempt(ctx, 'verification start', { caseId, purpose }, () => deps.channels.verification.start({ toE164: phone, channel, locale: caseState?.language ?? guest.language, brand: BRAND }), undefined)
  if (started === undefined || typeof started.requestId !== 'string' || started.requestId.length === 0) return fail()
  if (voucher && !voucherAuthorized()) {
    await attempt(ctx, 'verification cancel', { caseId, purpose }, () => deps.channels.verification.cancel(started.requestId), undefined)
    return fail()
  }
  if (!deps.verificationRequests.save({ caseId, purpose, requestId: started.requestId, createdAt: ctx.now(), recipient: phone, requestEventId: event.id, entryConfirmationId: entry?.confirmationId })) return fail()
  return [newEvent(EFFECTS_ACTOR, { type: 'outbound.delivered', effectId }, event)]
}
