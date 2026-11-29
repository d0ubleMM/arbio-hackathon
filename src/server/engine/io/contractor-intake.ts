import { createHash } from 'node:crypto'
import { reviewCleaningSchedule } from '../../crew/cleaning-schedule'
import type {
  AvailabilityEnquiry,
  CaseState,
  ChannelMediaRef,
  Contractor,
  ContractorInterpretation,
  ContractorMessageReceived,
  ContractorOutcome,
  InboundChannelMessage,
  MediaId,
  MediaKind,
  MessageId,
  Money,
  NewEvent,
  PolicyVerdict,
  QuestionAsked,
  ReservationId,
  TicketId,
  TicketState,
  TicketStatus,
  TimeWindow,
  WorkReportDetails,
  WorldState,
} from '@core/contracts'
import { attempt, newEvent, PERCEPTION_ACTOR, type IoContext } from './context'
import { flag } from './flags'
import { transcribeRecording } from './guest-media'
import { attributeVocabulary, operatingLanguageOf, timezoneOf } from './lookup'
import { PhotoPreparationBusy } from './photo-capacity'
import { prepareStoredPhoto } from './photo-metadata'
import { redactOutside, staysOfCases } from './redact'
import { contractorCostQuestionText, contractorQuestionText, lateDeclineQuestionText } from './texts'
import { localNow } from './time'
import { checkIso, checkMoney, checkTeam, checkWindow, clamp01, cleanText, oneOf } from './validate'

/**
 * Craftsmen answer on WhatsApp in their own words, by button, voice note or narrated video. This turns each
 * message into events: who sent it, which ticket it concerns, and what it means for the ticket.
 */

const MIN_CONFIDENCE = 0.5
const OUTCOMES: readonly ContractorOutcome[] = ['done', 'partial', 'needs_part', 'wrong_team', 'no_access', 'not_done']
const INTENTS: readonly ContractorInterpretation['intent'][] = ['accept', 'decline', 'schedule', 'report', 'question', 'other']
const MEDIA_KIND: Record<ChannelMediaRef['kind'], MediaKind | undefined> = { image: 'photo', audio: 'audio', video: 'video', file: undefined }
const MAX_LEARNED = 10
const PROCESSED_MEMORY = 2_000
const READ_PAGE = 1_000
/**
 * How much of a craftsman's voice note or narrated video is heard. Longer than a guest's clip (a report can
 * take a while), but bounded: without a limit a two-hour note is decoded in full inside the engine's queue.
 */
export const CONTRACTOR_RECORDING_SECONDS = 180
/** A stranger's number is flagged once per hour, and all strangers together a few times per minute. */
const UNKNOWN_SENDER_QUIET_MS = 60 * 60_000
const UNKNOWN_SENDER_WINDOW_MS = 60_000
const UNKNOWN_SENDER_PER_WINDOW = 5
const UNKNOWN_SENDER_MEMORY = 1_000
/** A job can be handed back while it is offered or accepted and nobody has started on it. */
const DECLINABLE: readonly TicketStatus[] = ['open', 'dispatching', 'dispatched', 'accepted', 'scheduled']

interface Intake {
  message: InboundChannelMessage
  contractor: Contractor
  messageId: MessageId
  ticket: TicketState | undefined
  text: string
  mediaIds: MediaId[]
}

function contractorActor(contractor: Contractor): { kind: 'contractor'; contractorId: Contractor['id'] } {
  return { kind: 'contractor', contractorId: contractor.id }
}

// ---------------------------------------------------------------------------------------------------
// Which ticket
// ---------------------------------------------------------------------------------------------------

type ButtonVerb = 'accept' | 'decline' | 'done'
const BUTTON_VERBS: readonly ButtonVerb[] = ['accept', 'decline', 'done']

/** The job card's buttons: accept:<ticketId> and decline:<ticketId>, and done:<ticketId> once accepted. */
function quickReply(message: InboundChannelMessage): { verb: ButtonVerb; ticketId: string } | undefined {
  const match = /^(accept|decline|done):(.+)$/.exec(message.quickReplyId ?? '')
  const verb = oneOf(match?.[1], BUTTON_VERBS)
  if (match === null || verb === undefined) return undefined
  return { verb, ticketId: match[2] ?? '' }
}

function openTicketsOf(world: WorldState, contractor: Contractor): TicketState[] {
  return Object.values(world.tickets).filter(ticket => ticket.contractorId === contractor.id && ticket.status !== 'closed')
}

/**
 * The job a quoted message of ours belongs to: its job card, or a reminder or note that was sent about it.
 * Only this craftsman's own jobs count.
 */
