import type { CoreDeps, EventEnvelope, KnowledgeApi, NewEvent, QuestionAnswered, TicketWorkReported, WorldState } from '@core/contracts'
import { reactToAnswer } from './answers'
import { bundleKey, findOpenQuestion } from './bundle'
import { list } from './list'
import { lookupAttribute, precedents, resolve } from './lookup'
import { reactToWorkReport } from './reports'
import { proposeRules } from './rules'

function react(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[] {
  const payload = event.payload
  switch (payload.type) {
    case 'question.answered':
      return reactToAnswer(world, { ...event, payload } satisfies EventEnvelope<QuestionAnswered>, deps)
    case 'ticket.work_reported':
      return reactToWorkReport(world, { ...event, payload } satisfies EventEnvelope<TicketWorkReported>, deps)
    default:
      return []
  }
}

/**
 * What the back office and the craftsmen say, stored with a scope and reused: the most specific entry wins,
 * confirmed before reported; staff answers flow back into waiting cases; consistent decisions become precedents
 * and, once there are enough of them, a rule the back office can approve.
 */
export const knowledgeApi: KnowledgeApi = {
  react,
  resolve,
  lookupAttribute,
  bundleKey,
  findOpenQuestion,
  precedents,
  proposeRules,
  list,
}

export { normaliseTopic } from './bundle'
export { MIN_PRECEDENTS } from './rules'
