import { isConfirmed, RESERVED_FACTS } from '@core/contracts'
import type { CaseState, CoreDeps, EventEnvelope, LiveCleanlinessComparison, LiveInspectionResult, TicketState, TimeWindow, WorkRule, WorldState } from '@core/contracts'
import { cleanerFor } from './reconciler/brief'
import { accessAnswers } from './decision/reactions/plan'
import { scopeCovers } from './ticket-desk'

export const LIVE_CLEANING_RULE = 'live_spot_cleaning'
const ARRIVAL_RULES = new Set(['cleaning_partner_decides', 'quick_clean', 'cleaning_quality_review'])
const COMPLAINT_AREAS = new Map([
  ['bathroom_dirty', 'bathroom'], ['kitchen_dirty', 'kitchen'], ['bedding_used', 'bedding'],
])
const VISIT_BOUNDARIES = new Set([
  'ticket.case_linked', 'ticket.dispatch_requested', 'ticket.dispatched', 'ticket.dispatch_failed', 'ticket.accepted',
  'ticket.declined', 'ticket.scheduled', 'ticket.work_reported', 'ticket.reopened', 'ticket.closed',
])

/** Once the inspection has its own job, do not propose a second arrival clean or internal review for it. */
export function newArrivalCleaning(c: CaseState, rule: WorkRule, world: WorldState): boolean {
  return c.playbookId === 'cleanliness' && !!c.liveSession?.cleanlinessComparison && c.liveSession.comparisonGuestInputCount === c.guestContactCount && ARRIVAL_RULES.has(rule.id) &&
    !c.plan?.steps.some(s => s.workRuleId === rule.id) && !c.ticketIds.some(id => world.tickets[id]?.derivedFrom.workRuleId === rule.id)
}

export function cleaningVisitStep(ticket: TicketState): string {
  return LIVE_CLEANING_RULE + '_' + ticket.id
}

export function cleaningVisitRule(ticket: TicketState): WorkRule {
  return {
    id: cleaningVisitStep(ticket), when: { always: true }, team: 'cleaning', skill: 'cleaning',
    scopeLevel: 'reservation', title: { de: 'Gezeigte Stelle nachreinigen', en: 'Clean the spot shown by the guest' },
    guestLabel: { de: 'Reinigung der gezeigten Stelle', en: 'Cleaning the spot you showed' }, priority: 'normal',
    due: { kind: 'within_hours', hours: 2 }, needsAccess: true, actFirst: false, equipment: [], blockOnMissingEquipment: false, evidence: [],
  }
}

export function cleaningVisitConfirmed(c: CaseState, ticket: TicketState): boolean {
  const plan = c.plan
  const access = c.facts[RESERVED_FACTS.accessMode]
  return plan?.status === 'confirmed' && !!plan.confirmationEventId &&
    plan.steps.some(s => s.workRuleId === cleaningVisitStep(ticket)) &&
    access?.provenance === 'guest_confirmed' && access.sourceEventId === plan.confirmationEventId &&
    (access.value === 'guest_present' || access.value === 'entry_consented')
}


/** All dispatch routes, including a later staff approval, use the current guest decision for this visit. */
export function mayDispatchCleaning(world: WorldState, ticket: TicketState, now: Date): boolean {
  if (!liveCleaningJob(ticket)) return true
  const c = world.cases[ticket.caseIds[0]]
  const access = ticket.brief.access
  if (!c?.plan || !ownCleaningWork(c, ticket) || !cleaningVisitConfirmed(c, ticket) ||
      access.mode === 'unknown' || access.mode !== c.facts[RESERVED_FACTS.accessMode]?.value) return false
  const agreed = accessAnswers(c.plan).window
  return agreed ? access.window?.from === agreed.from && access.window.to === agreed.to && Date.parse(agreed.to) > now.getTime()
    : access.mode === 'entry_consented' && !access.window && !c.plan.asks.some(ask => ask.kind === 'presence_window')
}

/** Staff offers and crew confirmations must stay inside the guest's current grant. */
export function mayScheduleCleaning(world: WorldState, ticket: TicketState, now: Date, window: TimeWindow): boolean {
  if (!liveCleaningJob(ticket)) return true
  if (!mayDispatchCleaning(world, ticket, now)) return false
  const from = Date.parse(window.from)
  const to = Date.parse(window.to)
  if (!(from <= to && to >= now.getTime())) return false
  const guest = ticket.brief.access.window
  return !guest || (from >= Date.parse(guest.from) && from < Date.parse(guest.to) && to <= Date.parse(guest.to))
}

/** A source job may never introduce evidence from a different stay or a shared building job. */
export function ownCleaningWork(c: CaseState, t: TicketState | undefined): t is TicketState {
  return !!t && t.caseIds.length === 1 && t.caseIds[0] === c.id && c.ticketIds.includes(t.id) &&
    t.scope.level !== 'building' && scopeCovers(t.scope, c)
}

export function liveCleaningJob(t: Pick<TicketState, 'derivedFrom'>): boolean {
  return t.derivedFrom.playbookId === 'cleanliness' && t.derivedFrom.workRuleId === LIVE_CLEANING_RULE
}

/** The crew ledger is optional on tickets created before job-scoped photo capture. */
interface VisitPhoto {
  caseId: string
  ticketId: string
  contractorId: string
  visitId: string
  phase: string
  kind: string
  mediaId: string
  subject: string
  recordedAt: string
}

