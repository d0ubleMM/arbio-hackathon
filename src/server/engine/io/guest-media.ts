import type {
  CaseId,
  CaseState,
  EventEnvelope,
  FactAssertion,
  FactsAsserted,
  GuestMediaReceived,
  GuestMessageReceived,
  LanguageTag,
  MediaAnalysis,
  MediaAnalyzed,
  MediaFinding,
  MediaId,
  MediaInput,
  MediaKind,
  MediaPurpose,
  MediaVerdict,
  ModelRef,
  NewEvent,
  VoiceEmotionResult,
  WorldState,
} from '@core/contracts'
import { hasNegativeVoiceEmotion } from '@core/contracts/voice-emotion'
import { speechLanguage, spokenWords } from '@adapters/gradium/local-stt'
import { attempt, errorKind, newEvent, PERCEPTION_ACTOR, type IoContext } from './context'
import { flag, type AuthenticityLabel } from './flags'
import { guestFactSpecs, playbookOf } from './lookup'
import { prepareStoredPhoto } from './photo-metadata'
import { checkBox, checkFacts, cleanLines, cleanText, oneOf, onlyNews } from './validate'

const VERDICTS: readonly MediaVerdict[] = ['significant', 'minor', 'normal', 'unclear', 'suspicious']
const SEVERITIES: readonly MediaFinding['severity'][] = ['hygiene', 'defect', 'minor', 'normal']
const MAX_REFERENCE = 6
const MAX_FINDINGS = 12
/** How many authenticity results of uploads are remembered (see rememberAuthenticity). */
const MAX_REMEMBERED_LABELS = 200
/** Marks a result the engine produced itself because the media could not be shown to a model. */
const PREPARATION_REF: ModelRef = { provider: 'engine', model: 'media-preparation' }
/** Marks a result the engine produced itself because the model gave no usable analysis. */
const ANALYSIS_FAILED_REF: ModelRef = { provider: 'engine', model: 'media-analysis-unavailable' }

/** Open points of the results above, for the back office. */
const NOT_ANALYSED: Record<'photo' | 'video', { unreadable: string; unprepared: string; failed: string }> = {
  photo: { unreadable: 'The picture could not be opened.', unprepared: 'The picture could not be prepared for analysis.', failed: 'The picture could not be analysed.' },
  video: { unreadable: 'The video could not be opened.', unprepared: 'The video could not be prepared for analysis.', failed: 'The video could not be analysed.' },
}

// ---------------------------------------------------------------------------------------------------
// Narration
// ---------------------------------------------------------------------------------------------------

/** The sound track of a video or a voice recording as text. undefined if there is none or it cannot be read. */
export async function transcribeRecording(
  ctx: IoContext,
  input: { bytes: Uint8Array; mime: string; kind: 'audio' | 'video'; languageHint?: LanguageTag; maxSeconds?: number },
  fields: Record<string, string | undefined>,
): Promise<string | undefined> {
  return (await readRecording(ctx, input, fields)).text
}

async function readRecording(
  ctx: IoContext,
  input: { bytes: Uint8Array; mime: string; kind: 'audio' | 'video'; languageHint?: LanguageTag; maxSeconds?: number },
  fields: Record<string, string | undefined>,
  guest?: { recognize: boolean },
): Promise<{ text?: string; voiceEmotion?: VoiceEmotionResult }> {
  const maxSeconds = input.maxSeconds
  const prepared = await ctx.tools.extractAudio({ bytes: input.bytes, mime: input.mime, ...(maxSeconds === undefined ? {} : { maxSeconds }) })
  if (!prepared.ok) {
    ctx.deps.logger.info('engine io: narration skipped', { ...fields, reason: prepared.reason })
    return {}
  }
  const languageHint = input.languageHint
  const recognizer = guest?.recognize ? ctx.deps.models.voiceEmotion : undefined
  const transcriber = guest ? ctx.deps.models.localSpeechToText : ctx.deps.models.speechToText
  if (guest && !transcriber) ctx.deps.logger.info('engine io: local guest transcription unavailable', fields)
  const transcript = transcriber === undefined ? undefined : await attempt(
    ctx,
    'transcription',
    fields,
    () => transcriber.transcribe({ audio: prepared.bytes, mime: prepared.mime,
      ...(languageHint === undefined ? {} : { languageHint }), ...(guest?.recognize && { detectLanguage: true }) }),
    undefined,
  )
  const text = cleanText(guest && transcript ? spokenWords(transcript.text) : transcript?.text, 4_000)
  const voiceEmotion = recognizer === undefined || (transcript && !text) ? undefined :
    await attempt(ctx, 'acoustic classification', fields,
      async () => recognizer.recognize(prepared.bytes, speechLanguage(languageHint, transcript?.detectedLanguage)), undefined)
  return { text, voiceEmotion }
}

