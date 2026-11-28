import type {
  AnalyticsEvent,
  CaseId,
  CaseState,
  EventEnvelope,
  EventPayload,
  IsoTime,
  Pseudonymizer,
  QuestionState,
  TicketState,
  WorldState,
} from '@core/contracts'
import { lookup } from './shared'
import { minutesBetween } from './time'

/**
 * One analytics row per event worth counting. Only closed-vocabulary labels and numbers: no text written by a
 * person, no names, no contact data; people appear only as pseudonyms. Ids of cases, tickets, questions,
 * units and buildings are not personal data and stay as they are.
 */

/** Closed-vocabulary values only: anything else (free text that slipped into a field) is dropped. */
const VOCABULARY = /^[A-Za-z0-9][\w.:/-]{0,63}$/

type Labels = Record<string, string>
type Numbers = Record<string, number>

function labels(entries: Record<string, string | undefined>): Labels {
  const out: Labels = {}
  for (const [key, value] of Object.entries(entries)) if (value !== undefined && VOCABULARY.test(value)) out[key] = value
  return out
}

function numbers(entries: Record<string, number | undefined>): Numbers {
  const out: Numbers = {}
  for (const [key, value] of Object.entries(entries)) if (value !== undefined && Number.isFinite(value)) out[key] = value
  return out
}

interface Facts {
  labels?: Record<string, string | undefined>
  numbers?: Record<string, number | undefined>
  caseId?: CaseId
  ticket?: TicketState
  question?: QuestionState
  category?: string
}

/** Nobody had to step in: no back-office question and no person on the case. */
function autonomous(c: CaseState): number {
  const staffWrote = c.transcript.some((m) => m.from === 'staff' && m.historical !== true)
  return c.questionIds.length === 0 && c.handover === undefined && c.owner.kind === 'agent' && !staffWrote ? 1 : 0
}

function onTime(at: IsoTime, ticket: TicketState | undefined): number | undefined {
  const deadline = ticket?.window?.to ?? ticket?.dueBy
  if (deadline === undefined) return undefined
  return Date.parse(at) <= Date.parse(deadline) ? 1 : 0
}

function ticketFacts(p: EventPayload, at: IsoTime, world: WorldState): Facts | undefined {
  switch (p.type) {
    case 'ticket.created':
    case 'ticket.updated':
    case 'ticket.case_linked':
    case 'ticket.dispatch_requested':
    case 'ticket.dispatched':
    case 'ticket.dispatch_failed':
    case 'ticket.declined':
    case 'ticket.scheduled':
    case 'ticket.reopened':
    case 'ticket.reminder_sent': {
      const ticket = lookup(world.tickets, p.ticketId)
      return { ...(ticket === undefined ? {} : { ticket }), labels: { status: ticket?.status, ...(p.type === 'ticket.scheduled' ? { source: p.source } : {}) } }
    }
    case 'ticket.accepted': {
      const ticket = lookup(world.tickets, p.ticketId)
      const since = ticket?.dispatchedAt
      return { ...(ticket === undefined ? {} : { ticket }), labels: { status: ticket?.status }, numbers: { minutes_to_accept: since === undefined ? undefined : minutesBetween(since, at) } }
    }
    case 'ticket.work_reported': {
      const ticket = lookup(world.tickets, p.ticketId)
      return {
        ...(ticket === undefined ? {} : { ticket }),
        labels: { outcome: p.outcome, status: ticket?.status, model: p.model?.model },
        numbers: { confidence: p.confidence, on_time: p.outcome === 'done' ? onTime(at, ticket) : undefined, amount_minor: p.details.costEstimate?.amountMinor },
      }
    }
    case 'ticket.closed': {
      const ticket = lookup(world.tickets, p.ticketId)
      return { ...(ticket === undefined ? {} : { ticket }), labels: { reason: p.reason, status: ticket?.status } }
    }
    case 'ticket.merged': {
      const ticket = lookup(world.tickets, p.survivorTicketId)
      return { ...(ticket === undefined ? {} : { ticket }), labels: { status: ticket?.status }, numbers: { merged_count: p.mergedTicketIds.length } }
    }
    case 'contractor.message_received': {
      const ticket = p.ticketId === undefined ? undefined : lookup(world.tickets, p.ticketId)
      return { ...(ticket === undefined ? {} : { ticket }), labels: { via: p.wasVoice ? 'voice' : 'text' }, numbers: { media_count: p.mediaIds.length } }
    }
    default:
      return undefined
  }
}

