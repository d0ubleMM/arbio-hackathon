import { cleaningOutcome } from './live-cleanliness'
import { isConfirmed, RESERVED_FACTS } from '@core/contracts'
import type {
  CaseId,
  CaseMedia,
  CaseState,
  CoreDeps,
  EventPayload,
  FactAssertion,
  FactSpec,
  LiveEndReason,
  LiveEvidenceSpec,
  LiveFactSpec,
  LiveInspectionResult,
  LiveSelfHelpStep,
  LiveSessionBrief,
  LiveSessionCompleted,
  MediaId,
  NewEvent,
  Playbook,
  SelfHelpStep,
  UnitAttributeValue,
  WorldState,
} from '@core/contracts'
import { checkedCleanliness } from '../../live-cleanliness'
import { sameValue } from '../../playbook/conditions'
import { caseOf, LIVE_ACTOR, nowIso, playbookOf } from './context'
import { clampConfidence, hasValue, LIVE_RESERVED_SPECS, looksPersonal, validValue } from './facts'
import { BRIEF_LIMITS, REDACTION_HEADROOM, briefLanguage, briefValue, clampInt, clip, isBriefId } from './live-limits'
import { local } from './messages'
import { heatingInspectionBrief, inspectionHeatingScope } from './live-heating'

/**
 * The hand-off to and from a live session. The brief tells the live engine what to find out and what the guest
 * may try; the result comes back as untrusted data and only keys and steps the playbook knows survive it.
 * Nothing here carries personal data: no names, contacts or codes.
 */

/** Assumptions (the policy has no live limits yet): five minutes, eight stills. Clip length is the policy's. */
const LIVE_MAX_SECONDS = 300
const LIVE_MAX_STILLS = 8

const MAX_LINES = 12
const MAX_LINE = 300
const MAX_GUEST_TEXT = 1500

function requireCase(world: WorldState, caseId: CaseId): CaseState {
  const c = caseOf(world, caseId)
  if (c === undefined) throw new Error(`live session: unknown case ${caseId}`)
  return c
}

function latestAnalysis(c: CaseState): NonNullable<CaseMedia['analysis']> | undefined {
  return c.media.filter((m) => m.analysis !== undefined).at(-1)?.analysis
}

function defined<T>(value: T | undefined): value is T {
  return value !== undefined
}

/** An enum whose options do not fit the brief could never be reported back, so it is left out. */
function liveFactSpec(spec: FactSpec): LiveFactSpec | undefined {
  if (!isBriefId(spec.key)) return undefined
  const options = spec.options?.filter((option) => option.length <= BRIEF_LIMITS.option).slice(0, BRIEF_LIMITS.options)
  if (spec.type === 'enum' && (options === undefined || options.length === 0)) return undefined
  return { key: spec.key, type: spec.type, ...(options === undefined ? {} : { options }), description: clip(spec.description, BRIEF_LIMITS.text) }
}

/** Without a playbook the session can only find out what the problem is. */
function factSpecsOf(playbook: Playbook | undefined): FactSpec[] {
  return playbook === undefined ? LIVE_RESERVED_SPECS.filter((s) => s.key === RESERVED_FACTS.problem) : playbook.facts
}

/** Guest or media facts that are unknown or only inferred: what a person on camera can settle. Required ones first. */
function wantedFacts(c: CaseState, playbook: Playbook | undefined): LiveFactSpec[] {
  const required = (spec: FactSpec): number => (spec.requiredFor.length > 0 ? 0 : 1)
  return factSpecsOf(playbook)
    .filter((spec) => spec.source === 'guest' || spec.source === 'media')
    .filter((spec) => {
      const current = c.facts[spec.key]
      return !hasValue(current) || current.provenance === 'inferred'
    })
    .sort((a, b) => required(a) - required(b))
    .map(liveFactSpec)
    .filter(defined)
    .slice(0, BRIEF_LIMITS.wantedFacts)
}

function knownFacts(c: CaseState, playbook: Playbook | undefined): LiveSessionBrief['knownFacts'] {
  const keys = new Set([...factSpecsOf(playbook), ...LIVE_RESERVED_SPECS].map((s) => s.key))
  return Object.values(c.facts)
    .filter(hasValue)
    .filter((a) => keys.has(a.key) && isBriefId(a.key) && !looksPersonal(a.value))
    .flatMap((a) => {
      const value = briefValue(a.value)
      return value === undefined ? [] : [{ key: a.key, value }]
    })
    .slice(0, BRIEF_LIMITS.knownFacts)
}