function narrationEvent(ctx: IoContext, caseState: CaseState, event: EventEnvelope<GuestMediaReceived>, text: string, voiceEmotion?: VoiceEmotionResult): NewEvent<GuestMessageReceived> {
  const payload: GuestMessageReceived = {
    type: 'guest.message_received',
    caseId: caseState.id,
    messageId: ctx.deps.ids.next('message'),
    text,
    via: event.payload.kind === 'audio' ? 'voice' : 'video_narration',
    mediaIds: [event.payload.mediaId],
    ...(event.payload.serviceReply === undefined ? {} : { serviceReply: event.payload.serviceReply }),
    ...(voiceEmotion === undefined ? {} : { voiceEmotion }),
  }
  return newEvent({ kind: 'guest', reservationId: caseState.reservationId }, payload, event)
}

// ---------------------------------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------------------------------

async function referenceMedia(ctx: IoContext, caseState: CaseState): Promise<MediaInput[]> {
  const unit = ctx.deps.directory.getUnit(caseState.unitId)
  const inputs: MediaInput[] = []
  for (const reference of unit?.referenceMedia ?? []) {
    if (inputs.length >= MAX_REFERENCE) break
    // Curated live baselines pass their own case-bound image screening before a model may receive them.
    if (reference.cleaningComparisonApproved === true) continue
    const meta = await ctx.deps.media.getMeta(reference.mediaId).catch(() => undefined)
    const bytes = meta === undefined ? undefined : await ctx.deps.media.read(reference.mediaId).catch(() => undefined)
    if (meta === undefined || bytes === undefined || meta.kind !== 'photo') continue
    inputs.push({ mediaId: reference.mediaId, mime: meta.mime, bytes, room: reference.room, label: reference.room })
  }
  return inputs
}

/** Videos lose their sound track and container metadata before a model sees them. */
async function submittedMedia(ctx: IoContext, payload: GuestMediaReceived, bytes: Uint8Array): Promise<MediaInput | undefined> {
  const label = payload.label
  if (payload.kind === 'photo') return { mediaId: payload.mediaId, mime: payload.mime, bytes, ...(label === undefined ? {} : { label }) }
  const stripped = await ctx.tools.stripVideo({ bytes, mime: payload.mime })
  if (!stripped.ok) return undefined
  return { mediaId: payload.mediaId, mime: stripped.mime, bytes: stripped.bytes, ...(label === undefined ? {} : { label }) }
}

function checkFinding(raw: unknown, mediaId: MediaId): MediaFinding | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const label = cleanText(Reflect.get(raw, 'label'), 160)
  const severity = oneOf(Reflect.get(raw, 'severity'), SEVERITIES)
  if (label === undefined || severity === undefined) return undefined
  const room = cleanText(Reflect.get(raw, 'room'), 60)
  const atSeconds: unknown = Reflect.get(raw, 'atSeconds')
  const box = checkBox(Reflect.get(raw, 'box'))
  const alsoInReference: unknown = Reflect.get(raw, 'alsoInReference')
  return {
    label,
    ...(room === undefined ? {} : { room }),
    severity,
    // A finding always points at the media that was analysed, whatever id the model wrote.
    mediaId,
    ...(typeof atSeconds === 'number' && Number.isFinite(atSeconds) && atSeconds >= 0 ? { atSeconds } : {}),
    ...(box === undefined ? {} : { box }),
    alsoInReference: typeof alsoInReference === 'boolean' ? alsoInReference : null,
  }
}

