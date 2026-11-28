import type { BuildingId, CaseState, Directory, KnowledgeScope, Scope, UnitId } from '@core/contracts'

/** Lower is more specific. Used to order entries from unit to building to global. */
export function scopeRank(scope: KnowledgeScope): number {
  switch (scope.level) {
    case 'unit':
      return 0
    case 'building':
      return 1
    case 'global':
      return 2
  }
}

export function sameScope(a: KnowledgeScope, b: KnowledgeScope): boolean {
  if (a.level === 'unit' && b.level === 'unit') return a.unitId === b.unitId
  if (a.level === 'building' && b.level === 'building') return a.buildingId === b.buildingId
  return a.level === 'global' && b.level === 'global'
}

/** Whether an entry stored at this scope applies to the unit (which sits in buildingId, if known). */
export function scopeApplies(scope: KnowledgeScope, unitId: UnitId, buildingId: BuildingId | undefined): boolean {
  switch (scope.level) {
    case 'unit':
      return scope.unitId === unitId
    case 'building':
      return buildingId !== undefined && scope.buildingId === buildingId
    case 'global':
      return true
  }
}

export function scopeCoversCase(scope: KnowledgeScope, c: CaseState): boolean {
  return scopeApplies(scope, c.unitId, c.buildingId)
}

/** The scope target as a stable string: "unit:<id>", "building:<id>" or "global". */
export function scopeTarget(scope: KnowledgeScope): string {
  switch (scope.level) {
    case 'unit':
      return `unit:${scope.unitId}`
    case 'building':
      return `building:${scope.buildingId}`
    case 'global':
      return 'global'
  }
}

/** Takes the building of a unit scope from the directory, so that one unit never has two scope shapes. */
export function normaliseScope(scope: KnowledgeScope, directory: Directory): KnowledgeScope {
  if (scope.level !== 'unit') return scope
  const unit = directory.getUnit(scope.unitId)
  if (unit === undefined || unit.buildingId === scope.buildingId) return scope
  return { level: 'unit', unitId: scope.unitId, buildingId: unit.buildingId }
}

/** What a craftsman learns on a job belongs to the flat; a building ticket teaches about the building. */
export function knowledgeScopeOfTicket(scope: Scope): KnowledgeScope {
  if (scope.level === 'building') return { level: 'building', buildingId: scope.buildingId }
  return { level: 'unit', unitId: scope.unitId, buildingId: scope.buildingId }
}

/** Readable label for the back office (German, the back-office language). Names come from reference data. */
export function scopeLabel(scope: KnowledgeScope, directory: Directory): string {
  switch (scope.level) {
    case 'unit': {
      const unit = directory.getUnit(scope.unitId)
      const building = directory.getBuilding(unit?.buildingId ?? scope.buildingId)
      const unitName = unit?.label ?? `Wohnung ${scope.unitId}`
      return building === undefined ? unitName : `${unitName} · ${building.name}`
    }
    case 'building': {
      const building = directory.getBuilding(scope.buildingId)
      return building === undefined ? `Gebäude ${scope.buildingId}` : `Ganzes Haus · ${building.name}`
    }
    case 'global':
      return 'Alle Wohnungen'
  }
}