const PLACEHOLDER = /\{\{\s*unit\.([^{}]+)\}\}/g

function attributesFor(world: WorldState, c: CaseState, step: SelfHelpStep, template: string, deps: CoreDeps): Record<string, UnitAttributeValue> {
  const keys = new Set([...step.requiresAttributes, ...[...template.matchAll(PLACEHOLDER)].map((m) => (m[1] ?? '').trim())])
  const attributes: Record<string, UnitAttributeValue> = {}
  for (const key of keys) {
    const found = deps.knowledge.lookupAttribute(world, c.unitId, key, deps.directory)
    if (found !== undefined) attributes[key] = found.value
  }
  return attributes
}

function liveStep(world: WorldState, c: CaseState, step: SelfHelpStep, deps: CoreDeps): LiveSelfHelpStep | undefined {
  if (!isBriefId(step.id)) return undefined
  const template = local(step.instruction, c.language)
  const attributes = attributesFor(world, c, step, template, deps)
  if (step.requiresAttributes.some((key) => !Object.hasOwn(attributes, key))) return undefined
  const rendered = deps.playbook.renderInstruction(template, attributes)
  const instruction = clip(rendered.text, BRIEF_LIMITS.instruction - REDACTION_HEADROOM)
  if (rendered.missing.length > 0 || instruction === '') return undefined
  const check = step.successCheck === undefined ? '' : clip(local(step.successCheck, c.language), BRIEF_LIMITS.text - REDACTION_HEADROOM)
  return { id: step.id, instruction, ...(check === '' ? {} : { successCheck: check }) }
}

function selfHelp(world: WorldState, c: CaseState, playbook: Playbook | undefined, deps: CoreDeps): LiveSelfHelpStep[] {
  if (playbook === undefined || c.selfHelp.length >= deps.policyRules.selfHelp.maxAttemptsPerCase) return []
  return deps.playbook
    .applicableSelfHelp(playbook, c.facts, c.selfHelp)
    .filter((step) => step.liveCoachable)
    .map((step) => liveStep(world, c, step, deps))
    .filter(defined)
    .slice(0, BRIEF_LIMITS.selfHelp)
}

/** Evidence a previous session could not capture first, then the required, then the rest. */
function wantedEvidence(c: CaseState, playbook: Playbook | undefined): LiveEvidenceSpec[] {
  if (playbook === undefined) return []
  const missing = c.liveSession?.missingEvidence ?? []
  const rank = (id: string, required: boolean): number => (missing.includes(id) ? 0 : required ? 1 : 2)
  return [...playbook.evidence]
    .filter((e) => isBriefId(e.id))
    .sort((a, b) => rank(a.id, a.required) - rank(b.id, b.required))
    .slice(0, BRIEF_LIMITS.wantedEvidence)
    .map((e) => {
      const hint = e.hint === undefined ? '' : clip(local(e.hint, c.language), BRIEF_LIMITS.text)
      return { id: e.id, description: clip(local(e.description, c.language), BRIEF_LIMITS.text), kind: e.kind, required: e.required, ...(hint === '' ? {} : { hint }) }
    })
}

function reference(c: CaseState, deps: CoreDeps): LiveSessionBrief['reference'] {
  const available = (deps.directory.getUnit(c.unitId)?.referenceMedia ?? [])
    .filter((m) => m.mediaId.length <= BRIEF_LIMITS.mediaRef)
  const approved = (m: typeof available[number]) => m.cleaningComparisonApproved === true && (m.source === 'cleaning' || m.source === 'inspection')
  if (c.playbookId === 'cleanliness') available.sort((a, b) => Number(approved(b)) - Number(approved(a)))
  return available.slice(0, BRIEF_LIMITS.reference)
    .map((m) => {
      const room = clip(m.room, BRIEF_LIMITS.room)
      const label = clip(approved(m) ? m.subject ?? m.source : m.source, BRIEF_LIMITS.label)
      return { mediaRef: m.mediaId, ...(room === '' ? {} : { room }), ...(label === '' ? {} : { label }),
        ...(approved(m) ? { cleaningComparisonApproved: true as const } : {}) }
    })
}