function quotedTicket(world: WorldState, own: TicketState[], quoted: string): TicketState | undefined {
  const byCard = own.find(candidate => candidate.channelMessageIds.includes(quoted))
  if (byCard !== undefined) return byCard
  const effect = Object.values(world.effects).find(candidate => candidate.providerMessageId === quoted)
  if (effect === undefined) return undefined
  const { content, relatesTo } = effect.request
  const ticketId = content.kind === 'job_card' || content.kind === 'reminder' ? content.ticketId : relatesTo.ticketId
  return own.find(candidate => candidate.id === ticketId)
}

/**
 * Which job a message is about. Only an unambiguous reference counts: the button of a job card, a quoted
 * message of ours that belongs to one of this craftsman's jobs, or, when nothing is quoted, his only open job.
 * A quote that matches none of his jobs and free text while he holds several jobs are not pinned on a job:
 * the reply ("erledigt") would report the wrong one done. Those go to the back office as a question.
 */
export function mapToTicket(world: WorldState, contractor: Contractor, message: InboundChannelMessage): { ticket: TicketState | undefined; viaButton: boolean } {
  const button = quickReply(message)
  const own = openTicketsOf(world, contractor)
  if (message.contractorId !== undefined) {
    return { ticket: own.find(candidate => candidate.id === message.ticketId), viaButton: false }
  }
  if (button !== undefined) {
    const ticket = own.find(candidate => candidate.id === button.ticketId)
    // A button names its ticket. If that ticket is not (or no longer) this craftsman's, the tap must not
    // fall through to another of their tickets: the button label ("Annehmen") would accept the wrong job.
    return ticket === undefined ? { ticket: undefined, viaButton: false } : { ticket, viaButton: true }
  }
  const quoted = message.replyToProviderMessageId
  if (quoted !== undefined) return { ticket: quotedTicket(world, own, quoted), viaButton: false }
  return { ticket: own.length === 1 ? own[0] : undefined, viaButton: false }
}

// ---------------------------------------------------------------------------------------------------
// Media and voice
// ---------------------------------------------------------------------------------------------------

async function downloadMedia(ctx: IoContext, message: InboundChannelMessage, ticket: TicketState | undefined): Promise<{ mediaId: MediaId; kind: MediaKind; bytes: Uint8Array; mime: string } | undefined> {
  const ref = message.media
  const kind = ref === undefined ? undefined : MEDIA_KIND[ref.kind]
  if (ref === undefined || kind === undefined) return undefined
  const fields = { providerMessageId: message.providerMessageId }
  const download = await attempt(ctx, 'contractor media download', fields, () => ctx.deps.channels.contractor.downloadMedia(ref), undefined)
  if (download === undefined) return undefined
  const checked = ctx.deps.security.uploadValidator.validate({ bytes: download.bytes, declaredMime: download.mime, kind })
  if (!checked.ok) {
    ctx.deps.logger.warn('engine io: contractor media refused', { ...fields, reason: checked.reason })
    return undefined
  }
  const caseId = ticket?.caseIds[0]
  // A proof photo is shown to the guest and the back office: position, device and capture time stay out.
  const prepared = kind === 'photo' ? await prepareStoredPhoto(download.bytes, checked.mime) : {bytes:download.bytes, mime:checked.mime}
  if (!prepared) return undefined
  const {bytes, mime} = prepared
  const stored = await attempt(
    ctx,
    'contractor media store',
    fields,
    () => ctx.deps.media.put({ bytes, mime, kind, origin: 'contractor', capturedLive: false, ...(caseId === undefined ? {} : { caseId }) }),
    undefined,
  )
  return stored === undefined ? undefined : { mediaId: stored.id, kind, bytes, mime }
}

function awaitsAcceptance(ticket: TicketState): boolean {
  return ticket.status === 'dispatched' || ticket.status === 'dispatching' || ticket.status === 'declined' || ticket.status === 'open'
}

// ---------------------------------------------------------------------------------------------------
// Interpretation
// ---------------------------------------------------------------------------------------------------

