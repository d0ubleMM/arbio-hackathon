import type {
  BuildingId,
  CaseCategory,
  CaseNote,
  CaseState,
  CoreDeps,
  DeviceEventReceived,
  ExternalMessageInterpreted,
  FactAssertion,
  KnowledgeScope,
  NewEvent,
  PartyRole,
  QuestionAsked,
  Team,
  UnitId,
  WorldState,
} from '@core/contracts'
import { emit, factsAsserted, nowIso, nowOf, playbookOf, type ReactionInput } from './context'
import { declares, hasValue } from './facts'
import { dayWord, describeWindowForStaff, isValidWindow } from './time'

/**
 * The world around a case: owners, building managements and status pages, and the locks on the way in.
 * Their text is untrusted: it only ever becomes a question to a person or a narrow, declared fact.
 */

// ---------------------------------------------------------------------------------------------------
// Outside messages
// ---------------------------------------------------------------------------------------------------

/** The cases that carry the note of this outside message (the reducer routed it there). */
function notedCases(world: WorldState, messageId: string): { cases: CaseState[]; note?: CaseNote } {
  const cases = Object.values(world.cases).filter((c) => c.notes.some((n) => n.kind === 'external' && n.refId === messageId))
  const note = cases.flatMap((c) => c.notes).find((n) => n.kind === 'external' && n.refId === messageId && n.partyRole !== undefined)
  return { cases, ...(note === undefined ? {} : { note }) }
}

/** Owners and building managements talk only to Property Management (HOW_WE_WORK). */
function teamFor(role: PartyRole | undefined): Team {
  return role === 'owner' || role === 'building_management' ? 'local_ops' : 'guest_comms'
}

/** A guest is blocked when the case is an emergency or waits for urgent work. */
function guestBlocked(world: WorldState, c: CaseState, deps: CoreDeps): boolean {
  if (c.status === 'resolved') return false
  if (playbookOf(c, deps)?.safety.emergency === true || c.tone === 'distressed') return true
  return deps.state.ticketsOfCase(world, c.id).some((t) => t.status !== 'closed' && (t.priority === 'emergency' || t.priority === 'high'))
}

function scopeOf(c: CaseState | undefined): KnowledgeScope {
  return c === undefined ? { level: 'global' } : { level: 'unit', unitId: c.unitId, buildingId: c.buildingId }
}

function optionLines(p: ExternalMessageInterpreted, timeZone: string): string[] {
  return p.options
    .map((option) => {
      const parts = [
        isValidWindow(option.window) ? describeWindowForStaff(option.window, timeZone) : undefined,
        option.cost === undefined ? undefined : `${(option.cost.amountMinor / 100).toFixed(2)} ${option.cost.currency}`,
        option.note,
      ].filter((part): part is string => part !== undefined && part.trim() !== '')
      return parts.join(', ')
    })
    .filter((line) => line !== '')
}

function decisionQuestion(input: ReactionInput<ExternalMessageInterpreted>): NewEvent[] {
  const p = input.event.payload
  const { cases, note } = notedCases(input.world, p.messageId)
  const open = cases.filter((c) => c.status !== 'resolved')
  const scope = scopeOf(open[0])
  const bundleKey = input.deps.knowledge.bundleKey({ kind: 'exception', topic: `external_message:${p.messageId}`, scope })
  if (input.deps.knowledge.findOpenQuestion(input.world, bundleKey) !== undefined) return []
  const options = optionLines(p, input.deps.policyRules.backOffice.timezone)
  const party = note?.partyName === undefined ? 'An outside party' : `${note.partyName} (${note.partyRole ?? 'other'})`
  const question: QuestionAsked = {
    type: 'question.asked',
    questionId: input.deps.ids.next('question'),
    caseIds: open.map((c) => c.id),
    kind: 'exception',
    subject: { kind: 'free' },
    team: teamFor(note?.partyRole),
    urgency: open.some((c) => guestBlocked(input.world, c, input.deps)) ? 'now' : 'next_shift',
    text: `${party} needs a decision: ${p.summary}`,
    why: 'An outside party offered options or asked for something the assistant may not decide alone (money, owner matters, dates).',
    ...(options.length === 0 ? {} : { proposal: { answer: options.map((line, i) => `Option ${i + 1}: ${line}`).join('; '), basis: `As offered by ${party}` } }),
    ...(options.length === 0 ? {} : { options }),
    bundleKey,
    scopeHint: scope,
  }
  return emit(input, [question])
}