function analyzedEvent(
  caseId: CaseId,
  input: { mediaId: MediaId; purpose: MediaPurpose; verdict: MediaVerdict; sameRoom: boolean | null; findings: MediaFinding[]; comparedWith: MediaId[]; openPoints: string[]; model: ModelRef },
  cause: EventEnvelope,
): NewEvent<MediaAnalyzed> {
  return newEvent(PERCEPTION_ACTOR, { type: 'media.analyzed', caseId, ...input }, cause)
}

/** Runs on the media as the guest sent it: the sanitised copy of a video has no provenance data left. */
async function authenticityLabel(ctx: IoContext, input: { bytes: Uint8Array; mime: string; mediaId?: MediaId }): Promise<AuthenticityLabel> {
  const service = ctx.deps.extensions.authenticity
  if (service === undefined || !ctx.deps.config.features.mediaAuthenticity) return 'not_checked'
  const result = await attempt(ctx, 'authenticity check', { mediaId: input.mediaId }, () => service.check({ bytes: input.bytes, mime: input.mime }), undefined)
  return oneOf(result?.verdict, ['no_signal', 'ai_watermark_found', 'ai_declared', 'provenance_present', 'unavailable'] as const) ?? 'unavailable'
}

/**
 * A photo is stored without its metadata, and content credentials are metadata. Where the authenticity check
 * is switched on it therefore reads the upload before it is cleaned; the result is kept here (in memory, by
 * media id) for the moment an analysis asks for it.
 */
const uploadLabels = new WeakMap<IoContext, Map<MediaId, AuthenticityLabel>>()

function rememberAuthenticity(ctx: IoContext, mediaId: MediaId, label: AuthenticityLabel): void {
  const labels = uploadLabels.get(ctx) ?? new Map<MediaId, AuthenticityLabel>()
  uploadLabels.set(ctx, labels)
  labels.set(mediaId, label)
  if (labels.size > MAX_REMEMBERED_LABELS) {
    const oldest = labels.keys().next().value
    if (oldest !== undefined) labels.delete(oldest)
  }
}

function purposeOf(ctx: IoContext, caseState: CaseState): MediaPurpose {
  return playbookOf(ctx.deps.playbooks, caseState)?.media?.purpose ?? 'general'
}

/**
 * The media could not be looked at. The case must not wait for an analysis that never comes: 'unclear' lets the
 * decision module offer a live session or a person.
 */
function notAnalysed(ctx: IoContext, caseState: CaseState, event: EventEnvelope<GuestMediaReceived>, why: 'unreadable' | 'unprepared' | 'failed'): NewEvent<MediaAnalyzed> {
  const kind = event.payload.kind === 'video' ? 'video' : 'photo'
  const model = why === 'failed' ? ANALYSIS_FAILED_REF : PREPARATION_REF
  const openPoints = [NOT_ANALYSED[kind][why]]
  return analyzedEvent(caseState.id, { mediaId: event.payload.mediaId, purpose: purposeOf(ctx, caseState), verdict: 'unclear', sameRoom: null, findings: [], comparedWith: [], openPoints, model }, event)
}

