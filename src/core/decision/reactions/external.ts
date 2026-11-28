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
import { addDays, localParts, zonedInstant } from '../time'
import { emit, factsAsserted, nowIso, nowOf, playbookOf, type ReactionInput } from './context'
import { onManagementRecording } from './heating-notice'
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
  const note = cases.flatMap((c) => c.notes).find((n) => n.kind === 'external' && n.refId === messageId && n.partyRole !== undefined && /^(email|phone|web|review|other): /.test(n.text))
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

/** A narrow ETA the attributed message states itself. Ambiguous dates or an elapsed estimate remain unknown. */
const FIX_CLOCK = /\b(?:expected fix|estimated (?:fix|restoration)|expected to be restored|eta|voraussichtliche (?:behebung|entstörung)|wird voraussichtlich)\s*:?\s*(?:(today|heute|tomorrow|morgen)\s+)?(?:(?:by|at|bis|um)\s+)?([01]?\d|2[0-3])(?::([0-5]\d)|(?=\s+Uhr))\s*(?:Uhr\s*)?(?:(today|heute|tomorrow|morgen)\s*)?(?:behoben\s*)?(?=[.!;]|$)/i

function expectedFix(note: CaseNote, now: Date, timeZone: string): string | undefined {
  const match = FIX_CLOCK.exec(note.text)
  if (!match) return undefined
  const reported = localParts(new Date(note.at), timeZone)
  const tomorrow = /^(tomorrow|morgen)$/i.test(match[1] ?? match[4] ?? '')
  const day = tomorrow ? addDays(reported, 1) : reported
  const at = zonedInstant(day, Number(match[2]) * 60 + Number(match[3] ?? 0), timeZone)
  const remaining = at.getTime() - now.getTime()
  if (remaining <= 0) return undefined
  if (remaining <= THREE_HOURS_MS) return 'within_3_hours'
  return dayWord(at, now, timeZone) === 'today' ? 'later_today' : 'not_today'
}

type OutageProvenance = 'system' | 'inferred'

function outageChange(current: FactAssertion | undefined, value: FactAssertion['value'], provenance: OutageProvenance) {
  if (!hasValue(current)) return 'update'
  if (current.value === value) return current.provenance === 'inferred' && provenance === 'system' ? 'update' : 'same'
  if (current.provenance === 'inferred' || (current.provenance === 'system' && provenance === 'system')) return 'update'
  return 'conflict'
}

function outageConflictQuestion(input: ReactionInput<ExternalMessageInterpreted>, buildingId: BuildingId, conflicts: CaseState[]): QuestionAsked | undefined {
  const scope = { level: 'building', buildingId } as const
  const bundleKey = input.deps.knowledge.bundleKey({ kind: 'exception', topic: `outage_conflict:${input.event.payload.category}`, scope })
  if (input.deps.knowledge.findOpenQuestion(input.world, bundleKey)) return undefined
  const german = (input.deps.directory.getBuilding(buildingId)?.operatingLanguage ?? 'de').startsWith('de')
  return {
    type: 'question.asked',
    questionId: input.deps.ids.next('question'),
    caseIds: conflicts.map((c) => c.id),
    kind: 'exception',
    subject: { kind: 'free' },
    team: 'local_ops',
    urgency: conflicts.some((c) => guestBlocked(input.world, c, input.deps)) ? 'now' : 'next_shift',
    text: german ? 'Gilt die neue Störungsmeldung für die betroffenen Wohnungen?' : 'Does the new outage report apply to these apartments?',
    why: german ? 'Sie weicht vom bestätigten Störungsstatus oder Reparaturzeitpunkt ab.' : 'It differs from the confirmed outage status or repair time.',
    bundleKey,
    scopeHint: scope,
  }
}

function outageFacts(input: ReactionInput<ExternalMessageInterpreted>): NewEvent[] {
  const p = input.event.payload
  const { cases, note } = notedCases(input.world, p.messageId)
  const role = note?.partyRole
  if (note === undefined || p.category === undefined || (role !== 'system' && role !== 'building_management' && role !== 'staff' && role !== 'team')) return []
  const provenance = role === 'system' ? 'system' : 'inferred'
  const news = outageNews([note.text])
  const key = OUTAGE_FACT[p.category]
  if (news === undefined || key === undefined) return []
  const ongoing = news === 'ongoing'
  const now = nowOf(input.deps)
  const at = note.at
  const payloads: (ReturnType<typeof factsAsserted> | QuestionAsked)[] = []
  const buildings = new Set<BuildingId>(cases.map((c) => c.buildingId))
  const conflicts = new Map<BuildingId, CaseState[]>()
  for (const c of Object.values(input.world.cases)) {
    const playbook = playbookOf(c, input.deps)
    if (!buildings.has(c.buildingId) || c.category !== p.category || c.status === 'resolved' || !declares(playbook, key)) continue
    const current = c.facts[key]
    if (current && Date.parse(current.at) > Date.parse(at)) continue // An older receipt may be interpreted after a more recent one.
    if (!ongoing && current?.value !== true) continue // A denial or recovery without an active outage changes nothing.
    const statusChange = outageChange(current, ongoing, provenance)
    const timeZone = input.deps.directory.getBuilding(c.buildingId)?.timezone ?? input.deps.policyRules.backOffice.timezone
    const proposedFix = ongoing ? expectedFix(note, now, timeZone) : null
    const fix = c.facts[EXPECTED_FIX]
    const currentFix = !fix || Date.parse(fix.at) <= Date.parse(at)
    const compareFix = currentFix && statusChange !== 'conflict' && proposedFix !== undefined && declares(playbook, EXPECTED_FIX) && (ongoing || hasValue(fix))
    const fixChange = compareFix ? outageChange(fix, proposedFix, provenance) : 'same'
    const assertions: FactAssertion[] = []
    if (statusChange === 'update') assertions.push({ key, value: ongoing, provenance, at, sourceEventId: input.event.id })
    if (fixChange === 'update' && proposedFix !== undefined) assertions.push({ key: EXPECTED_FIX, value: proposedFix, provenance, at, sourceEventId: input.event.id })
    if (assertions.length > 0) payloads.push(factsAsserted(c.id, 'lookup', assertions))
    if (statusChange === 'conflict' || fixChange === 'conflict') {
      const group = conflicts.get(c.buildingId) ?? []
      group.push(c)
      conflicts.set(c.buildingId, group)
    }
  }
  for (const [buildingId, group] of conflicts) {
    const question = outageConflictQuestion(input, buildingId, group)
    if (question) payloads.push(question)
  }
  return emit(input, payloads)
}

export function onExternalMessageInterpreted(input: ReactionInput<ExternalMessageInterpreted>): NewEvent[] {
  const p = input.event.payload
  // The reconciler puts a verified contractor reply on its own price approval.
  if (p.availabilityEnquiry) return []
  // The reducer has already noted the absence; nobody will act on the message before they are back.
  if (p.intent === 'out_of_office') {
    const { cases, note } = notedCases(input.world, p.messageId)
    return onManagementRecording(input, cases, note)
  }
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
