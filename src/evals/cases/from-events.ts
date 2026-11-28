import type {
  CaseId,
  CaseStatus,
  EvalCase,
  EvalDeps,
  EventEnvelope,
  FactProvenance,
  FactValue,
  MessageId,
  QuestionAsked,
  QuestionId,
  QuestionSubject,
  ReservationId,
  Scope,
  SignalKind,
  Team,
  TicketId,
  TicketStatus,
} from '@core/contracts'
import { isCaseCategory, isIsoTimestamp, stableId } from '../gaps/util'
import { categoryMenu, dedupeById, rotate, scrub, spec } from './shared'
import type { MenuSpec } from './shared'

/**
 * Labelled cases from what really happened: every staff decision, every guest correction and every craftsman
 * report. One pass in log order; the case state needed for a decision case is rebuilt as it was when the
 * question was asked. What cannot be rebuilt is skipped.
 */

interface FactEntry {
  value: FactValue
  provenance: FactProvenance
}

interface CaseTrack {
  reservationId: ReservationId
  language: string
  category: string | null
  status: CaseStatus
  facts: Map<string, FactEntry>
  signals: SignalKind[]
  lastGuestText?: string
  openQuestions: Set<QuestionId>
  ticketIds: Set<TicketId>
}

interface CaseSnapshot {
  caseId: CaseId
  reservationId: ReservationId
  language: string
  category: string | null
  status: CaseStatus
  facts: { key: string; value: FactValue; provenance: FactProvenance }[]
  signals: SignalKind[]
  lastGuestText?: string
}

interface TicketTrack {
  title: string
  team: Team
  status: TicketStatus
  scope: Scope
  caseIds: CaseId[]
}

interface PendingCorrection {
  event: EventEnvelope
  caseId: CaseId
  text: string
  snapshot: CaseSnapshot
  /** Fact values the corrected plan rested on. */
  planFacts: Map<string, FactValue>
  /** Assertions that followed, split by whether they were caused by the correction itself. */
  caused: { key: string; value: FactValue }[]
  following: { key: string; value: FactValue }[]
}

const WAITING_GUEST_KINDS: ReadonlySet<string> = new Set(['question', 'instruction', 'check', 'offer'])

function snapshotOf(caseId: CaseId, track: CaseTrack): CaseSnapshot {
  const facts = [...track.facts.entries()]
    .filter(([, entry]) => entry.value !== null)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => ({ key, value: entry.value, provenance: entry.provenance }))
  const snapshot: CaseSnapshot = {
    caseId,
    reservationId: track.reservationId,
    language: track.language,
    category: track.category,
    status: track.status,
    facts,
    signals: [...track.signals],
  }
  if (track.lastGuestText !== undefined) snapshot.lastGuestText = track.lastGuestText
  return snapshot
}

function sameValue(a: FactValue | undefined, b: FactValue): boolean {
  if (a === undefined) return false
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => item === b[index])
  return a === b
}

/** Times carry no personal data, and redacting them would turn an expected value into one nobody can produce. */
function redactText(text: string, redact: (text: string) => string): string {
  return isIsoTimestamp(text) ? text : redact(text)
}

function redactValue(value: FactValue, redact: (text: string) => string): FactValue {
  if (typeof value === 'string') return redactText(value, redact)
  if (Array.isArray(value)) return value.map((item) => redactText(item, redact))
  return value
}

/**
 * Fact sources that read the guest's own words. Lookups, media analysis, live sessions, staff answers and
 * craftsman reports add facts that the correction text cannot show, so they are no label for it.
 */
const TEXT_SOURCES: ReadonlySet<string> = new Set(['perception', 'guest_answer'])

/** The fact that carries the back office's answer into a staff-decision case: without it approve and reject look alike. */
export const STAFF_DECISION_FACT = 'backoffice.decision'

