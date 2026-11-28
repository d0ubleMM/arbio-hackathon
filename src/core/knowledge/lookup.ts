import type { Directory, KnowledgeEntry, KnowledgeScope, UnitAttributeValue, UnitId, WorldState } from '@core/contracts'
import { sameScope, scopeApplies, scopeRank } from './scope'
import { toAttributeValue } from './values'

/** Non-retired entries in log order (the world keeps insertion order, which is the order of the log). */
export function liveEntries(world: WorldState): KnowledgeEntry[] {
  return Object.values(world.knowledge).filter((entry) => !entry.retired)
}

/** Newest first; entries stored at the same moment keep log order, the later one first. */
function newestFirst(entries: KnowledgeEntry[]): KnowledgeEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (a.entry.at === b.entry.at ? b.index - a.index : a.entry.at < b.entry.at ? 1 : -1))
    .map(({ entry }) => entry)
}

function trustRank(entry: KnowledgeEntry): number {
  return entry.trust === 'confirmed' ? 0 : 1
}

/** Most specific scope first, then confirmed before reported, then the newest. */
export function preferred(entries: KnowledgeEntry[]): KnowledgeEntry[] {
  const byAge = newestFirst(entries)
  return byAge
    .map((entry, age) => ({ entry, age }))
    .sort((a, b) => scopeRank(a.entry.scope) - scopeRank(b.entry.scope) || trustRank(a.entry) - trustRank(b.entry) || a.age - b.age)
    .map(({ entry }) => entry)
}

export function resolve(world: WorldState, key: string, at: { unitId: UnitId }, directory: Directory): KnowledgeEntry | undefined {
  const buildingId = directory.getUnit(at.unitId)?.buildingId
  const candidates = liveEntries(world).filter((entry) => entry.key === key && scopeApplies(entry.scope, at.unitId, buildingId))
  return preferred(candidates)[0]
}

export function lookupAttribute(
  world: WorldState,
  unitId: UnitId,
  attributeKey: string,
  directory: Directory,
): { value: UnitAttributeValue; source: 'unit_data' | 'knowledge' } | undefined {
  const fromUnit = directory.getUnit(unitId)?.attributes[attributeKey]
  if (fromUnit !== undefined && !(typeof fromUnit === 'string' && fromUnit.trim() === '')) {
    return { value: fromUnit, source: 'unit_data' }
  }
  const entry = resolve(world, attributeKey, { unitId }, directory)
  const value = entry === undefined ? undefined : toAttributeValue(entry.value)
  return value === undefined ? undefined : { value, source: 'knowledge' }
}

export function precedents(world: WorldState, key: string): KnowledgeEntry[] {
  return newestFirst(liveEntries(world).filter((entry) => entry.kind === 'precedent' && entry.key === key))
}

/** Non-retired entries of one key at exactly one scope, newest first. */
export function entriesAt(world: WorldState, key: string, scope: KnowledgeScope): KnowledgeEntry[] {
  return newestFirst(liveEntries(world).filter((entry) => entry.key === key && sameScope(entry.scope, scope)))
}
