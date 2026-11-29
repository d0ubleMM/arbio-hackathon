import { detectGuestEmergency } from '@core/guest-emergency'
import { RESERVED_FACTS } from '@core/contracts'
import { isConversationTurn, workCheckReference } from '@core/guest-turns'
import { authenticatedGuestEmotion, hasNegativeVoiceEmotion } from '@core/contracts/voice-emotion'
import type {
  CaseClassified,
  CaseHistoryImported,
  CaseState,
  EventEnvelope,
  FactAssertion,
  FactsAsserted,
  FactSpec,
  FactValue,
  GuestMessageReceived,
  MessageId,
  NewEvent,
  PerceptionModel,
  Playbook,
  RedactedText,
  TranscriptEntry,
  WorldState,
} from '@core/contracts'
import { isStandaloneHumanCallRequest, onlyNonImmediateContact } from '@shared/human-call-intent'
import { attempt, newEvent, PERCEPTION_ACTOR, type IoContext } from './context'
import { flag, type FlagDetail } from './flags'
import { guestFactSpecs, playbookOf } from './lookup'
import { replacePeople } from './redact'
import { checkFacts, cleanLines, clamp01, oneOf, onlyNews } from './validate'

/** Below this the classifier's choice is not taken: the case stays without a playbook and the agent asks. */
const MIN_CLASSIFICATION_CONFIDENCE = 0.4
const MAX_HISTORY_LINES = 40
const MAX_HISTORY_CHARS = 8_000
const TONES = ['calm', 'frustrated', 'distressed'] as const

/** The redactor of one stay: the only way a guest's words, or a fact made of them, may reach a model. */
type Redact = (text: string) => RedactedText

interface Reading {
  caseState: CaseState
  text: RedactedText
  /** The transcript entry that is being read, if it is one: the lines before it are its context. */
  messageId?: MessageId
  /** What the classifier reads, if not the whole text (for a history: what the guest wrote). */
  classifyText?: RedactedText
  cause: EventEnvelope
  origin: FlagDetail
  acousticDistress?: boolean
  /** For a history: what the automatic replies and colleagues wrote, as the model read it. */
  notGuest?: string[]
}

const SPEAKER_LABEL = /^(Guest|Automatic reply|Colleague) \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\):\s*/

/** Shorter lines may well occur in a colleague's message by chance ("No heating."). */
const MIN_COPIED_LINE = 20

/**
 * A summary of an imported conversation is shown on the guest's plan card and in the inbox. Lines a model
 * copied from the automatic replies or a colleague ("Hi [GUEST_NAME], thank you for booking ...", or a
 * sentence out of such a message) are not the guest's situation; the speaker label of a guest line is dropped.
 */
export function historySummary(lines: string[], notGuest: readonly string[] = []): string[] {
  const copied = (line: string) => line.length >= MIN_COPIED_LINE && notGuest.some(text => text.includes(line))
  return lines.flatMap(line => {
    const label = SPEAKER_LABEL.exec(line)
    if (label !== null && label[1] !== 'Guest') return []
    const rest = (label === null ? line : line.slice(label[0].length)).trim()
    return rest.length === 0 || copied(rest) ? [] : [rest]
  })
}

async function classify(ctx: IoContext, reading: Reading, events: NewEvent[]): Promise<{ playbook: Playbook | undefined; injection: boolean }> {
  const { deps } = ctx
  const candidates = deps.core.playbook.classifierCandidates(deps.playbooks)
  const fields = { caseId: reading.caseState.id, step: 'classify' }
  const result = await attempt(ctx, 'classification', fields, () => deps.models.perception.classify({ text: reading.classifyText ?? reading.text, language: reading.caseState.language, candidates }), undefined)
  if (result === undefined) return { playbook: undefined, injection: false }
  const confidence = clamp01(result.confidence)
  const named = typeof result.playbookId === 'string' ? deps.playbooks.byId[result.playbookId] : undefined
  if (typeof result.playbookId === 'string' && named === undefined) events.push(flag('model_output_rejected', 'unknown_playbook', reading.caseState.id, reading.cause))
  const playbook = named !== undefined && confidence >= MIN_CLASSIFICATION_CONFIDENCE ? named : undefined
  const payload: CaseClassified = {
    type: 'case.classified',
    caseId: reading.caseState.id,
    playbookId: playbook?.id ?? null,
    category: playbook?.category ?? null,
    confidence,
    model: deps.models.perception.ref,
  }
  events.push(newEvent(PERCEPTION_ACTOR, payload, reading.cause))
  return { playbook, injection: result.suspectedInjection === true }
}