/** Which declared fact an outage in this category sets. Keys from data/seed/playbooks/technical-facts.ts. */
const OUTAGE_FACT: Partial<Record<CaseCategory, string>> = {
  wifi: 'wifi.area_outage',
  heating: 'building.others_affected',
  hot_water: 'building.others_affected',
  electricity: 'building.others_affected',
  water_leak: 'building.others_affected',
}
const EXPECTED_FIX = 'repair.expected_fix'
const THREE_HOURS_MS = 3 * 60 * 60_000

/**
 * What a status message says about an outage. German nouns live in compounds and plurals ("Netzausfall",
 * "Internetstörung", "Störungen"), so they are matched as stems. A restoration counts only when it has
 * happened: "expected to be restored by 13:00" and "not yet restored" mean the outage goes on.
 */
const OUTAGE = /\b(?:outages?|disruptions?|failures?|no internet|maintenance|work on|(?:is|are) down)\b|ausf[aä]ll|ausgefallen|st(?:ö|oe)rung|\bkeine? (?:internet|heizung|warmwasser|strom)\b|wartung|arbeiten an/i
const RESTORED = /\b(?:restored|resolved|back online|back up|working again|(?:is|are) over|(?:has |have )?ended|completed|(?:has been|have been|is|are|was|were) fixed)\b|wieder in betrieb|funktioniert wieder|wieder verf(?:ü|ue)gbar|wieder da\b|behoben|beendet|abgeschlossen|vorbei/i
const NOT_YET = /\b(?:not|nicht|noch nicht|yet)\b/i
const FUTURE = /\b(?:expect(?:s|ed)?|will|should|estimated|eta|voraussichtlich|soll(?:en|te)?|wird|werden)\b/i
const DENIED = /\b(?:no|keine?|kein)\s+(?:\S+\s+)?(?:outages?|disruptions?|failures?|known issues?|st(?:ö|oe)rung|ausf[aä]ll)|\b(?:not|nicht)\s+(?:\S+\s+)?(?:affected|betroffen)\b/i

/** ongoing: there is an outage; over: it has ended; none: there is none here. */
type OutageNews = 'ongoing' | 'over' | 'none'

function sentenceNews(sentence: string): OutageNews | undefined {
  if (RESTORED.test(sentence)) {
    if (NOT_YET.test(sentence)) return 'ongoing'
    if (!FUTURE.test(sentence)) return 'over'
  }
  if (DENIED.test(sentence)) return 'none'
  return OUTAGE.test(sentence) ? 'ongoing' : undefined
}

/** Read sentence by sentence: an ended or denied outage outweighs the sentence that names it. */
export function outageNews(texts: readonly string[]): OutageNews | undefined {
  const news = texts.flatMap((text) => text.split(/(?<=[.!?;])\s+|\n+/)).map(sentenceNews)
  if (news.includes('over')) return 'over'
  if (news.includes('none')) return 'none'
  return news.includes('ongoing') ? 'ongoing' : undefined
}

/** within_3_hours, later_today or not_today, from the first window the status update names. */
function expectedFix(p: ExternalMessageInterpreted, now: Date, timeZone: string): string | undefined {
  const window = p.options.map((o) => o.window).find(isValidWindow)
  if (window === undefined) return undefined
  const at = new Date(window.from)
  if (at.getTime() - now.getTime() <= THREE_HOURS_MS) return 'within_3_hours'
  return dayWord(at, now, timeZone) === 'today' ? 'later_today' : 'not_today'
}

function outageAssertions(input: ReactionInput, c: CaseState, key: string, fix: string | undefined): FactAssertion[] {
  const at = nowIso(input.deps)
  const sourceEventId = input.event.id
  const playbook = playbookOf(c, input.deps)
  const assertions: FactAssertion[] = []
  if (c.facts[key]?.value !== true) assertions.push({ key, value: true, provenance: 'system', at, sourceEventId })
  if (fix !== undefined && declares(playbook, EXPECTED_FIX) && c.facts[EXPECTED_FIX]?.value !== fix) {
    assertions.push({ key: EXPECTED_FIX, value: fix, provenance: 'system', at, sourceEventId })
  }
  return assertions
}

