import { RESERVED_FACTS } from '@core/contracts'
import type {
  CaseClassified,
  CaseHistoryImported,
  CaseState,
  EventEnvelope,
  FactAssertion,
  FactsAsserted,
  FactSpec,
  GuestMessageReceived,
  NewEvent,
  Playbook,
  RedactedText,
  WorldState,
} from '@core/contracts'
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

interface Reading {
  caseState: CaseState
  text: RedactedText
  /** What the classifier reads, if not the whole text (for a history: what the guest wrote). */
  classifyText?: RedactedText
  cause: EventEnvelope
  origin: FlagDetail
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

function knownFor(specs: FactSpec[], caseState: CaseState): { key: string; value: Exclude<FactAssertion['value'], null> }[] {
  const keys = new Set(specs.map(spec => spec.key))
  return Object.values(caseState.facts)
    .filter((assertion): assertion is FactAssertion & { value: Exclude<FactAssertion['value'], null> } => keys.has(assertion.key) && assertion.value !== null)
    .map(assertion => ({ key: assertion.key, value: assertion.value }))
}

async function extract(ctx: IoContext, reading: Reading, playbook: Playbook | undefined, events: NewEvent[]): Promise<boolean> {
  const { deps } = ctx
  const { caseState } = reading
  const specs = guestFactSpecs(playbook, deps.core.decision.globalFactSpecs())
  const fields = { caseId: caseState.id, step: 'extract' }
  const result = await attempt(
    ctx,
    'fact extraction',
    fields,
    () => deps.models.perception.extractFacts({ text: reading.text, language: caseState.language, specs, known: knownFor(specs, caseState) }),
    undefined,
  )
  if (result === undefined) return false
  const checked = checkFacts(result.facts, specs, caseState.facts)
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
    tone: oneOf(result.tone, TONES) ?? caseState.tone,
    wantsHuman: result.wantsHuman === true,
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
  return readGuestText(ctx, { caseState, text, cause: event, origin: event.payload.via === 'video_narration' ? 'media_narration' : 'guest_message' })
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
  // The answer option came from our own UI, but the request carrying it did not: it is checked like model output.
  const fact = checkFacts([{ key: structured.factKey, value: structured.value, confidence: 1 }], [spec], {}).facts[0]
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
  if (caseState === undefined) return []
  if (event.payload.structured !== undefined) return structuredAnswer(ctx, caseState, event)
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