function checkDetails(raw: unknown, vocabulary: ReadonlySet<string>, mediaIds: MediaId[]): WorkReportDetails {
  const details: WorkReportDetails = {}
  if (typeof raw !== 'object' || raw === null) return mediaIds.length === 0 ? details : { proofMediaIds: mediaIds }
  const text = (name: string, max = 240) => cleanText(Reflect.get(raw, name), max)
  const cause = text('cause')
  const workDone = text('workDone')
  const partNeeded = text('partNeeded', 120)
  const note = text('note')
  const followUpWindow = checkWindow(Reflect.get(raw, 'followUpWindow'))
  const otherTeam = checkTeam(Reflect.get(raw, 'otherTeam'))
  const costEstimate = checkMoney(Reflect.get(raw, 'costEstimate'))
  const learnedRaw: unknown = Reflect.get(raw, 'learned')
  const learned = (Array.isArray(learnedRaw) ? learnedRaw : [])
    .map(entry => {
      if (typeof entry !== 'object' || entry === null) return undefined
      const attributeKey: unknown = Reflect.get(entry, 'attributeKey')
      const value = cleanText(Reflect.get(entry, 'value'), 120)
      return typeof attributeKey === 'string' && vocabulary.has(attributeKey) && value !== undefined ? { attributeKey, value } : undefined
    })
    .filter((entry): entry is { attributeKey: string; value: string } => entry !== undefined)
    .slice(0, MAX_LEARNED)
  return {
    ...(cause === undefined ? {} : { cause }),
    ...(workDone === undefined ? {} : { workDone }),
    ...(partNeeded === undefined ? {} : { partNeeded }),
    ...(followUpWindow === undefined ? {} : { followUpWindow }),
    ...(otherTeam === undefined ? {} : { otherTeam }),
    ...(costEstimate === undefined ? {} : { costEstimate }),
    ...(note === undefined ? {} : { note }),
    ...(learned.length === 0 ? {} : { learned }),
    // Proof is what this message carried, never ids a model names.
    ...(mediaIds.length === 0 ? {} : { proofMediaIds: mediaIds }),
  }
}

function questionForPerson(ctx: IoContext, intake: Intake, photoBusy = false): NewEvent<QuestionAsked> {
  const { deps } = ctx
  const { ticket, contractor } = intake
  const buildingId = ticket?.scope.buildingId ?? (contractor.serviceBuildingIds === 'all' ? undefined : contractor.serviceBuildingIds[0])
  const language = operatingLanguageOf(deps.directory, buildingId)
  const { text, why } = photoBusy
    ? language.startsWith('de')
      ? { text:'Bitte das Technikerfoto erneut anfordern.', why:'Die Bildverarbeitung war ausgelastet. Der Abschlussbeleg fehlt.' }
      : { text:'Please ask the technician to resend the photo.', why:'Image processing was busy. Proof of completion is still missing.' }
    : contractorQuestionText(language, { name: contractor.name, ...(ticket === undefined ? {} : { title: ticket.title }) })
  const scopeHint = buildingId === undefined ? ({ level: 'global' } as const) : ({ level: 'building', buildingId } as const)
  const payload: QuestionAsked = {
    type: 'question.asked',
    questionId: deps.ids.next('question'),
    caseIds: ticket?.caseIds ?? [],
    ...(ticket === undefined ? {} : { ticketId: ticket.id }),
    kind: 'other',
    subject: { kind: 'free' },
    team: 'local_ops',
    urgency: 'next_shift',
    text,
    why,
    bundleKey: deps.core.knowledge.bundleKey({ kind: 'other', topic: `contractor_message:${intake.messageId}`, scope: scopeHint }),
    scopeHint,
  }
  return newEvent(PERCEPTION_ACTOR, payload)
}

function openQuestion(world: WorldState, bundleKey: string): boolean {
  return Object.values(world.questions).some(question => question.status === 'open' && question.bundleKey === bundleKey)
}

function scopeHintOf(ticket: TicketState): QuestionAsked['scopeHint'] {
  return { level: 'building', buildingId: ticket.scope.buildingId }
}

/**
 * A decline for a job that is already under way or reported done. The job stays where it is (unassigning it
 * would offer finished work to the next craftsman); the back office reads the message. Asked once per job.
 */
function lateDeclineQuestion(ctx: IoContext, intake: Intake, ticket: TicketState, world: WorldState): NewEvent[] {
  const { deps } = ctx
  const scopeHint = scopeHintOf(ticket)
  const bundleKey = deps.core.knowledge.bundleKey({ kind: 'other', topic: `contractor_late_decline:${ticket.id}`, scope: scopeHint })
  if (openQuestion(world, bundleKey)) return []
  const language = operatingLanguageOf(deps.directory, ticket.scope.buildingId)
  const { text, why } = lateDeclineQuestionText(language, { name: intake.contractor.name, title: ticket.title })
  const payload: QuestionAsked = {
    type: 'question.asked',
    questionId: deps.ids.next('question'),
    caseIds: ticket.caseIds,
    ticketId: ticket.id,
    kind: 'other',
    subject: { kind: 'free' },
    team: 'local_ops',
    urgency: 'next_shift',
    text,
    why,
    bundleKey,
    scopeHint,
  }
  return [newEvent(PERCEPTION_ACTOR, payload)]
}

// ---------------------------------------------------------------------------------------------------
// Costs named in a reply
// ---------------------------------------------------------------------------------------------------

