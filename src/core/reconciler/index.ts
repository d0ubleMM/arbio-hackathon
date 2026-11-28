import type { CoreDeps, EventEnvelope, EventId, NewEvent, ReconcilerApi, WorldState } from '@core/contracts'
import { asId, isoTime } from '@core/contracts'
import { pickContractor } from './contractors'
import { dispatchPhase } from './dispatch'
import { incidentPhase } from './incidents'
import { dedupeKey } from './keys'
import { buildingSystemPhase, equipmentQuestionPhase, onCallAlertPhase, withdrawPhase } from './questions'
import { react } from './react'
import { tick } from './tick'
import { ticketPhase } from './tickets'

/**
 * The reconciler: tickets are derived, not written.
 *
 * reconcile runs its phases (tickets, incidents, stale questions, equipment questions, building systems,
 * dispatch, on-call alerts) on a local copy of the world, folding each phase's events in before the next phase looks, until
 * nothing changes. Its result therefore already contains everything the world asks for: once those events are
 * stored, calling it again returns [].
 */

type Phase = (world: WorldState, deps: CoreDeps) => NewEvent[]

const PHASES: readonly Phase[] = [ticketPhase, incidentPhase, withdrawPhase, equipmentQuestionPhase, buildingSystemPhase, dispatchPhase, onCallAlertPhase]

/** Enough for create -> merge -> update -> dispatch; a guard against a rule set that never settles. */
const MAX_ROUNDS = 6

function foldLocally(world: WorldState, events: readonly NewEvent[], deps: CoreDeps, counter: { n: number }): WorldState {
  const at = isoTime(deps.clock.now())
  let next = world
  for (const event of events) {
    counter.n += 1
    const envelope: EventEnvelope = { id: asId<EventId>(`reconciler-local-${counter.n}`), seq: next.seq + 1, at, actor: event.actor, payload: event.payload }
    next = deps.state.apply(next, envelope)
  }
  return next
}

function reconcile(world: WorldState, deps: CoreDeps): NewEvent[] {
  const all: NewEvent[] = []
  const counter = { n: 0 }
  let local = world
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let changed = false
    for (const phase of PHASES) {
      const events = phase(local, deps)
      if (events.length === 0) continue
      changed = true
      all.push(...events)
      local = foldLocally(local, events, deps, counter)
    }
    if (!changed) break
  }
  return all
}

export const reconcilerApi: ReconcilerApi = {
  reconcile,
  tick,
  react,
  pickContractor,
  dedupeKey,
}
