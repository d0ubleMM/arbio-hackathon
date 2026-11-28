import { isoTime, RESERVED_FACTS } from '@core/contracts'
import type {
  CaseState,
  EventPayload,
  FactAssertion,
  IsoTime,
  NewEvent,
  PlanAsk,
  PlanConfirmed,
  PlanCorrectionRequested,
  PlanState,
  TimeWindow,
} from '@core/contracts'
import { agentMaySpeak, caseOf, emit, evaluatePolicy, factsAsserted, guestMessage, nowIso, requestVerification, type ReactionInput } from './context'
import { hasValue } from './facts'
import { say } from './messages'

/**
 * The guest confirmed the plan card: what the plan rests on becomes guest_confirmed, and the answers say how a
 * craftsman gets in. Entry while the guest is away counts only after the one-time code the policy asks for.
 *
 * Answer formats this module reads (PlanConfirmed.answers by ask id):
 * - entry_consent: an option id; PLAN_ANSWERS.entryAllowed means "you may enter while I am away",
 *   PLAN_ANSWERS.entryRefused "only while I am at home".
 * - presence_window: "<from ISO>/<to ISO>" (ISO 8601 interval) or JSON {"from": ISO, "to": ISO}.
 */
export const PLAN_ANSWERS = {
  entryAllowed: ['entry_allowed', 'entry_consented', 'allow', 'allowed', 'yes', 'true'],
  entryRefused: ['guest_present', 'entry_refused', 'present', 'no', 'false'],
} as const

type EntryAnswer = 'allowed' | 'refused' | undefined

export interface AccessAnswers {
  entry: EntryAnswer
  window?: TimeWindow
}

function normalized(answer: string): string {
  return answer.trim().toLowerCase()
}

function entryAnswer(answer: string | undefined): EntryAnswer {
  if (answer === undefined) return undefined
  const value = normalized(answer)
  if ((PLAN_ANSWERS.entryAllowed as readonly string[]).includes(value)) return 'allowed'
  if ((PLAN_ANSWERS.entryRefused as readonly string[]).includes(value)) return 'refused'
  return undefined
}

function asIso(text: unknown): IsoTime | undefined {
  if (typeof text !== 'string') return undefined
  const ms = Date.parse(text.trim())
  return Number.isFinite(ms) ? isoTime(new Date(ms)) : undefined
}

function windowFromParts(from: unknown, to: unknown): TimeWindow | undefined {
  const start = asIso(from)
  const end = asIso(to)
  if (start === undefined || end === undefined || Date.parse(end) <= Date.parse(start)) return undefined
  return { from: start, to: end }
}

/** Untrusted input from the guest's client: anything that is not a proper window is ignored. */
export function parseWindow(answer: string | undefined): TimeWindow | undefined {
  if (answer === undefined) return undefined
  const text = answer.trim()
  if (text.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null) return undefined
      return windowFromParts('from' in parsed ? parsed.from : undefined, 'to' in parsed ? parsed.to : undefined)
    } catch {
      return undefined
    }
  }
  const [from, to, ...rest] = text.split('/')
  return rest.length === 0 ? windowFromParts(from, to) : undefined
}

function answerOf(plan: PlanState, kind: PlanAsk['kind']): string | undefined {
  const ask = plan.asks.find((a) => a.kind === kind)
  return ask === undefined || !Object.hasOwn(plan.answers, ask.id) ? undefined : plan.answers[ask.id]
}

export function accessAnswers(plan: PlanState): AccessAnswers {
  const window = parseWindow(answerOf(plan, 'presence_window'))
  const entry = entryAnswer(answerOf(plan, 'entry_consent'))
  // A guest who only gave a time at home is there to open the door.
  const implied: EntryAnswer = entry ?? (window === undefined ? undefined : 'refused')
  return { entry: implied, ...(window === undefined ? {} : { window }) }
}

function assertion(key: string, value: string, at: IsoTime, sourceEventId: ReactionInput['event']['id']): FactAssertion {
  return { key, value, provenance: 'guest_confirmed', at, sourceEventId }
}

export function windowAssertions(window: TimeWindow | undefined, at: IsoTime, input: ReactionInput): FactAssertion[] {
  if (window === undefined) return []
  return [assertion(RESERVED_FACTS.accessFrom, window.from, at, input.event.id), assertion(RESERVED_FACTS.accessTo, window.to, at, input.event.id)]
}

export function entryConsentedAssertion(at: IsoTime, input: ReactionInput): FactAssertion {
  return assertion(RESERVED_FACTS.accessMode, 'entry_consented', at, input.event.id)
}

/** Facts already confirmed by someone else (system, staff, contractor) keep their stronger provenance. */
function reconfirmed(c: CaseState, plan: PlanState, at: IsoTime, input: ReactionInput): FactAssertion[] {
  return plan.basedOnFacts
    .map((key) => (Object.hasOwn(c.facts, key) ? c.facts[key] : undefined))
    .filter(hasValue)
    .filter((a) => a.provenance === 'inferred' || a.provenance === 'guest_confirmed')
    .map((a) => ({ key: a.key, value: a.value, provenance: 'guest_confirmed' as const, at, sourceEventId: input.event.id }))
}

/** The plan.confirmed event took effect only if it confirmed the plan that is on the table now. */
function confirmedByThisEvent(c: CaseState, p: PlanConfirmed, at: IsoTime): PlanState | undefined {
  const plan = c.plan
  if (plan === undefined || plan.status !== 'confirmed' || plan.planId !== p.planId || plan.version !== p.version) return undefined
  return plan.confirmedAt === at ? plan : undefined
}

function entryEvents(input: ReactionInput, c: CaseState, at: IsoTime): { assertions: FactAssertion[]; extra: EventPayload[] } {
  const verdict = evaluatePolicy(input, c, { kind: 'guest_consent', purpose: 'entry_consent' })
  if (verdict?.outcome === 'allow') return { assertions: [entryConsentedAssertion(at, input)], extra: [] }
  // Without a valid code (or without a booking to check against) nobody enters while the guest is away.
  return { assertions: [], extra: requestVerification(input, c, 'entry_consent') }
}

export function onPlanConfirmed(input: ReactionInput<PlanConfirmed>): NewEvent[] {
  const p = input.event.payload
  const c = caseOf(input.world, p.caseId)
  const plan = c === undefined ? undefined : confirmedByThisEvent(c, p, input.event.at)
  if (c === undefined || plan === undefined) return []
  const at = nowIso(input.deps)
  const access = accessAnswers(plan)
  const assertions = [...reconfirmed(c, plan, at, input), ...windowAssertions(access.window, at, input)]
  const extra: EventPayload[] = []
  if (access.entry === 'refused') assertions.push(assertion(RESERVED_FACTS.accessMode, 'guest_present', at, input.event.id))
  if (access.entry === 'allowed') {
    const entry = entryEvents(input, c, at)
    assertions.push(...entry.assertions)
    extra.push(...entry.extra)
  }
  const facts = assertions.length === 0 ? [] : [factsAsserted(c.id, 'plan_confirmation', assertions)]
  return emit(input, [...facts, ...extra])
}

export function onPlanCorrectionRequested(input: ReactionInput<PlanCorrectionRequested>): NewEvent[] {
  const c = caseOf(input.world, input.event.payload.caseId)
  if (c === undefined || !agentMaySpeak(c)) return []
  return emit(input, [guestMessage(input.deps, c, 'status', say('correctionAck', c.language), { planId: input.event.payload.planId })])
}
