import type { Actor, CoreDeps, EventEnvelope, KnowledgeStored, NewEvent } from '@core/contracts'

export const KNOWLEDGE_ACTOR: Actor = { kind: 'agent', component: 'knowledge' }

/** Wraps a payload as an event of this module, caused by the event being handled (if any). */
export function emit(payload: NewEvent['payload'], cause?: EventEnvelope): NewEvent {
  return cause === undefined ? { actor: KNOWLEDGE_ACTOR, payload } : { actor: KNOWLEDGE_ACTOR, causedBy: cause.id, payload }
}

export function storedEvent(deps: CoreDeps, fields: Omit<KnowledgeStored, 'type' | 'knowledgeId'>, cause: EventEnvelope): NewEvent {
  return emit({ type: 'knowledge.stored', knowledgeId: deps.ids.next('knowledge'), ...fields }, cause)
}