function primaryCase(world: WorldState, ticket: TicketState): CaseState | undefined {
  const linked = ticket.caseIds.map(caseId => world.cases[caseId]).filter((state): state is CaseState => state !== undefined)
  return linked.find(state => state.status !== 'resolved') ?? linked[0]
}

/** The policy's word on a cost a craftsman named. undefined: no case or stay to judge it by, or the policy failed. */
function costVerdict(ctx: IoContext, ticket: TicketState, amount: Money, world: WorldState): PolicyVerdict | undefined {
  const { deps } = ctx
  const caseState = primaryCase(world, ticket)
  const reservation = caseState === undefined ? undefined : deps.directory.getReservation(caseState.reservationId)
  if (caseState === undefined || reservation === undefined) return undefined
  try {
    return deps.core.policy.evaluate({ subject: { kind: 'contractor_cost', ticketId: ticket.id, amount }, case: caseState, reservation, world, rules: deps.policyRules, now: ctx.now() })
  } catch (error) {
    deps.logger.warn('engine io: cost policy failed', { ticketId: ticket.id, error: error instanceof Error ? error.name : 'unknown' })
    return undefined
  }
}

/** The back office already approved at least this amount for this craftsman on this job. */
function costApproved(world: WorldState, ticket: TicketState, contractor: Contractor, amount: Money): boolean {
  return Object.values(world.questions).some(question => {
    const { subject, answer } = question
    if (subject.kind !== 'contractor_cost' || subject.ticketId !== ticket.id || subject.contractorId !== contractor.id) return false
    if (question.status !== 'answered' || answer?.decision !== 'approve') return false
    const approved = answer.amount ?? question.amount
    return approved !== undefined && approved.currency === amount.currency && approved.amountMinor >= amount.amountMinor
  })
}

/**
 * A cost or surcharge named together with an acceptance or a visit time. Money is decided by the policy and,
 * above its limit, by the back office (security rule 6), never by the reply itself: 'book' only when the
 * amount is within the limit or was approved; otherwise the reply is not booked and becomes a question.
 */
function costGate(ctx: IoContext, intake: Intake, ticket: TicketState, amount: Money, window: TimeWindow | undefined, world: WorldState): 'book' | NewEvent[] {
  const { deps } = ctx
  const { contractor } = intake
  if (costApproved(world, ticket, contractor, amount)) return 'book'
  const verdict = costVerdict(ctx, ticket, amount, world)
  if (verdict?.outcome === 'allow') return 'book'
  // No verdict (a job without a case or stay) or a refusal: a person decides.
  if (verdict?.outcome !== 'needs_staff_approval') return [questionForPerson(ctx, intake)]
  const scopeHint = scopeHintOf(ticket)
  const topic = `contractor_cost_reply:${ticket.id}:${contractor.id}:${amount.amountMinor}${amount.currency}`
  const bundleKey = deps.core.knowledge.bundleKey({ kind: 'approval', topic, scope: scopeHint })
  // The same amount named again while the question is open: nothing new to ask, and still nothing booked.
  if (openQuestion(world, bundleKey)) return []
  const language = operatingLanguageOf(deps.directory, ticket.scope.buildingId)
  const timezone = timezoneOf(deps.directory, ticket.scope.buildingId)
  const words = contractorCostQuestionText(language, { name: contractor.name, title: ticket.title, amount, timezone, ...(window === undefined ? {} : { window }) })
  const rules = verdict.ruleIds.map(ruleId => deps.core.policy.describeRule(ruleId, language)).filter(label => label.length > 0)
  const payload: QuestionAsked = {
    type: 'question.asked',
    questionId: deps.ids.next('question'),
    caseIds: ticket.caseIds,
    ticketId: ticket.id,
    kind: 'approval',
    subject: { kind: 'contractor_cost', ticketId: ticket.id, contractorId: contractor.id },
    team: verdict.approverTeam ?? checkTeam(deps.policyRules.contractor.approvalTeam) ?? 'local_ops',
    urgency: ticket.priority === 'emergency' || ticket.priority === 'high' ? 'now' : 'next_shift',
    text: words.text,
    why: rules.length === 0 ? words.why : `${words.why} (${rules.join('; ')})`,
    options: words.options,
    bundleKey,
    amount,
    scopeHint,
  }
  return [newEvent(PERCEPTION_ACTOR, payload)]
}

/**
 * The stays whose guests a reply may name: the ticket's own and those behind all of its cases. A building
 * ticket links the cases of several guests; the text is cleared of every one of them.
 */
function staysOf(ticket: TicketState, world: WorldState): ReservationId[] {
  const linked = staysOfCases(world, ticket.caseIds)
  return ticket.scope.level === 'reservation' ? [ticket.scope.reservationId, ...linked] : linked
}