/** A fact value as a model may see it. A string in it has passed the redactor of the stay. */
type RedactedValue = RedactedText | RedactedText[] | number | boolean

/**
 * Fact values can hold a guest's own words (a typed answer, a text fact from a live session or a picture), so
 * every string and every list entry passes the redactor. A number that the redactor would replace is a code
 * or a phone number of this stay that was stored as a number: the model gets the placeholder instead.
 */
function redactedValue(value: Exclude<FactValue, null>, redact: Redact): RedactedValue {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(item => redact(item))
  if (typeof value === 'number') return isPrivateNumber(value, redact) ? redact(String(value)) : value
  return value
}

function isPrivateNumber(value: number, redact: Redact): boolean {
  const written = String(value)
  return redact(written) !== written
}

/** What is already established about the facts a model is asked for, redacted like everything a model reads. */
function knownFor(specs: FactSpec[], caseState: CaseState, redact: Redact): { key: string; value: RedactedValue }[] {
  const keys = new Set(specs.map(spec => spec.key))
  return Object.values(caseState.facts)
    .filter((assertion): assertion is FactAssertion & { value: Exclude<FactValue, null> } => keys.has(assertion.key) && assertion.value !== null)
    .map(assertion => ({ key: assertion.key, value: redactedValue(assertion.value, redact) }))
}

// ---------------------------------------------------------------------------------------------------
// What a message refers to
// ---------------------------------------------------------------------------------------------------

type ExtractInput = Parameters<PerceptionModel['extractFacts']>[0]

/**
 * What a model needs to tell what a message is about: "the heater only warms the living room" speaks about the
 * electric heater a colleague pointed to, not about the radiators. The contract of extractFacts has no field
 * for it yet, so it travels beside the contract's input: an adapter that knows `context` reads it (the Gemini
 * adapter does), every other one ignores it. All text in it has passed the redactor of the stay.
 */
export interface ExtractionContext {
  /** 'conversation': the text is a whole imported conversation with a speaker label per line, not one message. */
  form: 'message' | 'conversation'
  /** The last lines of the conversation before the message, oldest first. */
  conversation: { from: 'guest' | 'assistant' | 'colleague' | 'automatic_reply'; text: RedactedText }[]
  /** The steps of the plan the guest has been shown, in the guest's language. */
  plan: RedactedText[]
  /** The question or the step the guest was last given and has not answered before this message. */
  asked?: { factKey?: string; instruction?: RedactedText }
}

const MAX_CONTEXT_LINES = 6
const MAX_PLAN_LINES = 8

const SPEAKER_OF: Record<TranscriptEntry['from'], ExtractionContext['conversation'][number]['from']> = {
  guest: 'guest',
  agent: 'assistant',
  staff: 'colleague',
  automation: 'automatic_reply',
}

/** The transcript before the entry that is being read; all of it if the text is not a transcript entry. */
function linesBefore(caseState: CaseState, messageId: MessageId | undefined): TranscriptEntry[] {
  const index = messageId === undefined ? -1 : caseState.transcript.findIndex(entry => entry.id === messageId)
  const before = index === -1 ? caseState.transcript : caseState.transcript.slice(0, index)
  return before.filter(isConversationTurn)
}

/**
 * The question or self-help step in what the guest was told since they last wrote. Once the guest has written
 * after it, it counts as answered: a later message is read on its own.
 */
function askedBefore(before: TranscriptEntry[], playbook: Playbook | undefined, redact: Redact): ExtractionContext['asked'] {
  for (let index = before.length - 1; index >= 0; index -= 1) {
    const entry = before[index]
    if (entry === undefined || entry.from === 'guest') return undefined
    if (entry.from !== 'agent') continue
    const stepId = entry.relatesTo?.stepId
    if (stepId !== undefined) {
      const factKey = playbook?.selfHelp.find(step => step.id === stepId)?.resolves?.fact
      return { instruction: redact(entry.text), ...(factKey === undefined ? {} : { factKey }) }
    }
    const factKey = entry.relatesTo?.factKey
    if (factKey !== undefined && entry.kind === 'question') return { factKey }
  }
  return undefined
}