async function analyze(ctx: IoContext, caseState: CaseState, event: EventEnvelope<GuestMediaReceived>, bytes: Uint8Array, narration: string | undefined): Promise<NewEvent[]> {
  const { deps } = ctx
  const playbook = playbookOf(deps.playbooks, caseState)
  const purpose = purposeOf(ctx, caseState)
  const mediaId = event.payload.mediaId
  const submitted = await submittedMedia(ctx, event.payload, bytes)
  if (submitted === undefined) return [notAnalysed(ctx, caseState, event, 'unprepared')]
  const reference = await referenceMedia(ctx, caseState)
  const specs = guestFactSpecs(playbook, []).filter(spec => playbook?.id !== 'wifi' || spec.source === 'media')
  const redactedNarration = narration === undefined ? undefined : deps.security.redactor.forReservation(caseState.reservationId)(narration)
  const analysis: MediaAnalysis | undefined = await attempt(
    ctx,
    'media analysis',
    { caseId: caseState.id, mediaId },
    () =>
      deps.models.perception.analyzeMedia({
        purpose,
        submitted: [submitted],
        reference,
        ...(redactedNarration === undefined ? {} : { narration: redactedNarration }),
        specs,
        language: caseState.language,
      }),
    undefined,
  )
  if (typeof analysis !== 'object' || analysis === null) return [notAnalysed(ctx, caseState, event, 'failed')]
  const original: MediaInput = { mediaId, mime: event.payload.mime, bytes }
  return analysisEvents(ctx, caseState, event, { analysis, purpose, submitted, original, reference, specs })
}

async function analysisEvents(
  ctx: IoContext,
  caseState: CaseState,
  event: EventEnvelope<GuestMediaReceived>,
  input: { analysis: MediaAnalysis; purpose: MediaPurpose; submitted: MediaInput; original: MediaInput; reference: MediaInput[]; specs: ReturnType<typeof guestFactSpecs> },
): Promise<NewEvent[]> {
  const { analysis, submitted } = input
  const events: NewEvent[] = []
  const suspicious = analysis.suspectedManipulation === true || analysis.verdict === 'suspicious'
  let verdict: MediaVerdict = suspicious ? 'suspicious' : (oneOf(analysis.verdict, VERDICTS) ?? 'unclear')
  if (!suspicious && caseState.playbookId === 'wifi' && verdict !== 'unclear') {
    const observations = checkFacts(analysis.facts, input.specs, {}).facts
    if (!observations.some(f => f.key === 'wifi.router_light' && f.confidence >= 0.65)) verdict = 'unclear'
  }
  const rawFindings: unknown[] = Array.isArray(analysis.findings) ? analysis.findings : []
  const findings = rawFindings.map(raw => checkFinding(raw, submitted.mediaId)).filter((finding): finding is MediaFinding => finding !== undefined).slice(0, MAX_FINDINGS)
  if (findings.length < Math.min(rawFindings.length, MAX_FINDINGS)) events.push(flag('model_output_rejected', 'media_finding_invalid', caseState.id, event))
  const sameRoom = input.reference.length === 0 ? null : typeof analysis.sameRoom === 'boolean' ? analysis.sameRoom : null
  const openPoints = cleanLines(analysis.openPoints, 6, 200)
  events.push(
    analyzedEvent(
      caseState.id,
      { mediaId: submitted.mediaId, purpose: input.purpose, verdict, sameRoom, findings, comparedWith: input.reference.map(media => media.mediaId), openPoints, model: ctx.deps.models.perception.ref },
      event,
    ),
  )
  if (suspicious) {
    const label = uploadLabels.get(ctx)?.get(input.original.mediaId) ?? (await authenticityLabel(ctx, input.original))
    events.push(flag('media_suspicious', `model_manipulation;authenticity:${label}`, caseState.id, event))
    return events
  }
  if (caseState.playbookId !== 'wifi' || verdict !== 'unclear')
    events.push(...mediaFacts(ctx, caseState, event, analysis.facts, input.specs))
  return events
}

