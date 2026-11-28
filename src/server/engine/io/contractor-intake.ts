import type {
  ChannelMediaRef,
  Contractor,
  ContractorInterpretation,
  ContractorMessageReceived,
  ContractorOutcome,
  InboundChannelMessage,
  MediaId,
  MediaKind,
  MessageId,
  NewEvent,
  QuestionAsked,
  ReservationId,
  TicketId,
  TicketState,
  WorkReportDetails,
  WorldState,
} from '@core/contracts'
import { attempt, newEvent, PERCEPTION_ACTOR, type IoContext } from './context'
import { flag } from './flags'
import { transcribeRecording } from './guest-media'
import { attributeVocabulary, operatingLanguageOf, timezoneOf } from './lookup'
import { redactOutside } from './redact'
import { contractorQuestionText } from './texts'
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

export function mapToTicket(world: WorldState, contractor: Contractor, message: InboundChannelMessage): { ticket: TicketState | undefined; viaButton: boolean } {
  const button = quickReply(message)
  const own = openTicketsOf(world, contractor)
  if (button !== undefined) {
    const ticket = own.find(candidate => candidate.id === button.ticketId)
    // A button names its ticket. If that ticket is not (or no longer) this craftsman's, the tap must not
    // fall through to another of their tickets: the button label ("Annehmen") would accept the wrong job.
    return ticket === undefined ? { ticket: undefined, viaButton: false } : { ticket, viaButton: true }
  }
  const quoted = message.replyToProviderMessageId
  if (quoted !== undefined) {
    const ticket = own.find(candidate => candidate.channelMessageIds.includes(quoted))
    if (ticket !== undefined) return { ticket, viaButton: false }
  }
  if (own.length === 1) return { ticket: own[0], viaButton: false }
  const latest = [...own].filter(ticket => ticket.dispatchedAt !== undefined).sort((a, b) => (b.dispatchedAt ?? '').localeCompare(a.dispatchedAt ?? ''))[0]
  return { ticket: latest, viaButton: false }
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
  const stored = await attempt(
    ctx,
    'contractor media store',
    fields,
    () => ctx.deps.media.put({ bytes: download.bytes, mime: checked.mime, kind, origin: 'contractor', capturedLive: false, ...(caseId === undefined ? {} : { caseId }) }),
    undefined,
  )
  return stored === undefined ? undefined : { mediaId: stored.id, kind, bytes: download.bytes, mime: checked.mime }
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

function questionForPerson(ctx: IoContext, intake: Intake): NewEvent<QuestionAsked> {
  const { deps } = ctx
  const { ticket, contractor } = intake
  const buildingId = ticket?.scope.buildingId ?? (contractor.serviceBuildingIds === 'all' ? undefined : contractor.serviceBuildingIds[0])
  const language = operatingLanguageOf(deps.directory, buildingId)
  const { text, why } = contractorQuestionText(language, { name: contractor.name, ...(ticket === undefined ? {} : { title: ticket.title }) })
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

/** The stay whose guest a reply may name: the ticket's own, or the single stay behind its cases. */
function stayOf(ticket: TicketState, world: WorldState): ReservationId | undefined {
  if (ticket.scope.level === 'reservation') return ticket.scope.reservationId
  const stays = new Set(ticket.caseIds.map(caseId => world.cases[caseId]?.reservationId).filter((id): id is ReservationId => id !== undefined))
  return stays.size === 1 ? [...stays][0] : undefined
}

async function interpret(ctx: IoContext, intake: Intake, ticket: TicketState, world: WorldState): Promise<ContractorInterpretation | undefined> {
  const { deps } = ctx
  const timezone = timezoneOf(deps.directory, ticket.scope.buildingId)
  const unitId = ticket.scope.level === 'building' ? undefined : ticket.scope.unitId
  const reservationId = stayOf(ticket, world)
  const text = redactOutside(intake.text, { directory: deps.directory, redactor: deps.security.redactor }, reservationId)
  // The provider's timestamp is outside input: an unreadable one falls back to our clock.
  const nowLocal = localNow(checkIso(intake.message.at) ?? ctx.now(), timezone)
  return attempt(
    ctx,
    'contractor interpretation',
    { ticketId: ticket.id, contractorId: intake.contractor.id },
    () =>
      deps.models.perception.interpretContractorMessage({
        text,
        ticket: { title: ticket.title, team: ticket.team, status: ticket.status },
        nowLocal,
        timezone,
        attributeKeys: attributeVocabulary(deps.directory, deps.playbooks, unitId),
        language: operatingLanguageOf(deps.directory, ticket.scope.buildingId),
      }),
    undefined,
  )
}

function ticketEvents(ctx: IoContext, intake: Intake, ticket: TicketState, result: ContractorInterpretation): NewEvent[] {
  const actor = contractorActor(intake.contractor)
  const contractorId = intake.contractor.id
  const ticketId: TicketId = ticket.id
  const intent = oneOf(result.intent, INTENTS) ?? 'other'
  const vocabulary = new Set(attributeVocabulary(ctx.deps.directory, ctx.deps.playbooks, ticket.scope.level === 'building' ? undefined : ticket.scope.unitId))
  const details = checkDetails(result.details, vocabulary, intake.mediaIds)
  const confidence = clamp01(result.confidence)
  const notYetAccepted = awaitsAcceptance(ticket)
  switch (intent) {
    case 'accept':
      return notYetAccepted ? [newEvent(actor, { type: 'ticket.accepted', ticketId, contractorId })] : []
    case 'decline': {
      const reason = details.note ?? details.cause
      return [newEvent(actor, { type: 'ticket.declined', ticketId, contractorId, ...(reason === undefined ? {} : { reason }) })]
    }
    case 'schedule': {
      const window = checkWindow(result.window)
      // A visit that would already be over is a misread day ("Thursday" taken as last Thursday).
      if (window === undefined || window.to <= (checkIso(intake.message.at) ?? ctx.now())) return [questionForPerson(ctx, intake)]
      const accepted = notYetAccepted ? [newEvent(actor, { type: 'ticket.accepted' as const, ticketId, contractorId })] : []
      return [...accepted, newEvent(actor, { type: 'ticket.scheduled', ticketId, window, source: 'contractor' })]
    }
    case 'report': {
      const outcome = oneOf(result.outcome, OUTCOMES)
      if (outcome === undefined) return [questionForPerson(ctx, intake)]
      const report = { type: 'ticket.work_reported' as const, ticketId, contractorId, outcome, details, sourceMessageId: intake.messageId, confidence, model: ctx.deps.models.perception.ref }
      return [newEvent(actor, report)]
    }
    case 'question':
    case 'other':
      return [questionForPerson(ctx, intake)]
  }
}

// ---------------------------------------------------------------------------------------------------

async function intakeOne(ctx: IoContext, message: InboundChannelMessage, world: WorldState): Promise<NewEvent[]> {
  const { deps } = ctx
  const contractor = deps.directory.findContractorByAddress(message.fromE164)
  if (contractor === undefined) return [flag('unknown_sender', 'contractor_channel', undefined)]
  const { ticket, viaButton } = mapToTicket(world, contractor, message)
  const media = await downloadMedia(ctx, message, ticket)
  const language = operatingLanguageOf(deps.directory, ticket?.scope.buildingId)
  const transcript =
    media !== undefined && (media.kind === 'audio' || media.kind === 'video')
      ? await transcribeRecording(ctx, { bytes: media.bytes, mime: media.mime, kind: media.kind, languageHint: language }, { providerMessageId: message.providerMessageId })
      : undefined
  const text = [message.text?.trim(), transcript].filter((part): part is string => part !== undefined && part.length > 0).join('\n')
  const intake: Intake = { message, contractor, messageId: deps.ids.next('message'), ticket, text, mediaIds: media === undefined ? [] : [media.mediaId] }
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
  return [newEvent(contractorActor(contractor), received), ...(await meaning(ctx, intake, viaButton, world))]
}

/** A tapped button means exactly what it says; no model reads it. A repeated tap changes nothing. */
function buttonEvents(intake: Intake, ticket: TicketState, verb: ButtonVerb): NewEvent[] {
  const actor = contractorActor(intake.contractor)
  const contractorId = intake.contractor.id
  if (verb === 'accept') return awaitsAcceptance(ticket) ? [newEvent(actor, { type: 'ticket.accepted', ticketId: ticket.id, contractorId })] : []
  if (verb === 'decline') return ticket.status === 'declined' ? [] : [newEvent(actor, { type: 'ticket.declined', ticketId: ticket.id, contractorId })]
  if (awaitsAcceptance(ticket) || ticket.status === 'done_unconfirmed') return []
  const details: WorkReportDetails = intake.mediaIds.length === 0 ? {} : { proofMediaIds: intake.mediaIds }
  return [newEvent(actor, { type: 'ticket.work_reported', ticketId: ticket.id, contractorId, outcome: 'done', details, sourceMessageId: intake.messageId, confidence: 1 })]
}

async function meaning(ctx: IoContext, intake: Intake, viaButton: boolean, world: WorldState): Promise<NewEvent[]> {
  const { ticket, contractor } = intake
  if (ticket === undefined) return [questionForPerson(ctx, intake)]
  const button = viaButton ? quickReply(intake.message) : undefined
  if (button !== undefined) return buttonEvents(intake, ticket, button.verb)
  if (intake.text.length === 0) return intake.mediaIds.length === 0 ? [] : [questionForPerson(ctx, intake)]
  const result = await interpret(ctx, intake, ticket, world)
  if (result === undefined) return [questionForPerson(ctx, intake)]
  if (result.suspectedInjection === true) return [flag('injection_suspected', 'contractor_message', ticket.caseIds[0]), questionForPerson(ctx, intake)]
  if (clamp01(result.confidence) < MIN_CONFIDENCE) return [questionForPerson(ctx, intake)]
  return ticketEvents(ctx, intake, ticket, result)
}

/** Webhooks are retried: a provider message id is only taken in once per process. */
export function createContractorIntake(ctx: IoContext): (messages: InboundChannelMessage[], world: WorldState) => Promise<NewEvent[]> {
  const processed = new Set<string>()
  return async (messages, world) => {
    const events: NewEvent[] = []
    for (const message of messages) {
      if (processed.has(message.providerMessageId)) continue
      processed.add(message.providerMessageId)
      if (processed.size > PROCESSED_MEMORY) processed.delete(processed.values().next().value ?? '')
      try {
        events.push(...(await intakeOne(ctx, message, world)))
      } catch (error) {
        ctx.deps.logger.warn('engine io: contractor message failed', { providerMessageId: message.providerMessageId, error: error instanceof Error ? error.name : 'unknown' })
      }
    }
    return events
  }
}