function contextFor(ctx: IoContext, reading: Reading, playbook: Playbook | undefined, forStay: Redact): ExtractionContext {
  // An imported history is the conversation itself: nothing came before it, but a model has to know its form.
  if (reading.origin === 'imported_history') return { form: 'conversation', conversation: [], plan: [] }
  const { caseState } = reading
  // Colleagues' names in earlier messages ("Lena Hartmann here") are no business of a model either.
  const redact: Redact = text => forStay(replacePeople(text, ctx.deps.directory))
  const before = linesBefore(caseState, reading.messageId)
  const conversation = before
    .filter(entry => entry.text.trim().length > 0)
    .slice(-MAX_CONTEXT_LINES)
    .map(entry => ({ from: SPEAKER_OF[entry.from], text: redact(entry.text) }))
  // A correction speaks about the plan it was asked for, whatever became of that plan since.
  const plan = caseState.plan !== undefined && (caseState.plan.status !== 'superseded' || reading.origin === 'plan_correction') ? caseState.plan : undefined
  const steps = (plan?.steps ?? []).slice(0, MAX_PLAN_LINES).map(step => redact(step.label))
  const asked = askedBefore(before, playbook, redact)
  return { form: 'message', conversation, plan: steps, ...(asked === undefined ? {} : { asked }) }
}

async function extract(ctx: IoContext, reading: Reading, playbook: Playbook | undefined, events: NewEvent[]): Promise<boolean> {
  const { deps } = ctx
  const { caseState } = reading
  const specs = guestFactSpecs(playbook, deps.core.decision.globalFactSpecs())
  const fields = { caseId: caseState.id, step: 'extract' }
  const redact = deps.security.redactor.forReservation(caseState.reservationId)
  const context = contextFor(ctx, reading, playbook, redact)
  const input: ExtractInput & { context: ExtractionContext } = { text: reading.text, language: caseState.language, specs, known: knownFor(specs, caseState, redact), context }
  const result = await attempt(ctx, 'fact extraction', fields, () => deps.models.perception.extractFacts(input), undefined)
  if (result === undefined) return false
  // A recovered connection can fail again while a different job keeps this case open.
  // Only the new guest report may supersede the already confirmed connection.
  let known = caseState.facts
  if (reading.origin === 'guest_message' && playbook?.id === 'wifi' && caseState.owner.kind === 'agent' &&
      caseState.status !== 'resolved' && caseState.status !== 'handed_over' && caseState.resolution.reportedWorked !== true &&
      known['wifi.restored']?.value === true && Array.isArray(result.facts) &&
      result.facts.some(fact => fact?.key === 'wifi.restored' && fact.value === false && fact.confidence >= 0.8) &&
      !result.facts.some(fact => fact?.key === 'wifi.recovery_only' && fact.value === true)) {
    known = { ...known }
    delete known['wifi.restored']
  }
  const checked = checkFacts(result.facts, specs, known)
  for (const reason of checked.rejected) events.push(flag('model_output_rejected', reason, caseState.id, reading.cause))
  const at = ctx.now()
  const assertions: FactAssertion[] = onlyNews(checked.facts, caseState.facts).map(fact => ({
    key: fact.key,
    value: fact.value,
    provenance: 'inferred',
    confidence: fact.confidence,
    at,
    sourceEventId: reading.cause.id,
  }))
  const payload: FactsAsserted = {
    type: 'facts.asserted',
    caseId: caseState.id,
    assertions,
    source: 'perception',
    guestSummary: reading.origin === 'imported_history' ? historySummary(cleanLines(result.guestSummary), reading.notGuest) : cleanLines(result.guestSummary),
    tone: reading.acousticDistress ? 'distressed' : oneOf(result.tone, TONES) ?? caseState.tone,
    ...(reading.acousticDistress && { acousticTone: true }),
    wantsHuman: result.wantsHuman === true && !(reading.caseState.channel === 'web' &&
      reading.origin === 'guest_message' && onlyNonImmediateContact(reading.text)),
    model: deps.models.perception.ref,
  }
  events.push(newEvent(PERCEPTION_ACTOR, payload, reading.cause))
  return result.suspectedInjection === true
}