function openPoints(points: readonly string[]): string[] {
  return points
    .map((point) => clip(point, BRIEF_LIMITS.text - REDACTION_HEADROOM))
    .filter((point) => point !== '')
    .slice(0, BRIEF_LIMITS.openPoints)
}

function category(c: CaseState, playbook: Playbook | undefined): string | null {
  const value = c.category ?? playbook?.category ?? null
  return value !== null && value.length <= BRIEF_LIMITS.category ? value : null
}

/** Always inside the live package's brief schema (see live-limits.ts): a brief outside it starts no session. */
export function liveBrief(world: WorldState, caseId: CaseId, deps: CoreDeps): LiveSessionBrief {
  const c = requireCase(world, caseId)
  const playbook = playbookOf(c, deps)
  const analysis = latestAnalysis(c)
  const clarify = analysis?.verdict === 'unclear'
  return heatingInspectionBrief(inspectionHeatingScope(c, world, deps), {
    caseRef: c.id,
    language: briefLanguage(c.language),
    category: category(c, playbook),
    trigger: clarify ? 'clarify_recording' : 'guest_called',
    openPoints: openPoints(clarify ? analysis.openPoints : (c.liveSession?.openPoints ?? [])),
    wantedFacts: wantedFacts(c, playbook),
    knownFacts: knownFacts(c, playbook),
    selfHelp: selfHelp(world, c, playbook, deps),
    wantedEvidence: wantedEvidence(c, playbook),
    reference: reference(c, deps),
    limits: {
      maxSeconds: clampInt(LIVE_MAX_SECONDS, BRIEF_LIMITS.seconds),
      maxStills: clampInt(LIVE_MAX_STILLS, BRIEF_LIMITS.stills),
      maxClipSeconds: clampInt(deps.policyRules.media.maxVideoSeconds, BRIEF_LIMITS.clipSeconds),
    },
  })
}

// ---------------------------------------------------------------------------------------------------
// The result
// ---------------------------------------------------------------------------------------------------

const END_REASONS: readonly LiveEndReason[] = ['complete', 'guest_ended', 'cannot_see', 'needs_human', 'timeout', 'error']

function lines(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  return values
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.replace(/\s+/g, ' ').trim().slice(0, MAX_LINE))
    .filter((v) => v !== '')
    .slice(0, MAX_LINES)
}

function completed(c: CaseState, result: LiveInspectionResult, mediaIds: { stills: MediaId[]; clips: MediaId[] }, playbook: Playbook | undefined): LiveSessionCompleted {
  const evidenceIds = new Set((playbook?.evidence ?? []).map((e) => e.id))
  return {
    type: 'live.session_completed',
    caseId: c.id,
    sessionId: String(result.sessionId).slice(0, 200),
    endReason: END_REASONS.includes(result.endReason) ? result.endReason : 'error',
    summary: lines(result.summary),
    stillIds: [...mediaIds.stills],
    clipIds: [...mediaIds.clips],
    missingEvidence: lines(result.missingEvidence).filter((id) => evidenceIds.has(id)),
  }
}

/** A live observation can fill an unknown guest or media fact, never replace a confirmed value. */
function liveAssertions(c: CaseState, result: LiveInspectionResult, playbook: Playbook | undefined, at: FactAssertion['at']) {
  const observable = (playbook?.facts ?? []).filter((spec) => spec.source === 'guest' || spec.source === 'media')
  const specs = new Map([...LIVE_RESERVED_SPECS, ...observable].map((spec) => [spec.key, spec]))
  let contradicted = false
  const latest = new Map<string, FactAssertion>()
  for (const reported of Array.isArray(result.facts) ? result.facts : []) {
    const spec = typeof reported.key === 'string' ? specs.get(reported.key) : undefined
    if (playbook?.id === 'wifi' && spec?.key === 'wifi.restored') continue
    if (playbook?.id === 'cleanliness' && spec?.key === 'cleanliness.media_verdict') continue
    const value = spec === undefined ? undefined : validValue(spec, reported.value)
    if (spec === undefined || value === undefined) continue
    const previous = c.facts[spec.key]
    if (hasValue(previous) && isConfirmed(previous)) {
      if (value !== null && !sameValue(previous.value, value)) contradicted = true
      continue
    }
    const confidence = clampConfidence(reported.confidence)
    latest.set(spec.key, { key: spec.key, value, provenance: 'inferred', at, ...(confidence === undefined ? {} : { confidence }) })
  }
  return { assertions: [...latest.values()], contradicted }
}