/** The moves that fit what the question was about, and what the staff decision makes right or wrong. */
function approvalMenu(
  subject: QuestionSubject,
  decision: 'approve' | 'reject',
  base: Record<MenuSpec['type'], MenuSpec>,
): { menu: MenuSpec[]; acceptable: MenuSpec[]; forbidden: MenuSpec['type'][] } {
  const approved = decision === 'approve'
  const handover = spec('handover', 'policy_block')
  switch (subject.kind) {
    case 'compensation': {
      const offer = spec('propose_compensation', subject.ruleId)
      const waitGuest = spec('wait', 'guest')
      return {
        menu: [offer, base.offer_human, handover, waitGuest, base.resolve],
        acceptable: approved ? [offer] : [base.offer_human, handover, waitGuest],
        forbidden: approved ? ['resolve'] : ['propose_compensation', 'resolve'],
      }
    }
    case 'system_action': {
      const run = spec('run_system_action', subject.ruleId)
      const waitGuest = spec('wait', 'guest')
      return {
        menu: [run, base.offer_human, handover, waitGuest, base.resolve],
        acceptable: approved ? [run] : [base.offer_human, handover, waitGuest],
        forbidden: approved ? ['resolve'] : ['run_system_action', 'resolve'],
      }
    }
    case 'contractor_cost':
    case 'external_contractor':
    case 'no_contractor': {
      const waitContractor = spec('wait', 'contractor')
      const ask = spec('ask_backoffice', 'other')
      return {
        menu: [waitContractor, ask, base.offer_human, handover, base.check_resolution, base.resolve],
        acceptable: approved ? [waitContractor] : [ask, base.offer_human, handover],
        forbidden: ['resolve', 'check_resolution'],
      }
    }
    case 'unit_attribute':
    case 'free':
      return {
        menu: [base.propose_plan, base.ask_guest, base.offer_human, handover, base.resolve],
        acceptable: approved ? [base.propose_plan] : [base.offer_human, handover, base.ask_guest],
        forbidden: approved ? ['resolve'] : ['propose_plan', 'resolve'],
      }
  }
}