/** Classification (while the case has no playbook) and fact extraction for one piece of guest text. */
export async function readGuestText(ctx: IoContext, reading: Reading): Promise<NewEvent[]> {
  const events: NewEvent[] = []
  let playbook = playbookOf(ctx.deps.playbooks, reading.caseState)
  let injection = false
  if (playbook === undefined) {
    const classified = await classify(ctx, reading, events)
    playbook = classified.playbook
    injection = classified.injection
  }
  if (await extract(ctx, reading, playbook, events)) injection = true
  if (injection) events.push(flag('injection_suspected', reading.origin, reading.caseState.id, reading.cause))
  return events
}

/**
 * "What is wrong?" (the reserved problem fact) is asked while no playbook fits. The decision module does not
 * list it among its global specs, but the guest's typed answer to it is theirs to give.
 */
const PROBLEM_SPEC: FactSpec = {
  key: RESERVED_FACTS.problem,
  type: 'text',
  description: "The guest's own short description of the problem.",
  source: 'guest',
  requiredFor: [],
}

/** What a guest may answer: what a guest can know, never what only a craftsman or the unit data can tell. */
function answerableSpecs(ctx: IoContext, caseState: CaseState): FactSpec[] {
  const specs = guestFactSpecs(playbookOf(ctx.deps.playbooks, caseState), ctx.deps.core.decision.globalFactSpecs())
  return specs.some(spec => spec.key === PROBLEM_SPEC.key) ? specs : [...specs, PROBLEM_SPEC]
}

/** The message text as any guest message: classified while there is no playbook, and read for facts. */
function readMessage(ctx: IoContext, caseState: CaseState, event: EventEnvelope<GuestMessageReceived>): Promise<NewEvent[]> {
  if (event.payload.text.trim().length === 0) return Promise.resolve([])
  const text = ctx.deps.security.redactor.forReservation(caseState.reservationId)(event.payload.text)
  return readGuestText(ctx, { caseState, text, messageId: event.payload.messageId, cause: event,
    acousticDistress: hasNegativeVoiceEmotion(authenticatedGuestEmotion(event, caseState)),
    origin: event.payload.via === 'video_narration' ? 'media_narration' : 'guest_message' })
}

/**
 * A typed answer as it may be stored. The words a guest types can hold a name, a phone number or a code, and a
 * fact travels on: to models, to the back office, onto a craftsman's job card. So a typed text passes the
 * redactor of the stay before it becomes a fact, and before its length is bounded, so that a cut cannot leave
 * half a number behind. The raw text stays in the guest.message_received event and nowhere else. An option of
 * an enum fact is one of our own playbook's words and stays as it is. A typed number that the redactor would
 * replace is no measurement: undefined, and the answer is read like any message.
 */
function typedValue(value: FactValue, spec: FactSpec, redact: Redact): FactValue | undefined {
  if (spec.type === 'enum') return value
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(item => redact(item))
  if (typeof value === 'number' && isPrivateNumber(value, redact)) return undefined
  return value
}

/**
 * A tapped option is asserted as guest_confirmed without a model. A typed answer travels the same way: one
 * that fits the spec is asserted too; one that does not ("Other answer" typed against a list of options) is
 * read like any message instead of being dropped. The answer to "What is wrong?" is also what the case is
 * classified by. A key no guest may answer is refused and flagged: our own UI never asks for one.
 */
