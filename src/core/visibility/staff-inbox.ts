import { isoTime } from '@core/contracts'
import type {
  CaseState,
  EventEnvelope,
  IssueRow,
  IssueState,
  RuleProposalCard,
  StaffInboxView,
  StaffNotice,
  TicketState,
  ViewDeps,
  WorldState,
} from '@core/contracts'
import { buildingNameOf, isActiveTicket, lookup, oneLine, scopeLabel, unitLabelOf } from './shared'
import { STAFF_LANGUAGE } from './labels'
import { caseRow, compareCaseRows, compareQuestionCards, compareTicketRows, questionCard, ticketRow } from './staff-rows'
import { isAfter, minutesBetween } from './time'

/**
 * The back office's inbox. Security flags, knowledge conflicts and the interpretation of outside messages are
 * not part of the world (the fold ignores them on purpose), so they come from the log when the caller passes
 * recent events; everything else is derived from the world.
 */

const L = STAFF_LANGUAGE
const PRIORITY_ORDER: Record<IssueState['priority'], number> = { emergency: 0, high: 1, normal: 2, low: 3 }

function issueRow(issue: IssueState, deps: ViewDeps): IssueRow {
  const unitLabel = issue.unitId === undefined ? undefined : unitLabelOf(deps.directory, issue.unitId)
  const buildingId = issue.buildingId ?? (issue.unitId === undefined ? undefined : deps.directory.getUnit(issue.unitId)?.buildingId)
  return {
    issueKey: issue.issueKey,
    kind: issue.kind,
    category: issue.category,
    priority: issue.priority,
    summary: issue.summary,
    ...(unitLabel === undefined ? {} : { unitLabel }),
    ...(buildingId === undefined ? {} : { buildingName: buildingNameOf(deps.directory, buildingId) }),
    ...(issue.actBy === undefined ? {} : { actBy: issue.actBy }),
    status: issue.status,
    caseIds: [...issue.caseIds],
  }
}

function compareIssues(a: IssueRow, b: IssueRow): number {
  const open = (row: IssueRow): number => (row.status === 'open' ? 0 : 1)
  const actBy = (row: IssueRow): number => (row.actBy === undefined ? Number.POSITIVE_INFINITY : Date.parse(row.actBy))
  return open(a) - open(b) || PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || actBy(a) - actBy(b)
}

// ---------------------------------------------------------------------------------------------------
// Notices from the world
// ---------------------------------------------------------------------------------------------------

function incidentNotices(world: WorldState, deps: ViewDeps): StaffNotice[] {
  const merged = Object.values(world.tickets).filter((t) => t.mergedInto !== undefined)
  const bySurvivor = new Map<string, TicketState[]>()
  for (const t of merged) {
    if (t.mergedInto === undefined) continue
    bySurvivor.set(t.mergedInto, [...(bySurvivor.get(t.mergedInto) ?? []), t])
  }
  return [...bySurvivor.entries()].flatMap(([survivorId, absorbed]) => {
    const survivor = lookup(world.tickets, survivorId)
    if (survivor === undefined || !isActiveTicket(survivor)) return []
    const at = absorbed.map((t) => t.closedAt ?? t.updatedAt).sort().at(-1) ?? survivor.updatedAt
    const where = scopeLabel(survivor.scope, deps.directory, L)
    return [
      {
        id: `incident:${survivor.id}`,
        kind: 'incident',
        text: `Incident: ${absorbed.length + 1} reports merged into one ticket for ${where} (${survivor.caseIds.length} cases): ${oneLine(survivor.title, 100)}`,
        at,
        ticketId: survivor.id,
      },
    ]
  })
}

function handoverNotices(cases: CaseState[], deps: ViewDeps): StaffNotice[] {
  return cases
    .filter((c) => c.status === 'handed_over' && c.owner.kind === 'agent' && c.handover !== undefined)
    .map((c) => ({
      id: `handover:${c.id}`,
      kind: 'handover',
      text: `Handed over (${c.handover?.reason ?? 'unknown'}), nobody has taken it yet: ${unitLabelOf(deps.directory, c.unitId)}`,
      at: c.handover?.at ?? c.lastGuestActivityAt,
      caseId: c.id,
    }))
}

function silentContractorNotices(world: WorldState, deps: ViewDeps, now: Date): StaffNotice[] {
  const limit = deps.policyRules.contractor.escalateAfterMinutes
  return Object.values(world.tickets)
    .filter((t) => t.status === 'dispatched' && t.dispatchedAt !== undefined && minutesBetween(t.dispatchedAt, now) >= limit)
    .map((t) => {
      const who = t.contractorId === undefined ? 'The contractor' : (deps.directory.getContractor(t.contractorId)?.name ?? t.contractorId)
      const minutes = t.dispatchedAt === undefined ? limit : minutesBetween(t.dispatchedAt, now)
      return {
        id: `silent:${t.id}`,
        kind: 'contractor_silent',
        text: `${who} has not answered for ${minutes} min (${t.remindersSent} reminder(s)): ${oneLine(t.title, 80)}`,
        at: t.dispatchedAt ?? t.updatedAt,
        ticketId: t.id,
      }
    })
}