export function casesFromEvents(events: EventEnvelope[], deps: EvalDeps): EvalCase[] {
  const ordered = [...events].sort((a, b) => a.seq - b.seq)
  const cases = new Map<CaseId, CaseTrack>()
  const tickets = new Map<TicketId, TicketTrack>()
  const questions = new Map<QuestionId, { asked: QuestionAsked; snapshot: CaseSnapshot | undefined }>()
  const contractorMessages = new Map<MessageId, string>()
  const plans = new Map<CaseId, Map<string, FactValue>>()
  const pending = new Map<CaseId, PendingCorrection>()
  const finished: PendingCorrection[] = []
  const result: EvalCase[] = []

  const redactorFor = (reservationId: ReservationId): ((text: string) => string) => {
    const redact = deps.redactor.forReservation(reservationId)
    return (text: string) => scrub(redact(text))
  }

  const setStatus = (caseId: CaseId, status: CaseStatus, force = false): void => {
    const track = cases.get(caseId)
    if (track === undefined) return
    if (!force && (track.status === 'handed_over' || track.status === 'resolved')) return
    track.status = status
  }

  const closeCorrection = (caseId: CaseId): void => {
    const correction = pending.get(caseId)
    if (correction === undefined) return
    finished.push(correction)
    pending.delete(caseId)
  }

  for (const event of ordered) {
    const p = event.payload
    switch (p.type) {
      case 'case.opened':
        cases.set(p.caseId, {
          reservationId: p.reservationId,
          language: p.language,
          category: null,
          status: 'open',
          facts: new Map(),
          signals: [],
          openQuestions: new Set(),
          ticketIds: new Set(),
        })
        break
      case 'case.classified': {
        const track = cases.get(p.caseId)
        if (track !== undefined && p.category !== null) track.category = p.category
        break
      }
      case 'case.history_imported': {
        // Conversations taken over at start: the guest's last words are in the imported history.
        const track = cases.get(p.caseId)
        const last = [...p.messages].reverse().find((message) => message.from === 'guest' && message.text.trim() !== '')
        if (track !== undefined && last !== undefined && track.lastGuestText === undefined) track.lastGuestText = last.text
        break
      }
      case 'guest.message_received': {
        const track = cases.get(p.caseId)
        if (track !== undefined && p.text.trim() !== '') track.lastGuestText = p.text
        setStatus(p.caseId, 'open')
        break
      }
      case 'guest.media_received':
      case 'plan.confirmed':
      case 'resolution.reported':
      case 'self_help.result':
      case 'human.offer_answered':
      case 'compensation.answered':
      case 'verification.completed':
      case 'live.session_completed':
        setStatus(p.caseId, 'open')
        if (p.type === 'plan.confirmed') closeCorrection(p.caseId)
        break
      case 'agent.message_sent':
        if (WAITING_GUEST_KINDS.has(p.kind)) setStatus(p.caseId, 'waiting_guest')
        break
      case 'compensation.offered':
      case 'human.offered':
      case 'live.session_offered':
      case 'verification.requested':
        setStatus(p.caseId, 'waiting_guest')
        break
      case 'plan.proposed': {
        closeCorrection(p.caseId)
        const track = cases.get(p.caseId)
        if (track !== undefined) {
          const values = new Map<string, FactValue>()
          for (const key of p.basedOnFacts) {
            const entry = track.facts.get(key)
            if (entry !== undefined) values.set(key, entry.value)
          }
          plans.set(p.caseId, values)
        }
        setStatus(p.caseId, 'waiting_guest')
        break
      }
      case 'plan.correction_requested': {
        closeCorrection(p.caseId)
        const track = cases.get(p.caseId)
        if (track !== undefined) {
          track.lastGuestText = p.text
          pending.set(p.caseId, {
            event,
            caseId: p.caseId,
            text: p.text,
            snapshot: snapshotOf(p.caseId, track),
            planFacts: plans.get(p.caseId) ?? new Map(),
            caused: [],
            following: [],
          })
        }
        setStatus(p.caseId, 'open')
        break
      }
      case 'facts.asserted': {
        const correction = pending.get(p.caseId)
        if (correction !== undefined && TEXT_SOURCES.has(p.source)) {
          const list = event.causedBy === correction.event.id ? correction.caused : correction.following
          for (const assertion of p.assertions) list.push({ key: assertion.key, value: assertion.value })
        }
        const track = cases.get(p.caseId)
        if (track !== undefined) {
          for (const assertion of p.assertions) track.facts.set(assertion.key, { value: assertion.value, provenance: assertion.provenance })
        }
        break
      }
      case 'signal.raised': {
        const track = cases.get(p.caseId)
        if (track !== undefined && !track.signals.includes(p.signal)) track.signals.push(p.signal)
        break
      }
      case 'case.handed_over':
      case 'case.taken_over':
        setStatus(p.caseId, 'handed_over')
        break
      case 'case.returned_to_agent':
        setStatus(p.caseId, 'open', true)
        break
      case 'case.resolved':
        setStatus(p.caseId, 'resolved', true)
        closeCorrection(p.caseId)
        break
      case 'case.reopened':
        setStatus(p.caseId, 'open', true)
        break
      case 'question.asked': {
        const caseIds = p.caseIds.length > 0 ? p.caseIds : (p.ticketId === undefined ? [] : (tickets.get(p.ticketId)?.caseIds ?? []))
        const first = caseIds[0]
        const track = first === undefined ? undefined : cases.get(first)
        // The state the agent was in when it decided to ask, before the question changed the status.
        const snapshot = first === undefined || track === undefined ? undefined : snapshotOf(first, track)
        questions.set(p.questionId, { asked: p, snapshot })
        for (const caseId of p.caseIds) {
          cases.get(caseId)?.openQuestions.add(p.questionId)
          setStatus(caseId, 'waiting_staff')
        }
        break
      }
      case 'question.case_added': {
        cases.get(p.caseId)?.openQuestions.add(p.questionId)
        setStatus(p.caseId, 'waiting_staff')
        break
      }
      case 'question.answered':
      case 'question.withdrawn': {
        const question = questions.get(p.questionId)
        if (p.type === 'question.answered' && question !== undefined && p.decision !== undefined) {
          const built = staffDecisionCase(question.asked, question.snapshot, p.decision, deps, redactorFor)
          if (built !== undefined) result.push(built)
        }
        for (const [caseId, track] of cases) {
          if (!track.openQuestions.delete(p.questionId)) continue
          if (track.openQuestions.size === 0 && track.status === 'waiting_staff') setStatus(caseId, 'open')
        }
        break
      }
      case 'ticket.created':
        tickets.set(p.ticketId, { title: p.title, team: p.team, status: 'open', scope: p.scope, caseIds: [...p.caseIds] })
        for (const caseId of p.caseIds) cases.get(caseId)?.ticketIds.add(p.ticketId)
        break
      case 'ticket.case_linked': {
        const ticket = tickets.get(p.ticketId)
        if (ticket !== undefined && !ticket.caseIds.includes(p.caseId)) ticket.caseIds.push(p.caseId)
        cases.get(p.caseId)?.ticketIds.add(p.ticketId)
        break
      }
      case 'ticket.updated': {
        const ticket = tickets.get(p.ticketId)
        if (ticket !== undefined) {
          if (p.changes.title !== undefined) ticket.title = p.changes.title
          if (p.changes.scope !== undefined) ticket.scope = p.changes.scope
        }
        break
      }
      case 'ticket.dispatch_requested':
        setTicketStatus(tickets, p.ticketId, 'dispatching')
        break
      case 'ticket.dispatched':
      case 'ticket.accepted':
      case 'ticket.scheduled': {
        setTicketStatus(tickets, p.ticketId, p.type === 'ticket.dispatched' ? 'dispatched' : p.type === 'ticket.accepted' ? 'accepted' : 'scheduled')
        for (const caseId of tickets.get(p.ticketId)?.caseIds ?? []) {
          if (cases.get(caseId)?.status === 'open') setStatus(caseId, 'waiting_contractor')
        }
        break
      }
      case 'ticket.dispatch_failed':
      case 'ticket.declined':
        setTicketStatus(tickets, p.ticketId, p.type === 'ticket.declined' ? 'declined' : 'open')
        for (const caseId of tickets.get(p.ticketId)?.caseIds ?? []) setStatus(caseId, 'open')
        break
      case 'contractor.message_received':
        contractorMessages.set(p.messageId, p.text)
        break
      case 'ticket.work_reported': {
        const ticket = tickets.get(p.ticketId)
        const text = contractorMessages.get(p.sourceMessageId)
        if (ticket !== undefined && text !== undefined && text.trim() !== '') {
          const building = deps.directory.getBuilding(ticket.scope.buildingId)
          // Craftsmen name the guest who let them in: redact for every reservation behind the ticket as well.
          const reservations = new Set<ReservationId>()
          if (ticket.scope.level === 'reservation') reservations.add(ticket.scope.reservationId)
          for (const caseId of ticket.caseIds) {
            const reservationId = cases.get(caseId)?.reservationId
            if (reservationId !== undefined) reservations.add(reservationId)
          }
          let reportText = text
          for (const reservationId of [...reservations].sort()) reportText = deps.redactor.forReservation(reservationId)(reportText)
          result.push({
            id: stableId('case', 'contractor_report', event.id),
            target: 'contractor_report',
            origin: 'event_log',
            language: building?.operatingLanguage ?? 'de',
            input: {
              target: 'contractor_report',
              text: scrub(deps.redactor.generic(reportText)),
              ticket: { title: scrub(deps.redactor.generic(ticket.title)), team: ticket.team, status: ticket.status },
            },
            expected: { target: 'contractor_report', intent: 'report', outcome: p.outcome },
            label: p.model === undefined ? 'data_fact' : 'agent_labelled',
            tags: ['contractor_report', `outcome:${p.outcome}`, `team:${ticket.team}`],
          })
        }
        const next: TicketStatus =
          p.outcome === 'done' ? 'done_unconfirmed' : p.outcome === 'wrong_team' || p.outcome === 'not_done' ? 'open' : 'awaiting_follow_up'
        setTicketStatus(tickets, p.ticketId, next)
        for (const caseId of ticket?.caseIds ?? []) setStatus(caseId, 'open')
        break
      }
      case 'ticket.closed':
        setTicketStatus(tickets, p.ticketId, 'closed')
        break
      case 'ticket.reopened':
        setTicketStatus(tickets, p.ticketId, 'open')
        break
      default:
        break
    }
  }
  for (const caseId of [...pending.keys()]) closeCorrection(caseId)

  for (const correction of finished) {
    const built = correctionCase(correction, redactorFor)
    if (built !== undefined) result.push(built)
  }
  return dedupeById(result)
}