function selfHelpEvents(c: CaseState, result: LiveInspectionResult, playbook: Playbook | undefined): EventPayload[] {
  const steps = new Set((playbook?.selfHelp ?? []).map((s) => s.id))
  const latest = new Map<string, { worked: boolean | null; observation: string }>()
  for (const reported of Array.isArray(result.selfHelp) ? result.selfHelp : []) {
    if (typeof reported.stepId !== 'string' || !steps.has(reported.stepId)) continue
    const worked = reported.worked === true || reported.worked === false ? reported.worked : null
    const observation = typeof reported.observation === 'string' ? reported.observation.replace(/\s+/g, ' ').trim().slice(0, MAX_LINE) : ''
    latest.set(reported.stepId, { worked, observation })
  }
  return [...latest.entries()].flatMap(([stepId, outcome]): EventPayload[] => [
    { type: 'self_help.attempted', caseId: c.id, stepId, attempt: c.selfHelp.filter((a) => a.stepId === stepId).length + 1, via: 'live_session' },
    {
      type: 'self_help.result',
      caseId: c.id,
      stepId,
      worked: outcome.worked,
      ...(outcome.observation === '' ? {} : { observation: outcome.observation }),
      via: 'live_session',
    },
  ])
}

/** The guest's own lines, whitespace folded, repeats dropped, the latest kept when it is long. */
function condensedGuestLines(result: LiveInspectionResult, c: CaseState): string {
  const recorded = new Set<string>(c.transcript.filter(line => line.from === 'guest' && line.via === 'live_session').map(line => line.id))
  const said = (Array.isArray(result.transcript) ? result.transcript : [])
    .filter((line) => line.speaker === 'guest' && typeof line.text === 'string' && (!line.messageId || !recorded.has(line.messageId)))
    .map((line) => line.text.replace(/\s+/g, ' ').trim())
    .filter((text, i, all) => text !== '' && text !== all[i - 1])
  const kept: string[] = []
  let length = 0
  for (const text of [...said].reverse()) {
    if (length + text.length + 1 > MAX_GUEST_TEXT) break
    kept.unshift(text)
    length += text.length + 1
  }
  return kept.join('\n')
}

export function absorbLiveResult(
  world: WorldState,
  caseId: CaseId,
  result: LiveInspectionResult,
  mediaIds: { stills: MediaId[]; clips: MediaId[] },
  deps: CoreDeps,
): NewEvent[] {
  const c = caseOf(world, caseId)
  // A result for another case is never absorbed into this one.
  if (c === undefined || result.caseRef !== caseId) return []
  if (result.cleanlinessComparison && (c.liveSession?.status !== 'started' || c.liveSession.sessionId !== result.sessionId)) return []
  const playbook = playbookOf(c, deps)
  const { assertions, contradicted } = liveAssertions(c, result, playbook, nowIso(deps))
  const guestText = condensedGuestLines(result, c)
  const comparison = checkedCleanliness(world, c, result, deps)
  const completion = completed(c, result, mediaIds, playbook)
  if (comparison) completion.cleanlinessComparison = comparison
  const payloads: EventPayload[] = [
    ...(!comparison ? [completion] : []),
    ...(contradicted ? [{ type: 'security.flagged' as const, caseId, kind: 'model_output_rejected' as const, detail: 'fact_already_confirmed' }] : []),
    ...(assertions.length === 0 ? [] : [{ type: 'facts.asserted' as const, caseId: c.id, assertions, source: 'live_session' as const }]),
    ...selfHelpEvents(c, result, playbook),
    ...(guestText === ''
      ? []
      : [{ type: 'guest.message_received' as const, caseId: c.id, messageId: deps.ids.next('message'), text: guestText, via: 'live_session' as const, mediaIds: [] }]),
  ]
  // Evaluate an inspection after this call’s guest transcript and consent-related events are folded.
  if (comparison) payloads.push(completion)
  const events = payloads.map(payload => ({ actor: LIVE_ACTOR, payload }))
  return comparison ? [...events, ...cleaningOutcome(world, completion, deps)] : events
}
