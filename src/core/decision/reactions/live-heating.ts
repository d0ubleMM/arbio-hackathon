import type { CaseState, CoreDeps, LiveSessionBrief, WorldState } from '@core/contracts'
import { pick } from '@shared/i18n'
import { BRIEF_LIMITS } from './live-limits'

const scopeKey = 'heating.scope'
const boilerFacts = new Set(['heating.boiler_display', 'heating.error_code', 'heating.reset_tried_today'])
const guestControls = new Set(['set_room_thermostat', 'open_radiator_valve', 'lower_radiator_valve'])

export function inspectionHeatingScope(c: CaseState, world: WorldState, deps: CoreDeps): 'building' | 'unit' | undefined {
  if (c.playbookId !== 'heating') return
  const caseScope = c.facts[scopeKey]
  const attribute = deps.knowledge.lookupAttribute(world, c.unitId, scopeKey, deps.directory)
  // A building installation is off limits, including one confirmed for this case by staff.
  if (attribute?.value === 'building' || caseScope?.value === 'building' &&
      (caseScope.provenance === 'staff_stated' || attribute?.source !== 'unit_data')) return 'building'
  if (attribute?.value === 'unit' || caseScope?.value === 'unit') return 'unit'
}

export function buildingHeatingOpenPoints(points: string[], language: string): string[] {
  // A historic media question has no equipment binding. Ask about the controls the guest can access.
  return points.length ? [pick({
    de: 'Was zeigt der Raumthermostat oder der Regler am Heizkörper im betroffenen Zimmer?',
    en: 'What does the room thermostat or radiator control show in the affected room?',
  }, language)] : []
}

export function heatingInspectionBrief(scope: 'building' | 'unit' | undefined, brief: LiveSessionBrief): LiveSessionBrief {
  if (!scope) return brief
  const known = brief.knownFacts.filter(f => f.key !== scopeKey && (scope !== 'building' || !boilerFacts.has(f.key)))
  const knownFacts = [{ key: scopeKey, value: scope }, ...known].slice(0, BRIEF_LIMITS.knownFacts)
  // Scope informs the inspection. Learning that the unit runs the heating does not grant a new self-help step.
  if (scope === 'unit') return { ...brief, knownFacts }
  return {
    ...brief, knownFacts,
    openPoints: buildingHeatingOpenPoints(brief.openPoints, brief.language),
    wantedFacts: brief.wantedFacts.filter(f => !boilerFacts.has(f.key)).map(f => f.key === 'heating.restored'
      ? { ...f, description: 'Whether the heating now warms the room as expected, as confirmed by the guest.' } : f),
    selfHelp: brief.selfHelp.filter(s => guestControls.has(s.id)),
    wantedEvidence: [{
      id: 'room_heating_control', kind: 'still', required: false,
      description: pick({ de: 'Anzeige des Raumthermostats oder Regler am Heizkörper im betroffenen Zimmer',
        en: 'Room thermostat display or radiator control in the affected room' }, brief.language),
    }],
  }
}