function mediaFacts(ctx: IoContext, caseState: CaseState, event: EventEnvelope, raw: unknown, specs: ReturnType<typeof guestFactSpecs>): NewEvent[] {
  const checked = checkFacts(raw, specs, caseState.facts)
  const events: NewEvent[] = checked.rejected.map(reason => flag('model_output_rejected', reason, caseState.id, event))
  const at = ctx.now()
  const assertions: FactAssertion[] = onlyNews(checked.facts, caseState.facts).map(fact => ({
    key: fact.key,
    value: fact.value,
    provenance: 'inferred',
    confidence: fact.confidence,
    at,
    sourceEventId: event.id,
  }))
  if (assertions.length === 0) return events
  const payload: FactsAsserted = { type: 'facts.asserted', caseId: caseState.id, assertions, source: 'media_analysis', model: ctx.deps.models.perception.ref }
  return [...events, newEvent(PERCEPTION_ACTOR, payload, event)]
}

export async function perceiveGuestMedia(ctx: IoContext, event: EventEnvelope<GuestMediaReceived>, world: WorldState): Promise<NewEvent[]> {
  if (event.payload.origin !== 'guest') return []
  const caseState = world.cases[event.payload.caseId]
  if (caseState === undefined) return []
  const fields = { caseId: caseState.id, mediaId: event.payload.mediaId }
  const bytes = await attempt(ctx, 'media read', fields, () => ctx.deps.media.read(event.payload.mediaId), undefined)
  if (bytes === undefined) {
    ctx.deps.logger.warn('engine io: media not found', fields)
    return event.payload.kind === 'audio' ? [] : [notAnalysed(ctx, caseState, event, 'unreadable')]
  }
  const events: NewEvent[] = []
  let narration: string | undefined
  if (event.payload.kind === 'video' || event.payload.kind === 'audio') {
    // A guest recording is heard only as far as the policy lets it be long, whatever length it declared.
    const maxSeconds = ctx.deps.policyRules.media.maxVideoSeconds
    const recognize = event.payload.kind === 'audio' && event.actor.kind === 'guest' && event.actor.reservationId === caseState.reservationId
    const recording = await readRecording(ctx, { bytes, mime: event.payload.mime, kind: event.payload.kind, languageHint: caseState.language, maxSeconds }, fields, { recognize })
    narration = recording.text
    if (narration !== undefined || hasNegativeVoiceEmotion(recording.voiceEmotion))
      events.push(narrationEvent(ctx, caseState, event, narration ?? '', recording.voiceEmotion))
  }
  // A voice recording has nothing to look at; what it says is read as a guest message.
  if (event.payload.kind !== 'audio') events.push(...(await analyze(ctx, caseState, event, bytes, narration)))
  return events
}

// ---------------------------------------------------------------------------------------------------
// Upload
// ---------------------------------------------------------------------------------------------------

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a === b || (a.byteLength === b.byteLength && a.every((value, index) => value === b[index]))
}

export type StoreGuestMediaResult = { ok: true; mediaId: MediaId; events: NewEvent[] } | { ok: false; reason: string }