function longWaitNotices(world: WorldState, cases: CaseState[], deps: ViewDeps, now: Date): StaffNotice[] {
  const limit = deps.policyRules.signals.longWaitMinutes
  return cases.flatMap((c): StaffNotice[] => {
    const since = caseRow(world, c, deps).waitingSince
    // Nobody waits for us (the guest has the turn): an old long-wait signal is no notice any more.
    if (since === undefined) return []
    const signal = c.signals.findLast((s) => s.kind === 'long_wait' && !isAfter(since, s.at))
    const waitingForPeople = c.status === 'waiting_staff' || c.status === 'handed_over'
    const minutes = minutesBetween(since, now)
    if (signal === undefined && !(waitingForPeople && minutes >= limit)) return []
    return [
      {
        id: `long_wait:${c.id}`,
        kind: 'long_wait',
        text: `Guest in ${unitLabelOf(deps.directory, c.unitId)} has waited ${minutes} min for an answer`,
        at: signal?.at ?? since ?? c.lastGuestActivityAt,
        caseId: c.id,
      },
    ]
  })
}

function issueNotices(world: WorldState, deps: ViewDeps): StaffNotice[] {
  return Object.values(world.issues)
    .filter((issue) => issue.status === 'open')
    .map((issue) => {
      const where = issue.unitId === undefined ? '' : ` (${unitLabelOf(deps.directory, issue.unitId)})`
      return {
        id: `issue:${issue.issueKey}`,
        kind: 'proactive_issue',
        text: `Noticed before anyone reported it${where}: ${oneLine(issue.summary, 140)}`,
        at: issue.detectedAt,
        ...(issue.caseIds[0] === undefined ? {} : { caseId: issue.caseIds[0] }),
      }
    })
}

// ---------------------------------------------------------------------------------------------------
// Notices from the log
// ---------------------------------------------------------------------------------------------------

function logNotice(event: EventEnvelope, world: WorldState): StaffNotice | undefined {
  const p = event.payload
  switch (p.type) {
    case 'security.flagged':
      return {
        id: `security:${event.id}`,
        kind: 'security',
        text: `Security: ${p.kind.replace(/_/g, ' ')} (${p.detail})`,
        at: event.at,
        ...(p.caseId === undefined ? {} : { caseId: p.caseId }),
      }
    case 'knowledge.conflict_detected': {
      const existing = lookup(world.knowledge, p.existingId)
      const stored = existing === undefined ? 'stored value' : JSON.stringify(existing.value)
      return {
        id: `conflict:${event.id}`,
        kind: 'knowledge_conflict',
        text: `Conflicting answer for ${p.key}: ${stored} is stored, ${JSON.stringify(p.incomingValue)} came in. Please decide.`,
        at: event.at,
      }
    }
    case 'external.message_interpreted':
      if (!p.requiresDecision) return undefined
      return { id: `outside:${p.messageId}`, kind: 'outside_message', text: `Outside message needs a decision: ${oneLine(p.summary, 140)}`, at: event.at }
    default:
      return undefined
  }
}

/** Without the log, outside messages that need a decision are still visible through the case notes. */
function outsideNoticesFromNotes(cases: CaseState[]): StaffNotice[] {
  return cases.flatMap((c) =>
    c.notes
      .filter((n) => n.kind === 'external' && n.text.includes('decision needed'))
      .map((n) => ({
        id: `outside:${n.refId ?? `${c.id}:${n.at}`}`,
        kind: 'outside_message' as const,
        text: `${n.partyName ?? 'Outside party'}: ${oneLine(n.text, 140)}`,
        at: n.at,
        caseId: c.id,
      })),
  )
}

function uniqueById(notices: StaffNotice[]): StaffNotice[] {
  const byId = new Map<string, StaffNotice>()
  for (const notice of notices) if (!byId.has(notice.id)) byId.set(notice.id, notice)
  return [...byId.values()]
}

// ---------------------------------------------------------------------------------------------------

export function staffInbox(world: WorldState, deps: ViewDeps, events: readonly EventEnvelope[] = []): StaffInboxView {
  const now = deps.clock.now()
  const open = Object.values(world.cases).filter((c) => c.status !== 'resolved')
  const questions = Object.values(world.questions)
    .filter((q) => q.status === 'open')
    .map((q) => questionCard(world, q, deps.directory, now.getTime()))
    .sort(compareQuestionCards)
  const cases = open.map((c) => caseRow(world, c, deps)).sort(compareCaseRows)
  const tickets = Object.values(world.tickets)
    .filter(isActiveTicket)
    .map((t) => ticketRow(world, t, deps, events))
    .sort(compareTicketRows)
  const fromLog = events.map((e) => logNotice(e, world)).filter((n): n is StaffNotice => n !== undefined)
  const notices = uniqueById([
    ...fromLog,
    ...incidentNotices(world, deps),
    ...handoverNotices(open, deps),
    ...silentContractorNotices(world, deps, now),
    ...longWaitNotices(world, open, deps, now),
    ...issueNotices(world, deps),
    ...outsideNoticesFromNotes(open),
  ]).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  const ruleProposals: RuleProposalCard[] = Object.values(world.ruleProposals)
    .filter((r) => r.status === 'proposed')
    .map((r) => ({ ruleProposalId: r.id, text: r.text, basedOnCount: r.basedOn.length, proposedAt: r.proposedAt }))
  return {
    questions,
    cases,
    tickets,
    notices,
    ruleProposals,
    issues: Object.values(world.issues).map((issue) => issueRow(issue, deps)).sort(compareIssues),
    counts: {
      openCases: open.length,
      waitingGuests: open.filter((c) => c.status !== 'waiting_guest').length,
      openTickets: tickets.length,
      questionsOpen: questions.length,
    },
    updatedAt: isoTime(now),
  }
}