/**
 * The outage is over (or there is none): an outage the system or a model's reading put into the case is taken
 * back, so that a flat still without service gets its technician; the expected fix of that outage goes with it.
 * What a person stated stays.
 */
function clearingAssertions(input: ReactionInput, c: CaseState, key: string): FactAssertion[] {
  const current = c.facts[key]
  if (!hasValue(current) || current.value !== true || (current.provenance !== 'system' && current.provenance !== 'inferred')) return []
  const at = nowIso(input.deps)
  const sourceEventId = input.event.id
  const fix = c.facts[EXPECTED_FIX]
  return [
    { key, value: false, provenance: 'system', at, sourceEventId },
    ...(hasValue(fix) && fix.provenance === 'system' ? [{ key: EXPECTED_FIX, value: null, provenance: 'system' as const, at, sourceEventId }] : []),
  ]
}

function outageFacts(input: ReactionInput<ExternalMessageInterpreted>): NewEvent[] {
  const p = input.event.payload
  const { cases, note } = notedCases(input.world, p.messageId)
  // A guest neither declares an outage that keeps technicians away nor ends one.
  if (p.category === undefined || note?.partyRole === 'guest') return []
  const news = outageNews([p.summary, note?.text ?? ''])
  const key = OUTAGE_FACT[p.category]
  if (news === undefined || key === undefined) return []
  const buildings = new Set<BuildingId>(cases.map((c) => c.buildingId))
  const fix = news === 'ongoing' ? expectedFix(p, nowOf(input.deps), input.deps.policyRules.backOffice.timezone) : undefined
  const affected = Object.values(input.world.cases).filter(
    (c) => c.status !== 'resolved' && buildings.has(c.buildingId) && c.category === p.category && declares(playbookOf(c, input.deps), key),
  )
  const payloads = affected
    .map((c) => ({ c, assertions: news === 'ongoing' ? outageAssertions(input, c, key, fix) : clearingAssertions(input, c, key) }))
    .filter(({ assertions }) => assertions.length > 0)
    .map(({ c, assertions }) => factsAsserted(c.id, 'lookup', assertions))
  return emit(input, payloads)
}

export function onExternalMessageInterpreted(input: ReactionInput<ExternalMessageInterpreted>): NewEvent[] {
  const p = input.event.payload
  // The reducer has already noted the absence; nobody will act on the message before they are back.
  if (p.intent === 'out_of_office') return []
  if (p.requiresDecision) return decisionQuestion(input)
  if (p.intent === 'status_update') return outageFacts(input)
  return []
}

// ---------------------------------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------------------------------

const INSIDE = 'access.inside'

/** The apartment door of the unit: the unit layer of the way in, or a lock that serves this unit alone. */
function isApartmentDoor(deps: CoreDeps, unitId: UnitId, deviceId: string): boolean {
  const steps = deps.directory.getUnit(unitId)?.checkInSteps ?? []
  const unitLocks = steps.filter((s) => s.layer === 'unit' && s.deviceId !== undefined).map((s) => s.deviceId)
  if (unitLocks.length > 0) return unitLocks.includes(deviceId)
  const device = deps.directory.getLockDevice(deviceId)
  return device !== undefined && device.unitIds.length === 1 && device.unitIds[0] === unitId
}

function isOpenAccessCase(c: CaseState): boolean {
  return c.status !== 'resolved' && (c.playbookId === 'access' || c.category === 'access')
}

export function onDeviceEvent(input: ReactionInput<DeviceEventReceived>): NewEvent[] {
  const p = input.event.payload
  const reservationId = p.reservationId
  if (p.kind !== 'unlocked' || reservationId === undefined) return []
  const at = nowIso(input.deps)
  const payloads = input.deps.state
    .casesOfReservation(input.world, reservationId)
    .filter(isOpenAccessCase)
    .filter((c) => declares(playbookOf(c, input.deps), INSIDE) && isApartmentDoor(input.deps, c.unitId, p.deviceId))
    .filter((c) => !(hasValue(c.facts[INSIDE]) && c.facts[INSIDE].value === true && c.facts[INSIDE].provenance !== 'inferred'))
    .map((c) => factsAsserted(c.id, 'lookup', [{ key: INSIDE, value: true, provenance: 'system', at, sourceEventId: input.event.id }]))
  return emit(input, payloads)
}