export async function storeGuestMedia(
  ctx: IoContext,
  input: { caseId: CaseId; bytes: Uint8Array; declaredMime: string; kind: MediaKind; capturedLive: boolean; durationSeconds?: number },
  world: WorldState,
  preparedPhoto?: { bytes: Uint8Array; mime: string },
): Promise<StoreGuestMediaResult> {
  const { deps } = ctx
  const caseState = world.cases[input.caseId]
  if (caseState === undefined) return { ok: false, reason: 'unknown_case' }
  if (!(input.bytes instanceof Uint8Array) || input.bytes.length > deps.policyRules.media.maxUploadBytes) {
    return { ok: false, reason: input.bytes instanceof Uint8Array ? 'too_large' : 'empty' }
  }
  const duration = input.durationSeconds
  if (duration !== undefined && (!Number.isFinite(duration) || duration < 0)) return { ok: false, reason: 'invalid_duration' }
  if (input.kind !== 'photo' && duration !== undefined && duration > deps.policyRules.media.maxVideoSeconds) return { ok: false, reason: 'too_long' }
  let verdict: ReturnType<typeof deps.security.uploadValidator.validate>
  try {
    verdict = deps.security.uploadValidator.validate({ bytes: input.bytes, declaredMime: input.declaredMime, kind: input.kind })
  } catch {
    return { ok: false, reason: 'type_not_allowed' }
  }
  if (!verdict.ok) return { ok: false, reason: verdict.reason }
  // A photo is stored without position, device, capture time and thumbnail: whoever reads the stored file
  // later (the craftsman through the job card's picture link, the back office) gets the picture only.
  const prepared = preparedPhoto ?? (input.kind === 'photo' ? await prepareStoredPhoto(input.bytes, verdict.mime) : {bytes:input.bytes, mime:verdict.mime})
  if (!prepared) return { ok:false, reason:'type_not_allowed' }
  const {mime} = prepared
  const bytes = sameBytes(prepared.bytes, input.bytes) ? input.bytes : prepared.bytes
  const checksCredentials = bytes !== input.bytes && deps.config.features.mediaAuthenticity && deps.extensions.authenticity !== undefined
  const label = checksCredentials ? await authenticityLabel(ctx, { bytes: input.bytes, mime: verdict.mime }) : undefined
  const stored = await attempt(
    ctx,
    'media store',
    { caseId: input.caseId },
    () =>
      deps.media.put({
        bytes,
        mime,
        kind: input.kind,
        origin: 'guest',
        capturedLive: input.capturedLive === true,
        caseId: input.caseId,
        ...(duration === undefined ? {} : { durationSeconds: duration }),
      }),
    undefined,
  )
  if (stored === undefined) return { ok: false, reason: 'storage_failed' }
  if (label !== undefined) rememberAuthenticity(ctx, stored.id, label)
  const payload: GuestMediaReceived = {
    type: 'guest.media_received',
    caseId: input.caseId,
    mediaId: stored.id,
    kind: input.kind,
    origin: 'guest',
    mime,
    bytes: stored.bytes,
    sha256: stored.sha256,
    capturedLive: stored.capturedLive,
    ...(duration === undefined ? {} : { durationSeconds: duration }),
  }
  return { ok: true, mediaId: stored.id, events: [newEvent({ kind: 'guest', reservationId: caseState.reservationId }, payload)] }
}

/**
 * The ffmpeg work of an upload, done before the upload enters the engine's serial queue: the sound track and
 * the picture-only copy that perceiveGuestMedia will ask for. Only for uploads that will be accepted (size and
 * real type are checked first). Never throws; a result nobody collects is dropped by the tools.
 */
export async function prepareGuestMedia(
  ctx: IoContext,
  prepare: (operation: 'extractAudio' | 'stripVideo', input: { bytes: Uint8Array; mime: string; maxSeconds?: number }) => Promise<void>,
  input: { bytes: Uint8Array; declaredMime: string; kind: MediaKind; durationSeconds?: number },
): Promise<void> {
  const { deps } = ctx
  try {
    if (input.kind === 'photo' || !(input.bytes instanceof Uint8Array) || input.bytes.length > deps.policyRules.media.maxUploadBytes) return
    const duration = input.durationSeconds
    if (duration !== undefined && (!Number.isFinite(duration) || duration < 0 || duration > deps.policyRules.media.maxVideoSeconds)) return
    const verdict = deps.security.uploadValidator.validate({ bytes: input.bytes, declaredMime: input.declaredMime, kind: input.kind })
    if (!verdict.ok) return
    const maxSeconds = deps.policyRules.media.maxVideoSeconds
    // The same calls, with the same arguments, as perceiveGuestMedia makes for this upload.
    await prepare('extractAudio', { bytes: input.bytes, mime: verdict.mime, maxSeconds })
    if (input.kind === 'video') await prepare('stripVideo', { bytes: input.bytes, mime: verdict.mime })
  } catch (error) {
    deps.logger.warn('engine io: media preparation failed', { error: errorKind(error) })
  }
}