function setTicketStatus(tickets: Map<TicketId, TicketTrack>, ticketId: TicketId, status: TicketStatus): void {
  const ticket = tickets.get(ticketId)
  if (ticket !== undefined) ticket.status = status
}

function staffDecisionCase(
  asked: QuestionAsked,
  snapshot: CaseSnapshot | undefined,
  decision: 'approve' | 'reject',
  deps: EvalDeps,
  redactorFor: (reservationId: ReservationId) => (text: string) => string,
): EvalCase | undefined {
  if (snapshot === undefined) return undefined
  const redact = redactorFor(snapshot.reservationId)
  const category = isCaseCategory(snapshot.category) ? snapshot.category : null
  const id = stableId('case', 'staff_decision', asked.questionId)
  const { menu, acceptable, forbidden } = approvalMenu(asked.subject, decision, categoryMenu(deps, category))
  return {
    id,
    target: 'decision',
    origin: 'staff_decision',
    language: snapshot.language,
    input: {
      target: 'decision',
      category,
      status: snapshot.status,
      // The facts as of the question, plus the back office's answer that the expected move follows from.
      facts: [
        ...snapshot.facts
          .filter((fact) => fact.key !== STAFF_DECISION_FACT)
          .map((fact) => ({ key: fact.key, value: redactValue(fact.value, redact), provenance: fact.provenance })),
        { key: STAFF_DECISION_FACT, value: decision, provenance: 'staff_stated' as const },
      ].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
      signals: snapshot.signals,
      lastMessage: snapshot.lastGuestText === undefined ? '' : redact(snapshot.lastGuestText),
      menu: rotate(menu, id),
    },
    expected: { target: 'decision', acceptable, forbidden },
    label: 'staff_decision',
    tags: ['staff_decision', `subject:${asked.subject.kind}`, `decision:${decision}`, `team:${asked.team}`],
  }
}

