import type { CaseId, EventEnvelope, EventId, EventType, IsoTime, PayloadOf, WorldState } from '@core/contracts'
import { HANDLERS, isKnownEventType } from './handlers'
import { collectRefs } from './refs'
import { lookup } from './util'
import { emptyWorld } from './world'

function handle<T extends EventType>(type: T, world: WorldState, payload: PayloadOf<T>, at: IsoTime, id: EventId): WorldState {
  return HANDLERS[type](world, payload, at, id)
}

/** Every event that touches a case sets that case's lastSeq. This is the only place that does. */
function touch(cases: WorldState['cases'], caseIds: readonly CaseId[], seq: number): WorldState['cases'] {
  let next = cases
  for (const caseId of caseIds) {
    const current = lookup(next, caseId)
    if (current === undefined || current.lastSeq === seq) continue
    if (next === cases) next = { ...cases }
    next[caseId] = { ...current, lastSeq: seq }
  }
  return next
}

/** The fold step without the safety net of apply: throws on a malformed event. Exported for the tests. */
export function reduce(world: WorldState, event: EventEnvelope): WorldState {
  if (!isKnownEventType(event.payload.type)) return { ...world, seq: event.seq }
  if (event.payload.type === 'contractor.message_received' && event.payload.visitEvidence &&
    (event.actor.kind !== 'contractor' || event.actor.contractorId !== event.payload.contractorId)) {
    return { ...world, seq: event.seq }
  }
  const changed = handle(event.payload.type, world, event.payload, event.at, event.id)
  // Refs are taken from the world after the event, where a ticket created or merged by it is already linked.
  const touched = collectRefs(event.payload, changed).caseIds
  return { ...changed, cases: touch(changed.cases, touched, event.seq), seq: event.seq }
}

function seqOf(event: unknown, fallback: number): number {
  if (typeof event !== 'object' || event === null || !('seq' in event)) return fallback
  return typeof event.seq === 'number' ? event.seq : fallback
}

export function apply(world: WorldState, event: EventEnvelope): WorldState {
  try {
    return reduce(world, event)
  } catch {
    // Handlers build new objects and never write into the world, so a stored event that cannot be read
    // leaves nothing half-applied. It is skipped like an unknown event type instead of stopping the fold.
    return { ...world, seq: seqOf(event, world.seq) }
  }
}

export function replay(events: Iterable<EventEnvelope>): WorldState {
  let world = emptyWorld()
  for (const event of events) world = apply(world, event)
  return world
}