function caseFacts(p: EventPayload, at: IsoTime, world: WorldState): Facts | undefined {
  if (!('caseId' in p) || p.caseId === undefined) return undefined
  const c = lookup(world.cases, p.caseId)
  const base: Facts = { caseId: p.caseId }
  switch (p.type) {
    case 'case.opened':
      return { ...base, labels: { source: p.source ?? 'guest', channel: p.channel, language: p.language } }
    case 'case.classified':
      return { ...base, labels: { model: p.model.model }, numbers: { confidence: p.confidence }, ...(p.category === null ? {} : { category: p.category }) }
    case 'facts.asserted':
      return { ...base, labels: { source: p.source, model: p.model?.model }, numbers: { facts: p.assertions.length } }
    case 'media.analyzed':
      return { ...base, labels: { outcome: p.verdict, model: p.model.model }, numbers: { findings: p.findings.length } }
    case 'finding.confirmed':
      return { ...base, labels: { outcome: p.confirmed ? 'confirmed' : 'rejected' } }
    case 'decision.recorded':
      return {
        ...base,
        labels: { outcome: p.policy.outcome, action: p.chosen.type, status: p.executed ? 'executed' : 'not_executed', reason: p.fallback, model: p.model.model },
        numbers: { confidence: p.confidence, allowed_count: p.allowed.length },
      }
    case 'agent.message_sent':
      return { ...base, labels: { kind: p.kind } }
    case 'self_help.result':
      return { ...base, labels: { outcome: p.worked === true ? 'worked' : p.worked === false ? 'did_not_work' : 'unclear', step: p.stepId } }
    case 'case.resolved':
      return {
        ...base,
        labels: { outcome: p.confirmedBy },
        numbers: {
          minutes_to_resolve: c === undefined ? undefined : minutesBetween(c.openedAt, at),
          reopened: c === undefined ? undefined : c.resolution.reopenCount > 0 ? 1 : 0,
          autonomous: c === undefined ? undefined : autonomous(c),
        },
      }
    case 'case.reopened':
      return { ...base, labels: { reason: p.reason }, numbers: { reopened: 1 } }
    case 'case.handed_over':
      return { ...base, labels: { reason: p.reason } }
    case 'signal.raised':
      return { ...base, labels: { reason: p.signal }, numbers: { level: p.level } }
    case 'compensation.proposed':
      return { ...base, labels: { outcome: p.policy.outcome, kind: p.kind }, numbers: { amount_minor: p.requested.amountMinor } }
    case 'compensation.decided':
      return { ...base, labels: { outcome: p.approved ? 'approved' : 'rejected', status: p.by === 'policy' ? 'policy' : 'staff' }, numbers: { amount_minor: p.amount.amountMinor } }
    case 'compensation.offered':
      return { ...base, numbers: { amount_minor: p.amount.amountMinor } }
    case 'compensation.answered':
      return { ...base, labels: { outcome: p.accepted ? 'accepted' : 'declined' } }
    case 'verification.completed':
      return { ...base, labels: { outcome: p.ok ? 'passed' : 'failed', reason: p.purpose }, numbers: { attempts: p.attempts } }
    case 'system_action.completed':
      return { ...base, labels: { outcome: p.ok ? 'done' : 'failed', action: p.action, reason: p.detail } }
    case 'live.session_completed':
      return { ...base, labels: { outcome: p.endReason }, numbers: { stills: p.stillIds.length, clips: p.clipIds.length } }
    case 'resolution.reported':
      return { ...base, labels: { outcome: p.worked ? 'worked' : 'did_not_work' } }
    case 'plan.confirmed':
    case 'plan.proposed':
    case 'human.offered':
    case 'human.offer_answered':
    case 'human.requested':
    case 'case.taken_over':
    case 'case.returned_to_agent':
    case 'guest.message_received':
    case 'guest.media_received':
    case 'live.session_offered':
    case 'live.session_started':
    case 'verification.requested':
    case 'resolution.check_sent':
    case 'self_help.attempted':
      return { ...base, labels: { status: c?.status } }
    case 'security.flagged':
      return { ...base, labels: { kind: p.kind } }
    default:
      return undefined
  }
}