async function interpret(ctx: IoContext, intake: Intake, ticket: TicketState, world: WorldState): Promise<ContractorInterpretation | undefined> {
  const { deps } = ctx
  const timezone = timezoneOf(deps.directory, ticket.scope.buildingId)
  const unitId = ticket.scope.level === 'building' ? undefined : ticket.scope.unitId
  const stays = staysOf(ticket, world)
  const redact = (raw: string) => redactOutside(raw, { directory: deps.directory, redactor: deps.security.redactor }, stays)
  const text = redact(intake.text)
  // A title can carry a person's name ("Passed on by <cleaner>: ..."): it goes to the model redacted as well.
  const title = redact(ticket.title)
  // The provider's timestamp is outside input: an unreadable one falls back to our clock.
  const nowLocal = localNow(checkIso(intake.message.at) ?? ctx.now(), timezone)
  return attempt(
    ctx,
    'contractor interpretation',
    { ticketId: ticket.id, contractorId: intake.contractor.id },
    () =>
      deps.models.perception.interpretContractorMessage({
        text,
        ticket: { title, team: ticket.team, status: ticket.status },
        nowLocal,
        timezone,
        attributeKeys: attributeVocabulary(deps.directory, deps.playbooks, unitId),
        language: operatingLanguageOf(deps.directory, ticket.scope.buildingId),
      }),
    undefined,
  )
}

function ticketEvents(ctx: IoContext, intake: Intake, ticket: TicketState, result: ContractorInterpretation, world: WorldState): NewEvent[] {
  const actor = contractorActor(intake.contractor)
  const contractorId = intake.contractor.id
  const ticketId: TicketId = ticket.id
  const intent = oneOf(result.intent, INTENTS) ?? 'other'
  const vocabulary = new Set(attributeVocabulary(ctx.deps.directory, ctx.deps.playbooks, ticket.scope.level === 'building' ? undefined : ticket.scope.unitId))
  const details = checkDetails(result.details, vocabulary, intake.mediaIds)
  const confidence = clamp01(result.confidence)
  const notYetAccepted = awaitsAcceptance(ticket)
  switch (intent) {
    case 'accept': {
      const gate = details.costEstimate === undefined ? 'book' : costGate(ctx, intake, ticket, details.costEstimate, undefined, world)
      if (gate !== 'book') return gate
      return notYetAccepted ? [newEvent(actor, { type: 'ticket.accepted', ticketId, contractorId })] : []
    }
    case 'decline': {
      if (!DECLINABLE.includes(ticket.status)) return lateDeclineQuestion(ctx, intake, ticket, world)
      const reason = details.note ?? details.cause
      return [newEvent(actor, { type: 'ticket.declined', ticketId, contractorId, ...(reason === undefined ? {} : { reason }) })]
    }
    case 'schedule': {
      const window = checkWindow(result.window)
      // A visit that would already be over is a misread day ("Thursday" taken as last Thursday).
      if (window === undefined || window.to <= (checkIso(intake.message.at) ?? ctx.now())) return [questionForPerson(ctx, intake)]
      const review = reviewCleaningSchedule(world, ticket, ctx.deps.clock.now(), window, ctx.deps.ids)
      if (!review.allowed) return review.events
      const gate = details.costEstimate === undefined ? 'book' : costGate(ctx, intake, ticket, details.costEstimate, window, world)
      if (gate !== 'book') return gate
      const accepted = notYetAccepted ? [newEvent(actor, { type: 'ticket.accepted' as const, ticketId, contractorId })] : []
      return [...accepted, ...review.events, newEvent(actor, { type: 'ticket.scheduled', ticketId, window, source: 'contractor' })]
    }
    case 'report': {
      const outcome = oneOf(result.outcome, OUTCOMES)
      if (outcome === undefined) return [questionForPerson(ctx, intake)]
      const review = details.followUpWindow && reviewCleaningSchedule(world, ticket, ctx.deps.clock.now(), details.followUpWindow, ctx.deps.ids)
      // Keep the crew's report even when the proposed return visit still needs the guest's agreement.
      if (review && !review.allowed) delete details.followUpWindow
      const report = { type: 'ticket.work_reported' as const, ticketId, contractorId, outcome, details, sourceMessageId: intake.messageId, confidence, ...(intake.message.crewAction ? {} : { model: ctx.deps.models.perception.ref }) }
      return [newEvent(actor, report), ...(review?.events ?? [])]
    }
    case 'question':
    case 'other':
      return [questionForPerson(ctx, intake)]
  }
}

// ---------------------------------------------------------------------------------------------------

