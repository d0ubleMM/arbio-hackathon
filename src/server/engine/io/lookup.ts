import type { BuildingId, CaseState, Directory, FactSpec, LanguageTag, Playbook, PlaybookSet, UnitId } from '@core/contracts'
import { DEFAULT_TIMEZONE } from './time'

/** Small read-only lookups shared by the I/O parts. */

export function timezoneOf(directory: Directory, buildingId: BuildingId | undefined): string {
  if (buildingId === undefined) return DEFAULT_TIMEZONE
  return directory.getBuilding(buildingId)?.timezone ?? DEFAULT_TIMEZONE
}

export function operatingLanguageOf(directory: Directory, buildingId: BuildingId | undefined): LanguageTag {
  if (buildingId === undefined) return 'de'
  return directory.getBuilding(buildingId)?.operatingLanguage ?? 'de'
}

export function buildingOfUnit(directory: Directory, unitId: UnitId | undefined): BuildingId | undefined {
  return unitId === undefined ? undefined : directory.getUnit(unitId)?.buildingId
}

export function playbookOf(playbooks: PlaybookSet, caseState: CaseState): Playbook | undefined {
  return caseState.playbookId === null ? undefined : playbooks.byId[caseState.playbookId]
}

/**
 * What a model may read out of what a guest says or shows. Facts that are looked up (unit data, reservation)
 * or that only a craftsman can report are never taken from a guest's words.
 */
export function guestFactSpecs(playbook: Playbook | undefined, globalSpecs: readonly FactSpec[]): FactSpec[] {
  const own = (playbook?.facts ?? []).filter(spec => spec.source === 'guest' || spec.source === 'media')
  const keys = new Set(own.map(spec => spec.key))
  return [...own, ...globalSpecs.filter(spec => !keys.has(spec.key))]
}

/** Attribute keys a craftsman's report may fill: what the unit already lists and every playbook's equipment. */
export function attributeVocabulary(directory: Directory, playbooks: PlaybookSet, unitId: UnitId | undefined): string[] {
  const keys = new Set<string>()
  const unit = unitId === undefined ? undefined : directory.getUnit(unitId)
  for (const key of Object.keys(unit?.attributes ?? {})) keys.add(key)
  for (const playbook of playbooks.all) {
    for (const rule of playbook.work) for (const key of rule.equipment) keys.add(key)
    for (const spec of playbook.facts) if (spec.attributeKey !== undefined) keys.add(spec.attributeKey)
  }
  return [...keys].sort()
}