function officeFacts(p: EventPayload, world: WorldState): Facts | undefined {
  switch (p.type) {
    case 'question.asked': {
      const question = lookup(world.questions, p.questionId)
      return { ...(question === undefined ? {} : { question }), labels: { kind: p.kind, status: p.urgency }, numbers: { amount_minor: p.amount?.amountMinor } }
    }
    case 'question.answered': {
      const question = lookup(world.questions, p.questionId)
      const waited = question?.answer === undefined ? undefined : minutesBetween(question.askedAt, question.answer.at)
      return { ...(question === undefined ? {} : { question }), labels: { outcome: p.decision, status: p.via, kind: p.store.as }, numbers: { minutes_to_answer: waited, amount_minor: p.amount?.amountMinor } }
    }
    case 'question.withdrawn': {
      const question = lookup(world.questions, p.questionId)
      return { ...(question === undefined ? {} : { question }), labels: { reason: p.reason } }
    }
    case 'issue.detected':
      return { labels: { kind: p.kind }, category: p.category }
    case 'issue.resolved':
      return { labels: { reason: p.reason } }
    case 'external.message_interpreted':
      return { labels: { kind: p.intent, outcome: p.requiresDecision ? 'decision_needed' : 'information', model: p.model?.model }, numbers: { confidence: p.confidence } }
    case 'device.event_received':
      return { labels: { kind: p.kind }, numbers: { battery: p.batteryLevel } }
    case 'knowledge.stored':
      return { labels: { kind: p.kind, status: p.trust, scope: p.scope.level } }
    case 'rule.decided':
      return { labels: { outcome: p.approved ? 'approved' : 'rejected' } }
    case 'security.flagged':
      return { labels: { kind: p.kind } }
    default:
      return undefined
  }
}

function placeOf(p: EventPayload, facts: Facts, world: WorldState): { unitId?: string; buildingId?: string } {
  const c = facts.caseId === undefined ? undefined : lookup(world.cases, facts.caseId)
  if (c !== undefined) return { unitId: c.unitId, buildingId: c.buildingId }
  const scope = facts.ticket?.scope
  if (scope !== undefined) return { ...(scope.level === 'building' ? {} : { unitId: scope.unitId }), buildingId: scope.buildingId }
  if (p.type === 'issue.detected' || p.type === 'device.event_received') {
    return { ...(p.unitId === undefined ? {} : { unitId: p.unitId }), ...(p.buildingId === undefined ? {} : { buildingId: p.buildingId }) }
  }
  return {}
}

function people(event: EventEnvelope, facts: Facts, world: WorldState, pseudonymizer: Pseudonymizer): Partial<AnalyticsEvent> {
  const out: Partial<AnalyticsEvent> = {}
  const c = facts.caseId === undefined ? undefined : lookup(world.cases, facts.caseId)
  const actor = event.actor
  const reservationId = c?.reservationId ?? (actor.kind === 'guest' ? actor.reservationId : undefined)
  if (reservationId !== undefined) out.reservationKey = pseudonymizer.pseudonym('reservation', reservationId)
  const p = event.payload
  const contractorId = actor.kind === 'contractor' ? actor.contractorId : 'contractorId' in p ? p.contractorId : facts.ticket?.contractorId
  if (contractorId !== undefined) out.contractorKey = pseudonymizer.pseudonym('contractor', contractorId)
  const staffId = actor.kind === 'staff' ? actor.staffId : 'staffId' in p ? p.staffId : undefined
  if (staffId !== undefined) out.staffKey = pseudonymizer.pseudonym('staff', staffId)
  return out
}

export function toAnalyticsEvent(event: EventEnvelope, world: WorldState, pseudonymizer: Pseudonymizer): AnalyticsEvent | null {
  const p = event.payload
  const facts = ticketFacts(p, event.at, world) ?? caseFacts(p, event.at, world) ?? officeFacts(p, world)
  if (facts === undefined) return null
  const ticket = facts.ticket
  const question = facts.question
  const caseId = facts.caseId ?? ticket?.caseIds[0] ?? question?.caseIds[0]
  const withCase: Facts = caseId === undefined ? facts : { ...facts, caseId }
  const c = caseId === undefined ? undefined : lookup(world.cases, caseId)
  const category = facts.category ?? ticket?.category ?? c?.category ?? undefined
  const team = ticket?.team ?? question?.team
  const priority = ticket?.priority ?? (p.type === 'issue.detected' ? p.priority : undefined)
  return {
    eventId: event.id,
    seq: event.seq,
    at: event.at,
    type: p.type,
    actorKind: event.actor.kind,
    ...(caseId === undefined ? {} : { caseId }),
    ...(ticket === undefined ? {} : { ticketId: ticket.id }),
    ...(question === undefined ? {} : { questionId: question.id }),
    ...placeOf(p, withCase, world),
    ...people(event, withCase, world, pseudonymizer),
    ...(category === undefined ? {} : { category }),
    ...(team === undefined ? {} : { team }),
    ...(ticket === undefined ? {} : { scopeLevel: ticket.scope.level }),
    ...(priority === undefined ? {} : { priority }),
    labels: labels(facts.labels ?? {}),
    numbers: numbers(facts.numbers ?? {}),
  }
}