/**
 * A quote never grants job access. An unthreaded phone reply can answer an enquiry only if the sender
 * has exactly one open enquiry and no assigned jobs. The portal and quoted replies must match exactly.
 */
function enquiryForReply(world: WorldState, contractor: Contractor, message: InboundChannelMessage): AvailabilityEnquiry | undefined {
  if (message.quickReplyId || message.crewAction || message.media || message.crewVideoId || !message.text?.trim()) return undefined
  const explicit = message.availabilityReplyTo
  if (message.contractorId && !explicit) return undefined
  if (!explicit && !message.replyToProviderMessageId && openTicketsOf(world, contractor).length) return undefined
  const candidates = Object.values(world.effects).flatMap(effect => {
    const { purpose, to, relatesTo } = effect.request
    if (purpose !== 'availability_enquiry' || effect.status !== 'delivered' || to.kind !== 'contractor' || to.contractorId !== contractor.id) return []
    if (explicit && (effect.request.channel !== 'web' || effect.request.content.kind !== 'text')) return []
    if ((explicit && effect.id !== explicit) || (message.replyToProviderMessageId && effect.providerMessageId !== message.replyToProviderMessageId)) return []
    const ticket = relatesTo.ticketId && world.tickets[relatesTo.ticketId]
    if (!ticket || ticket.contractorId || ticket.mergedInto || !['open', 'declined'].includes(ticket.status)) return []
    if (message.ticketId && message.ticketId !== ticket.id) return []
    return [{ effectId: effect.id, ticketId: ticket.id, contractorId: contractor.id }]
  })
  return candidates.length === 1 ? candidates[0] : undefined
}

async function intakeOne(ctx: IoContext, message: InboundChannelMessage, world: WorldState, strangers: StrangerThrottle): Promise<NewEvent[]> {
  const { deps } = ctx
  const contractor = message.contractorId ? deps.directory.getContractor(message.contractorId) : deps.directory.findContractorByAddress(message.fromE164)
  if (contractor === undefined) return strangers.mayFlag(message.fromE164) ? [flag('unknown_sender', 'contractor_channel', undefined)] : []
  const enquiry = enquiryForReply(world, contractor, message)
  if (enquiry) {
    const actor = contractorActor(contractor)
    const messageId = deps.ids.next('message')
    const text = (message.text ?? '').trim().slice(0, 4000)
    return [
      newEvent(actor, { type: 'contractor.message_received', messageId, contractorId: contractor.id, ticketId: enquiry.ticketId,
        text, wasVoice: false, mediaIds: [], channelMessageId: message.providerMessageId }),
      newEvent(actor, { type: 'external.message_received', messageId, availabilityEnquiry: enquiry,
        party: { name: contractor.name, role: 'technician', partyId: contractor.id }, channel: message.contractorId ? 'web' : 'other',
        text, relatesTo: { ticketId: enquiry.ticketId }, mediaIds: [] }),
    ]
  }
  if (message.availabilityReplyTo) return []
  const { ticket, viaButton } = mapToTicket(world, contractor, message)
  const action = message.crewAction
  if (message.contractorId && (!ticket || !action || message.media || message.quickReplyId)) return []
  if (action && ticket) {
    const offered = ['dispatched','dispatching'].includes(ticket.status)
    const accepted = ['accepted','scheduled','awaiting_follow_up'].includes(ticket.status)
    if (!((offered && (action.kind === 'accept' || action.kind === 'decline')) ||
          (accepted && (action.kind === 'schedule' || action.kind === 'report')))) return []
  }
  if (message.crewVideoId && (!message.contractorId || action?.kind !== 'report' || ticket?.caseIds.length !== 1)) return []
  let photoBusy = false
  const media = await downloadMedia(ctx, message, ticket).catch(error => {
    if (!(error instanceof PhotoPreparationBusy)) throw error
    photoBusy = true
    return undefined
  })
  const language = operatingLanguageOf(deps.directory, ticket?.scope.buildingId)
  const transcript =
    media !== undefined && (media.kind === 'audio' || media.kind === 'video')
      ? await transcribeRecording(
          ctx,
          { bytes: media.bytes, mime: media.mime, kind: media.kind, languageHint: language, maxSeconds: CONTRACTOR_RECORDING_SECONDS },
          { providerMessageId: message.providerMessageId },
        )
      : undefined
  const text = [message.text?.trim(), transcript].filter((part): part is string => part !== undefined && part.length > 0).join('\n')
  const intake: Intake = { message, contractor, messageId: deps.ids.next('message'), ticket, text, mediaIds: message.crewVideoId ? [message.crewVideoId] : media === undefined ? [] : [media.mediaId] }
  const received: ContractorMessageReceived = {
    type: 'contractor.message_received',
    contractorId: contractor.id,
    messageId: intake.messageId,
    ...(ticket === undefined ? {} : { ticketId: ticket.id }),
    text,
    wasVoice: transcript !== undefined && (message.text === undefined || message.text.trim().length === 0),
    mediaIds: intake.mediaIds,
    channelMessageId: message.providerMessageId,
    ...(message.replyToProviderMessageId === undefined ? {} : { replyToChannelMessageId: message.replyToProviderMessageId }),
    ...(message.quickReplyId === undefined ? {} : { quickReplyId: message.quickReplyId }),
  }
  const events = photoBusy ? [questionForPerson(ctx, intake, true)] : await meaning(ctx, intake, viaButton, world)
  return [newEvent(contractorActor(contractor), received), ...events]
}

