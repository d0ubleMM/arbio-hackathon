import type { CaseCategory, EvalDeps, KnowledgeArticle, KnowledgeGap, Playbook, Unit } from '@core/contracts'
import { sortGaps } from './mine'
import { gapId, normalizeText } from './util'

/**
 * Gaps visible in the reference data alone, before any guest has written: attributes that playbooks need but
 * apartments lack, and colleagues' notes that contradict what the apartment data says. Pure.
 */

/** Every unit attribute key a playbook needs: self-help steps, craftsman equipment and looked-up facts. */
export function requiredAttributeKeys(playbook: Playbook): string[] {
  const keys = new Set<string>()
  for (const step of playbook.selfHelp) for (const key of step.requiresAttributes) keys.add(key)
  for (const rule of playbook.work) for (const key of rule.equipment) keys.add(key)
  for (const fact of playbook.facts) {
    if (fact.attributeKey !== undefined && fact.attributeKey !== '') keys.add(fact.attributeKey)
  }
  return [...keys].sort()
}

function hasAttribute(unit: Unit, key: string): boolean {
  const value = unit.attributes[key]
  if (value === undefined) return false
  return typeof value !== 'string' || value.trim() !== ''
}

function allUnits(deps: EvalDeps): Unit[] {
  const units: Unit[] = []
  const seen = new Set<string>()
  const buildings = [...deps.directory.listBuildings()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const building of buildings) {
    for (const unit of deps.directory.listUnitsInBuilding(building.id)) {
      if (seen.has(unit.id)) continue
      seen.add(unit.id)
      units.push(unit)
    }
  }
  return units.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/**
 * Router device names, as they appear in notes and unit data, mapped to the maker. Providers ("Vodafone Kabel")
 * are deliberately not in the list: a FRITZ!Box on a Vodafone line is no contradiction.
 */
const ROUTER_BRANDS: { brand: string; pattern: RegExp }[] = [
  { brand: 'avm', pattern: /\b(fritz ?box|fritz|avm)\b/ },
  { brand: 'vodafone', pattern: /\b(vodafone station|easybox|easy box)\b/ },
  { brand: 'telekom', pattern: /\b(speedport)\b/ },
  { brand: 'o2', pattern: /\b(o2 homebox|homebox)\b/ },
  { brand: 'tp_link', pattern: /\b(tp link|tplink)\b/ },
  { brand: 'netgear', pattern: /\b(netgear|orbi|nighthawk)\b/ },
  { brand: 'huawei', pattern: /\b(huawei)\b/ },
  { brand: 'zyxel', pattern: /\b(zyxel)\b/ },
  { brand: 'asus', pattern: /\b(asus)\b/ },
  { brand: 'linksys', pattern: /\b(linksys)\b/ },
  { brand: 'technicolor', pattern: /\b(technicolor)\b/ },
  { brand: 'sagemcom', pattern: /\b(sagemcom)\b/ },
  { brand: 'arris', pattern: /\b(arris)\b/ },
  { brand: 'compal', pattern: /\b(compal)\b/ },
  { brand: 'eero', pattern: /\b(eero)\b/ },
  { brand: 'ubiquiti', pattern: /\b(ubiquiti|unifi)\b/ },
  { brand: 'google', pattern: /\b(nest wifi|google wifi)\b/ },
]

export function routerBrands(text: string): Set<string> {
  const normalized = ` ${normalizeText(text)} `
  const found = new Set<string>()
  for (const { brand, pattern } of ROUTER_BRANDS) if (pattern.test(normalized)) found.add(brand)
  return found
}

/** Unit attributes that name the router device itself: equipment.router.model, router.brand, ... */
function isRouterIdentityAttribute(key: string): boolean {
  return key.includes('router') && /\.(model|brand|maker|manufacturer|type)$/.test(key)
}

/** Unit attributes that describe the router in free text (not the network name). */
function isRouterAttribute(key: string): boolean {
  return key.includes('router') || key === 'wifi.instructions' || key === 'wifi.description'
}

/**
 * Words that mark a clause about a device that is no longer there ("old one was a Vodafone Station",
 * "ersetzt die alte EasyBox"). Such a clause says what the router is not.
 */
const PAST_DEVICE = /\b(old|older|previous|previously|former|formerly|replaced|was|were|used to|alt|alte|alter|alten|altes|früher|vorher|ehemals|ehemalige|ehemaliger|bisher|ersetzt|getauscht)\b/u

function currentRouterText(value: string): string {
  return value
    .split(/[.,;:()\n]+/)
    .filter((clause) => !PAST_DEVICE.test(normalizeText(clause)))
    .join('. ')
}

/**
 * Router makers the unit data names for the router in place today. Fields that name the device (model, brand)
 * win over descriptions; descriptions count without their clauses about a replaced device. Otherwise the
 * note "Replaced 15.11.2026, old one was a Vodafone Station" would make every Vodafone article look current.
 */
function unitRouterBrands(unit: Unit): Set<string> {
  const keys = Object.keys(unit.attributes).sort()
  const collect = (predicate: (key: string) => boolean, text: (value: string) => string): Set<string> => {
    const found = new Set<string>()
    for (const key of keys) {
      if (!predicate(key)) continue
      const value = unit.attributes[key]
      if (typeof value !== 'string') continue
      for (const brand of routerBrands(text(value))) found.add(brand)
    }
    return found
  }
  const identity = collect(isRouterIdentityAttribute, (value) => value)
  if (identity.size > 0) return identity
  return collect(isRouterAttribute, currentRouterText)
}

/** Router devices a note names. Every pattern is a device name, so the whole note can be searched. */
function articleRouterBrands(article: KnowledgeArticle): Set<string> {
  return routerBrands(`${article.title}\n${article.bodyMarkdown}`)
}

function disjoint(a: Set<string>, b: Set<string>): boolean {
  for (const value of a) if (b.has(value)) return false
  return true
}

export function referenceGaps(deps: EvalDeps): KnowledgeGap[] {
  const at = deps.directory.snapshotAt()
  const gaps = new Map<string, KnowledgeGap>()
  const playbooks = [...deps.playbooks.all].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const needs = playbooks.map((playbook) => ({ category: playbook.category, keys: requiredAttributeKeys(playbook) }))

  for (const unit of allUnits(deps)) {
    const scope = { level: 'unit' as const, unitId: unit.id, buildingId: unit.buildingId }

    for (const need of needs) {
      for (const key of need.keys) {
        if (hasAttribute(unit, key)) continue
        const id = gapId('missing_reference_data', key, scope)
        const existing = gaps.get(id)
        if (existing !== undefined) {
          // Several playbooks need the same attribute: one gap, counted per playbook.
          existing.occurrences += 1
          continue
        }
        gaps.set(id, referenceGap(id, 'missing_reference_data', key, scope, need.category, at))
      }
    }

    const unitBrands = unitRouterBrands(unit)
    if (unitBrands.size === 0) continue
    const articles = [...deps.directory.listArticles(unit.id)].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    for (const article of articles) {
      const brands = articleRouterBrands(article)
      if (brands.size === 0 || !disjoint(brands, unitBrands)) continue
      const id = gapId('stale_knowledge', 'router.model', scope)
      const existing = gaps.get(id)
      if (existing !== undefined) existing.occurrences += 1
      else gaps.set(id, referenceGap(id, 'stale_knowledge', 'router.model', scope, 'wifi', at))
    }
  }
  return sortGaps([...gaps.values()])
}

function referenceGap(
  id: string,
  kind: 'missing_reference_data' | 'stale_knowledge',
  key: string,
  scope: KnowledgeGap['scope'],
  category: CaseCategory,
  at: KnowledgeGap['firstSeen'],
): KnowledgeGap {
  return {
    id,
    kind,
    key,
    category,
    scope,
    occurrences: 1,
    firstSeen: at,
    lastSeen: at,
    evidence: [],
    guestWaitMinutes: 0,
    status: 'open',
  }
}