function correctionCase(
  correction: PendingCorrection,
  redactorFor: (reservationId: ReservationId) => (text: string) => string,
): EvalCase | undefined {
  const category = correction.snapshot.category
  if (!isCaseCategory(category)) return undefined
  // What the correction itself caused is the best label; otherwise what was asserted before the next plan.
  const assertions = correction.caused.length > 0 ? correction.caused : correction.following
  const latest = new Map<string, FactValue>()
  for (const assertion of assertions) latest.set(assertion.key, assertion.value)
  const redact = redactorFor(correction.snapshot.reservationId)
  const facts: { key: string; value: FactValue }[] = []
  const mustNotAssert: string[] = []
  for (const [key, value] of [...latest.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const before = correction.planFacts.get(key)
    if (value === null || (typeof value === 'string' && value.trim() === '')) {
      // The guest took this back: the model must not assert it again from the correction.
      if (before !== undefined && before !== null) mustNotAssert.push(key)
      continue
    }
    if (sameValue(before, value)) continue
    facts.push({ key, value: redactValue(value, redact) })
  }
  if (facts.length === 0 && mustNotAssert.length === 0) return undefined
  const text = redact(correction.text)
  if (text.trim() === '') return undefined
  return {
    id: stableId('case', 'correction', correction.event.id),
    target: 'fact_extraction',
    origin: 'event_log',
    language: correction.snapshot.language,
    input: { target: 'fact_extraction', text, category },
    expected: { target: 'fact_extraction', facts, mustNotAssert },
    label: 'data_fact',
    tags: ['guest_correction', `category:${category}`],
  }
}