function beforePhoto(c: CaseState, job: TicketState & { visitEvidence?: readonly VisitPhoto[] }, mediaId?: string) {
  const visit = job.visitEvidence?.at(-1)
  if (!visit || visit.contractorId !== job.contractorId) return undefined
  return job.visitEvidence?.find(photo => photo.mediaId === mediaId && photo.phase === 'before' && photo.kind === 'photo' &&
    photo.caseId === c.id && photo.ticketId === job.id && photo.visitId === visit.visitId && photo.contractorId === job.contractorId &&
    (!job.acceptedAt || photo.recordedAt >= job.acceptedAt) && (!job.dispatchedAt || photo.recordedAt >= job.dispatchedAt))
}

/** A call may finish later than the image comparison. Check the job again in the serialized commit. */
function sameCleaningVisit(events: readonly EventEnvelope[], sessionId: string, ticketId: string): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const p = events[i].payload
    if (p.type === 'live.session_started') return p.sessionId === sessionId
    if (p.type === 'case.reopened') return false
    if (p.type === 'ticket.merged' && (p.survivorTicketId === ticketId || p.mergedTicketIds.some(id => id === ticketId))) return false
    if (!('ticketId' in p) || p.ticketId !== ticketId) continue
    if (VISIT_BOUNDARIES.has(p.type)) return false
    if (p.type === 'ticket.updated' && (p.changes.scope !== undefined || p.changes.window !== undefined)) return false
  }
  return false
}

function complaintChangedDuringCall(events: readonly EventEnvelope[], sessionId: string): boolean {
  let lastIssue: string | undefined
  let inCall = false
  for (const { payload } of events) {
    if (payload.type === 'live.session_started') inCall = payload.sessionId === sessionId
    if (payload.type !== 'facts.asserted') continue
    for (const fact of payload.assertions) {
      if (fact.key !== 'cleanliness.issue' || typeof fact.value !== 'string' || !fact.value.trim()) continue
      if (inCall && fact.value !== lastIssue && (lastIssue !== undefined || isConfirmed(fact))) return true
      lastIssue = fact.value
    }
  }
  return false
}

/** The camera can finish after the guest has corrected which part of the apartment needs attention. */
export function currentCleaningComparison(
  c: CaseState, sessionId: string, result: LiveCleanlinessComparison, events: readonly EventEnvelope[],
): LiveCleanlinessComparison {
  const german = c.language.startsWith('de')
  if (result.referencePurpose === 'before_work' && result.sourceTicketId && !sameCleaningVisit(events, sessionId, result.sourceTicketId)) {
    return { verdict: 'unclear', sameArea: false, observation: german
      ? 'Der Einsatz hat sich während der Liveansicht geändert.' : 'The visit changed during the live inspection.' }
  }
  const issue = c.facts['cleanliness.issue']
  const area = isConfirmed(issue) && typeof issue.value === 'string' ? COMPLAINT_AREAS.get(issue.value) : undefined
  const changed = complaintChangedDuringCall(events, sessionId)
  const dirt = result.currentDirt
  const applicableDirt = dirt && (area ? dirt.area === area : !issue && !changed)
  if (changed) {
    return { verdict: 'unclear', sameArea: false, observation: german
      ? 'Der gemeldete Bereich hat sich während der Liveansicht geändert.' : 'The reported area changed during the live inspection.',
      ...(applicableDirt && { currentDirt: dirt }) }
  }
  if (dirt && !applicableDirt) {
    const { currentDirt: _stale, ...comparison } = result
    return comparison
  }
  return result
}

/** The comparison adapter supplies structured observations. Text, transcripts and generic inferred facts cannot authorize work. */
export function checkedCleanliness(world: WorldState, c: CaseState, result: LiveInspectionResult, deps: CoreDeps) {
  const raw = result.cleanlinessComparison
  if (!raw || c.liveSession?.status !== 'started' || c.liveSession.sessionId !== result.sessionId ||
      result.caseRef !== c.id || !['complete', 'guest_ended', 'cannot_see'].includes(result.endReason)) return undefined
  const source = raw.sourceTicketId ? world.tickets[raw.sourceTicketId as TicketState['id']] : undefined
  if (raw.sourceTicketId && (!ownCleaningWork(c, source) || !['maintenance', 'cleaning'].includes(source.team))) return undefined
  if (c.playbookId !== 'cleanliness' && !source) return undefined
  const clean = cleanerFor([c], deps, c.language)
  const line = (text: unknown) => typeof text === 'string' ? clean(text.replace(/\s+/g, ' ').trim()).slice(0, 200) : ''
  const directoryPhoto = deps.directory.getUnit(c.unitId)?.referenceMedia.find(m =>
    m.mediaId === raw.referenceMediaId && m.cleaningComparisonApproved === true)
  const before = raw.referencePurpose === 'before_work' && source ? beforePhoto(c, source, raw.referenceMediaId) : undefined
  const sourceValid = raw.referencePurpose === 'clean_reference' ? !!directoryPhoto && !source : !!before
  const observation = line(raw.observation)
  const matched = raw.sameArea === true && sourceValid && !!observation
  const verdict = matched && (raw.verdict === 'clean' || raw.verdict === 'dirty') ? raw.verdict : 'unclear'
  const current = raw.currentDirt
  const currentArea = line(current?.area)
  const currentObservation = line(current?.observation)
  return {
    verdict, sameArea: !!matched, observation, nextView: line(raw.nextView),
    ...(matched && raw.referenceMediaId ? { referenceMediaId: raw.referenceMediaId, referencePurpose: raw.referencePurpose } : {}),
    ...(matched && before && source ? { sourceTicketId: source.id } : {}),
    ...(matched && before ? { room: line(before.subject) } : matched && directoryPhoto ? { room: line(directoryPhoto.room) } : {}),
    ...(currentArea && currentObservation ? { currentDirt: { area: currentArea, observation: currentObservation } } : {}),
  } as const
}
