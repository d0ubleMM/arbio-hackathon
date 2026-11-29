import { isoTime, type CaseState, type CoreDeps, type LiveSessionBrief, type WorldState } from '@core/contracts'
import { BRIEF_LIMITS } from './live-limits'

const scopeKey = 'heating.scope'
const boilerFacts = new Set(['heating.boiler_display', 'heating.error_code', 'heating.reset_tried_today'])

/** Resolve equipment access before evaluating the playbook's own-system step conditions. */
export function heatingCaseForInspection(c: CaseState, world: WorldState, deps: CoreDeps): CaseState {
  if (c.playbookId !== 'heating') return c
  const scope = deps.knowledge.lookupAttribute(world, c.unitId, scopeKey, deps.directory)?.value
  if (scope !== 'unit' && scope !== 'building') return c
  return { ...c, facts: { ...c.facts, [scopeKey]: { key: scopeKey, value: scope, provenance: 'system', at: isoTime(deps.clock.now()) } } }
}

export function heatingInspectionBrief(c: CaseState, brief: LiveSessionBrief): LiveSessionBrief {
  if (c.playbookId !== 'heating') return brief
  const scope = c.facts[scopeKey]
  if (scope?.provenance !== 'system' || (scope.value !== 'building' && scope.value !== 'unit')) return brief
  const known = brief.knownFacts.filter(f => f.key !== scopeKey && (scope.value !== 'building' || !boilerFacts.has(f.key)))
  const knownFacts = [{ key: scopeKey, value: scope.value }, ...known].slice(0, BRIEF_LIMITS.knownFacts)
  if (scope.value === 'unit') return { ...brief, knownFacts }
  return {
    ...brief, knownFacts,
    // Past media analyses can ask free-form questions about plant the guest cannot visit.
    // The accessible observations below give the call a fresh set of goals.
    openPoints: [],
    wantedFacts: brief.wantedFacts.filter(f => !boilerFacts.has(f.key)).map(f => f.key === 'heating.restored'
      ? { ...f, description: 'Whether the heating now warms the room as expected, as confirmed by the guest.' } : f),
    wantedEvidence: brief.wantedEvidence.filter(e => e.id === 'radiator_valve'),
  }
}