/** A tapped button means exactly what it says; no model reads it. A repeated tap changes nothing. */
function buttonEvents(ctx: IoContext, intake: Intake, ticket: TicketState, verb: ButtonVerb, world: WorldState): NewEvent[] {
  const actor = contractorActor(intake.contractor)
  const contractorId = intake.contractor.id
  if (verb === 'accept') return awaitsAcceptance(ticket) ? [newEvent(actor, { type: 'ticket.accepted', ticketId: ticket.id, contractorId })] : []
  if (verb === 'decline') {
    if (ticket.status === 'declined') return []
    // The decline button of the first job card stays tappable in the chat after the work was started or reported.
    if (!DECLINABLE.includes(ticket.status)) return lateDeclineQuestion(ctx, intake, ticket, world)
    return [newEvent(actor, { type: 'ticket.declined', ticketId: ticket.id, contractorId })]
  }
  if (awaitsAcceptance(ticket) || ticket.status === 'done_unconfirmed') return []
  const details: WorkReportDetails = intake.mediaIds.length === 0 ? {} : { proofMediaIds: intake.mediaIds }
  return [newEvent(actor, { type: 'ticket.work_reported', ticketId: ticket.id, contractorId, outcome: 'done', details, sourceMessageId: intake.messageId, confidence: 1 })]
}

async function meaning(ctx: IoContext, intake: Intake, viaButton: boolean, world: WorldState): Promise<NewEvent[]> {
  const { ticket, contractor } = intake
  if (ticket === undefined) return [questionForPerson(ctx, intake)]
  const action = intake.message.contractorId && intake.message.crewAction
  if (action) {
    return ticketEvents(ctx, intake, ticket, {
      intent: action.kind, confidence: 1, suspectedInjection: false,
      ...(action.kind === 'schedule' ? { window: action.window } : {}),
      ...(action.kind === 'report' ? { outcome: action.outcome } : {}),
      details: action.kind === 'report' ? { note: action.note } : {},
    }, world)
  }
  const button = viaButton ? quickReply(intake.message) : undefined
  if (button !== undefined) return buttonEvents(ctx, intake, ticket, button.verb, world)
  if (intake.text.length === 0) return intake.mediaIds.length === 0 ? [] : [questionForPerson(ctx, intake)]
  const result = await interpret(ctx, intake, ticket, world)
  if (result === undefined) return [questionForPerson(ctx, intake)]
  if (result.suspectedInjection === true) return [flag('injection_suspected', 'contractor_message', ticket.caseIds[0]), questionForPerson(ctx, intake)]
  if (clamp01(result.confidence) < MIN_CONFIDENCE) return [questionForPerson(ctx, intake)]
  return ticketEvents(ctx, intake, ticket, result, world)
}

// ---------------------------------------------------------------------------------------------------
// Unknown senders
// ---------------------------------------------------------------------------------------------------

interface StrangerThrottle {
  /** Whether a message of this number is worth one more security.flagged event. */
  mayFlag(fromE164: string): boolean
  clear(): void
}

/**
 * One stored event per message of a stranger would let anyone who can write to the number fill the log. A
 * number is flagged once per hour and all strangers together a few times per minute; the rest is dropped.
 * Numbers are kept as hashes only.
 */
function createStrangerThrottle(ctx: IoContext): StrangerThrottle {
  const lastFlagged = new Map<string, number>()
  let recent: number[] = []
  return {
    mayFlag(fromE164) {
      const now = ctx.deps.clock.now().getTime()
      const key = createHash('sha256').update(fromE164).digest('hex').slice(0, 32)
      const last = lastFlagged.get(key)
      if (last !== undefined && now - last < UNKNOWN_SENDER_QUIET_MS && now >= last) return false
      recent = recent.filter(at => now - at < UNKNOWN_SENDER_WINDOW_MS && now >= at)
      if (recent.length >= UNKNOWN_SENDER_PER_WINDOW) return false
      recent.push(now)
      lastFlagged.delete(key)
      lastFlagged.set(key, now)
      if (lastFlagged.size > UNKNOWN_SENDER_MEMORY) lastFlagged.delete(lastFlagged.keys().next().value ?? '')
      return true
    },
    clear() {
      lastFlagged.clear()
      recent = []
    },
  }
}

