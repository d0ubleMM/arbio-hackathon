import type { CaseId, CaseState, CoreDeps, NewEvent, SignalRaised, WorldState } from '@core/contracts'
import { DETECTORS } from './detectors'
import type { Detection } from './detectors'
import { thresholdsFrom } from './thresholds'

const ACTOR = { kind: 'agent', component: 'signals' } as const

/** A person already has the case, or it is done: nothing left to notice. */
function isSilent(c: CaseState): boolean {
  return c.status === 'resolved' || c.status === 'handed_over' || c.owner.kind === 'staff'
}

/**
 * A level is raised once per case. Once a higher level was raised, a lower one is not raised afterwards, and a
 * signal that jumps straight to level 2 is raised at level 2 only.
 */
function alreadyRaised(c: CaseState, detection: Detection): boolean {
  return c.signals.some((s) => s.kind === detection.kind && s.level >= detection.level)
}

function toEvent(caseId: CaseId, detection: Detection): NewEvent<SignalRaised> {
  return {
    actor: ACTOR,
    payload: { type: 'signal.raised', caseId, signal: detection.kind, level: detection.level, evidence: detection.evidence },
  }
}

export function evaluate(world: WorldState, caseId: CaseId, deps: CoreDeps): NewEvent[] {
  const c = Object.hasOwn(world.cases, caseId) ? world.cases[caseId] : undefined
  if (c === undefined || isSilent(c)) return []
  const input = {
    case: c,
    tickets: deps.state.ticketsOfCase(world, caseId),
    openQuestions: deps.state.openQuestionsOfCase(world, caseId),
    now: deps.clock.now(),
    thresholds: thresholdsFrom(deps.policyRules),
  }
  return DETECTORS.map((detect) => detect(input))
    .filter((d): d is Detection => d !== undefined && !alreadyRaised(c, d))
    .map((d) => toEvent(caseId, d))
}