async function structuredAnswer(ctx: IoContext, caseState: CaseState, event: EventEnvelope<GuestMessageReceived>): Promise<NewEvent[]> {
  const structured = event.payload.structured
  if (structured === undefined) return []
  const spec = answerableSpecs(ctx, caseState).find(candidate => candidate.key === structured.factKey)
  if (spec === undefined) return [flag('model_output_rejected', 'structured_answer_invalid', caseState.id, event)]
  const value = typedValue(structured.value, spec, ctx.deps.security.redactor.forReservation(caseState.reservationId))
  // The answer option came from our own UI, but the request carrying it did not: it is checked like model output.
  const fact = value === undefined ? undefined : checkFacts([{ key: structured.factKey, value, confidence: 1 }], [spec], {}).facts[0]
  if (fact === undefined) return readMessage(ctx, caseState, event)
  const payload: FactsAsserted = {
    type: 'facts.asserted',
    caseId: caseState.id,
    assertions: [{ key: fact.key, value: fact.value, provenance: 'guest_confirmed', at: ctx.now(), sourceEventId: event.id }],
    source: 'guest_answer',
  }
  const confirmed = newEvent(PERCEPTION_ACTOR, payload, event)
  return spec.key === PROBLEM_SPEC.key ? [confirmed, ...(await readMessage(ctx, caseState, event))] : [confirmed]
}

export async function perceiveGuestMessage(ctx: IoContext, event: EventEnvelope<GuestMessageReceived>, world: WorldState): Promise<NewEvent[]> {
  const caseState = world.cases[event.payload.caseId]
  if (caseState === undefined || detectGuestEmergency(event.payload.text) || workCheckReference(caseState, event.payload) || caseState.serviceFollowUp?.replyMessageId === event.payload.messageId ||
      (caseState.status === 'resolved' && event.payload.serviceReply)) return []
  if (event.payload.structured !== undefined) return structuredAnswer(ctx, caseState, event)
  // The web guest already explicitly requested the desk in this batch. A pure contact command
  // needs no provider round trip. A combined message about the incident still yields case facts.
  if (caseState.channel === 'web' && caseState.wantsHuman &&
      isStandaloneHumanCallRequest(event.payload.text)) return []
  return readMessage(ctx, caseState, event)
}

export async function perceiveCorrection(ctx: IoContext, event: EventEnvelope, caseId: CaseState['id'], rawText: string, world: WorldState): Promise<NewEvent[]> {
  const caseState = world.cases[caseId]
  if (caseState === undefined || rawText.trim().length === 0) return []
  const text = ctx.deps.security.redactor.forReservation(caseState.reservationId)(rawText)
  return readGuestText(ctx, { caseState, text, cause: event, origin: 'plan_correction' })
}

const SPEAKER: Record<CaseHistoryImported['messages'][number]['from'], string> = {
  guest: 'Guest',
  automation: 'Automatic reply',
  staff: 'Colleague',
}

/** The imported conversation as one text, newest lines kept when it is long. Colleagues' names are left out. */
export function historyText(messages: CaseHistoryImported['messages']): string {
  const lines = messages
    .slice(-MAX_HISTORY_LINES)
    .map(message => `${SPEAKER[message.from]} (${message.at.slice(0, 16).replace('T', ' ')} UTC): ${message.text.replace(/\s+/g, ' ').trim()}`)
  let text = lines.join('\n')
  while (text.length > MAX_HISTORY_CHARS && lines.length > 1) {
    lines.shift()
    text = lines.join('\n')
  }
  return text
}

export async function perceiveHistory(ctx: IoContext, event: EventEnvelope<CaseHistoryImported>, world: WorldState): Promise<NewEvent[]> {
  const caseState = world.cases[event.payload.caseId]
  if (caseState === undefined || event.payload.messages.length === 0) return []
  const forStay = ctx.deps.security.redactor.forReservation(caseState.reservationId)
  // Colleagues' and cleaners' full names in the old messages ("ask Lena Hartmann") are no business of a model.
  const redact = (raw: string) => forStay(replacePeople(raw, ctx.deps.directory))
  const text = redact(historyText(event.payload.messages))
  // The kind of problem is what the guest raised; automatic booking and check-in messages would drown it.
  const guestLines = event.payload.messages.filter(message => message.from === 'guest')
  const classifyText = guestLines.length === 0 ? text : redact(historyText(guestLines))
  const notGuest = text
    .split('\n')
    .filter(line => !line.startsWith(`${SPEAKER.guest} (`))
    .map(line => line.replace(SPEAKER_LABEL, ''))
  return readGuestText(ctx, { caseState, text, classifyText, cause: event, origin: 'imported_history', notGuest })
}