// ---------------------------------------------------------------------------------------------------
// Each provider message once
// ---------------------------------------------------------------------------------------------------

/**
 * Webhooks are retried, and the day replayer sends the same ids on every run. Which provider message ids were
 * taken in is read from the event log (contractor.message_received carries the id), so a restart on the same
 * log still knows them and a cleared log (demo reset) has forgotten them.
 *
 * Memory only bridges what the log cannot say: a message taken in by this call is remembered until the next
 * call, which finds its event in the log (then the log is the record) or does not (the log was cleared or the
 * append failed: the message counts as not taken in). Ids that never leave such an event (a stranger's
 * message, a failed intake) are remembered for as long as the log is the same one.
 */
function createSeenMessages(ctx: IoContext, onNewLog: () => void) {
  const fromLog = new Set<string>()
  const crewRequests = new Set<string>()
  /** Taken in by this process, with an event that the log has to confirm. */
  const awaitingLog = new Set<string>()
  /** Taken in by this process without an event. */
  const withoutEvent = new Set<string>()
  let firstEventId: string | undefined
  let lastSeq = 0

  function forget(): void {
    fromLog.clear()
    crewRequests.clear()
    awaitingLog.clear()
    withoutEvent.clear()
    lastSeq = 0
    onNewLog()
  }

  async function sync(): Promise<void> {
    const { store } = ctx.deps
    const first = (await store.readFrom(0, 1))[0]?.id
    const storeSeq = await store.lastSeq()
    // Another log than the one read so far: it was cleared (and perhaps refilled) since.
    if ((firstEventId !== undefined && first !== firstEventId) || storeSeq < lastSeq) forget()
    firstEventId = first
    while (lastSeq < storeSeq) {
      const page = await store.readFrom(lastSeq, READ_PAGE)
      if (page.length === 0) break
      for (const event of page) {
        if (event.payload.type === 'contractor.message_received') {
          const id = event.payload.channelMessageId
          fromLog.add(id)
          if (id.startsWith('crew:')) crewRequests.add(id.slice(0,id.lastIndexOf(':') + 1))
        }
        lastSeq = Math.max(lastSeq, event.seq)
      }
    }
    // Whatever the log did not confirm was not taken in as far as the log is concerned.
    awaitingLog.clear()
  }

  return {
    /** If the log cannot be read, the memory of this process still catches a retried webhook. */
    async sync(): Promise<void> {
      await attempt(ctx, 'contractor message log read', {}, sync, undefined)
    },
    processedRequest: (prefix:string) => crewRequests.has(prefix),
    has: (providerMessageId: string): boolean => fromLog.has(providerMessageId) || awaitingLog.has(providerMessageId) || withoutEvent.has(providerMessageId),
    remember(providerMessageId: string, leftAnEvent: boolean): void {
      const memory = leftAnEvent ? awaitingLog : withoutEvent
      withoutEvent.delete(providerMessageId)
      memory.add(providerMessageId)
      if (memory.size > PROCESSED_MEMORY) memory.delete(memory.values().next().value ?? '')
    },
  }
}

export function createContractorIntake(ctx: IoContext): (messages: InboundChannelMessage[], world: WorldState) => Promise<NewEvent[]> {
  const strangers = createStrangerThrottle(ctx)
  const seen = createSeenMessages(ctx, () => strangers.clear())
  return async (messages, world) => {
    const events: NewEvent[] = []
    await seen.sync()
    for (const message of messages) {
      const receiptPrefix = message.crewAction && message.contractorId ? message.providerMessageId.slice(0, message.providerMessageId.lastIndexOf(':') + 1) : ''
      if (seen.has(message.providerMessageId) || (receiptPrefix && seen.processedRequest(receiptPrefix))) continue
      // Remembered before the work starts, so that the same id later in this batch is skipped whatever happens.
      seen.remember(message.providerMessageId, false)
      try {
        const taken = await intakeOne(ctx, message, world, strangers)
        seen.remember(message.providerMessageId, taken.some(event => event.payload.type === 'contractor.message_received'))
        events.push(...taken)
      } catch (error) {
        ctx.deps.logger.warn('engine io: contractor message failed', { providerMessageId: message.providerMessageId, error: error instanceof Error ? error.name : 'unknown' })
      }
    }
    return events
  }
}
