import type { ArbioPack } from './load'
import type {
  Layer,
  RawAddress,
  RawBuilding,
  RawCheckInStep,
  RawCity,
  RawElevator,
  RawFaq,
  RawFee,
  RawHouseRules,
  RawNearbyPlace,
  RawParking,
  RawPointOfContact,
  RawProperty,
  RawUnit,
  RawWifiDetails,
} from './schema'
import { timeZoneOfCity } from './time'
import { deepFreeze } from './util'

/**
 * Hierarchy and inheritance.
 *
 * properties.json holds cities, properties and buildings; units.json holds the units. Each entry names its
 * parent through the dotted pmsId path (unit.parent = building.pmsId, and so on up to the city).
 *
 * The pack's README: "A unit inherits fields from its building, property and city, and its own values win.
 * [...] the check-in steps of a Lindenhof unit come from the property (gate), the building (house door) and
 * the unit (apartment door)."
 *
 * Which fields exist on which layer, as found in the data (layerFieldInventory computes this):
 *
 *   field                              city  property  building  unit
 *   city, country                       x
 *   nearby                              x       x      (empty)  (empty)
 *   operationalInfo.notes               x       x        x        x
 *   operationalInfo.checkInHints      (null)    x      (null)     x
 *   operationalInfo.faqs             (empty) (empty)  (empty)     x
 *   profile.address                             x      (null)
 *   profile.smartLockCompatible                 x        x
 *   profile.fees                                x                 x
 *   profile.wifiDetails                                (null)     x
 *   accessInfo.checkInSteps                     x        x        x
 *   accessInfo.parking                          x                 x
 *   accessInfo.accessGroupExternalId            x
 *   houseRules                                  x               (null)
 *   pointOfContacts                             x                 x
 *   otherDetails (elevator)                              x      (null)
 *
 * Two rules follow from the README and are applied here:
 * - a single value (address, house rules, parking, wifi, elevator, ...) comes from the innermost layer that
 *   has one; null and absent mean "no own value";
 * - a list (check-in steps, nearby places, contacts, fees, FAQs) is the lists of all layers put together,
 *   outermost layer first.
 * Notes and check-in hints are free text about a different thing on every layer (the city, the house, the
 * flat). Letting the unit's note hide the property's note would lose "owner wants a call before any repair
 * over 300 EUR". They are therefore kept per layer. That reading is ours, not the README's.
 */

/** The layer a value was read from. */
export interface LayerRef {
  layer: Layer
  /** Resource id of the city, property, building or unit. */
  resourceId: string
}

/** A value together with the layer it came from. */
export interface Sourced<T> extends LayerRef {
  value: T
}

export interface ResolvedUnit {
  unit: RawUnit
  building: RawBuilding
  property: RawProperty
  city: RawCity
  /** IANA zone of the city: Europe/Berlin or Europe/Vienna. */
  timezone: string

  // Single values: the innermost layer that has one wins.
  address?: Sourced<RawAddress>
  houseRules?: Sourced<RawHouseRules>
  parking?: Sourced<RawParking>
  /** Contains the wifi password, a secret. */
  wifi?: Sourced<RawWifiDetails>
  elevator?: Sourced<RawElevator>
  smartLockCompatible?: Sourced<boolean>
  accessGroupExternalId?: Sourced<string>

  // Lists: all layers together, outermost first.
  /** The way in, sorted by the steps' own order number (ties: outermost layer first). */
  checkInSteps: Sourced<RawCheckInStep>[]
  nearby: Sourced<RawNearbyPlace>[]
  /** Owner, building management, Arbio property manager. An inner entry replaces an outer one with the same type and e-mail. */
  pointOfContacts: Sourced<RawPointOfContact>[]
  /** An inner fee replaces an outer fee of the same name. */
  fees: Sourced<RawFee>[]
  faqs: Sourced<RawFaq>[]
  /** Internal notes of every layer that has some. Untrusted free text; the unit's notes can contain codes. */
  notes: Sourced<string>[]
  checkInHints: Sourced<string>[]

  /**
   * The mechanical merge of all four layers, for fields that have no typed accessor above: objects are
   * merged key by key, lists are concatenated outermost first, and for everything else the innermost
   * non-null value wins. Contains secrets (wifi password, shared door codes).
   */
  merged: Record<string, unknown>
  /** For every leaf and every list element of merged: the layer it came from. Keys are dotted paths. */
  sources: Record<string, LayerRef>
}

interface HierarchyIndex {
  citiesByPmsId: Map<string, RawCity>
  propertiesByPmsId: Map<string, RawProperty>
  buildingsByPmsId: Map<string, RawBuilding>
  unitsById: Map<string, RawUnit>
  resolved: Map<string, ResolvedUnit>
}

const hierarchyIndexes = new WeakMap<ArbioPack, HierarchyIndex>()

function hierarchyIndexOf(pack: ArbioPack): HierarchyIndex {
  let index = hierarchyIndexes.get(pack)
  if (index === undefined) {
    index = {
      citiesByPmsId: new Map(pack.cities.map((city) => [city.pmsId, city])),
      propertiesByPmsId: new Map(pack.properties.map((property) => [property.pmsId, property])),
      buildingsByPmsId: new Map(pack.buildings.map((building) => [building.pmsId, building])),
      unitsById: new Map(pack.units.map((unit) => [unit.resourceId, unit])),
      resolved: new Map(),
    }
    hierarchyIndexes.set(pack, index)
  }
  return index
}

function ref(node: { layer: Layer; resourceId: string }): LayerRef {
  return { layer: node.layer, resourceId: node.resourceId }
}

/** The first candidate that has a value. Pass candidates innermost first. */
function inherit<T>(...candidates: [LayerRef, T | null | undefined][]): Sourced<T> | undefined {
  for (const [source, value] of candidates) {
    if (value !== null && value !== undefined) return { ...source, value }
  }
  return undefined
}

/** All values of all layers. Pass layers outermost first. */
function collect<T>(...layers: [LayerRef, readonly T[] | null | undefined][]): Sourced<T>[] {
  const out: Sourced<T>[] = []
  for (const [source, values] of layers) {
    for (const value of values ?? []) out.push({ ...source, value })
  }
  return out
}

/** Like collect, but a later (inner) entry with the same key takes the place of the earlier one. */
function collectUnique<T>(keyOf: (value: T) => string, ...layers: [LayerRef, readonly T[] | null | undefined][]): Sourced<T>[] {
  const byKey = new Map<string, Sourced<T>>()
  for (const entry of collect(...layers)) byKey.set(keyOf(entry.value), entry)
  return [...byKey.values()]
}

function texts(...layers: [LayerRef, string | null | undefined][]): Sourced<string>[] {
  const out: Sourced<string>[] = []
  for (const [source, value] of layers) {
    if (typeof value === 'string' && value.trim() !== '') out.push({ ...source, value })
  }
  return out
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface LayerValue {
  source: LayerRef
  value: unknown
}

/**
 * Merges the values that the layers hold under one key. values are ordered outermost first and only
 * contain layers on which the key is present.
 */
function mergeValues(path: string, values: LayerValue[], sources: Record<string, LayerRef>): unknown {
  const present = values.filter((entry) => entry.value !== null)
  const innermost = present[present.length - 1]
  if (innermost === undefined) {
    const last = values[values.length - 1]
    if (last !== undefined) sources[path] = last.source
    return null
  }
  if (present.every((entry) => Array.isArray(entry.value))) {
    const out: unknown[] = []
    for (const entry of present) {
      for (const item of entry.value as unknown[]) {
        sources[`${path}[${out.length}]`] = entry.source
        out.push(item)
      }
    }
    return out
  }
  if (present.every((entry) => isPlainObject(entry.value))) {
    const objects = present.map((entry) => ({ source: entry.source, value: entry.value as Record<string, unknown> }))
    const keys = new Set<string>()
    for (const object of objects) for (const key of Object.keys(object.value)) keys.add(key)
    const out: Record<string, unknown> = {}
    for (const key of keys) {
      const children = objects.filter((object) => Object.hasOwn(object.value, key)).map((object) => ({ source: object.source, value: object.value[key] }))
      out[key] = mergeValues(path === '' ? key : `${path}.${key}`, children, sources)
    }
    return out
  }
  sources[path] = innermost.source
  return innermost.value
}

function resolve(pack: ArbioPack, unit: RawUnit): ResolvedUnit {
  const index = hierarchyIndexOf(pack)
  const building = index.buildingsByPmsId.get(unit.parent)
  if (building === undefined) throw new Error(`unit ${unit.resourceId}: no building with pmsId ${unit.parent}`)
  const property = index.propertiesByPmsId.get(building.parent)
  if (property === undefined) throw new Error(`building ${building.resourceId}: no property with pmsId ${building.parent}`)
  const city = index.citiesByPmsId.get(property.parent)
  if (city === undefined) throw new Error(`property ${property.resourceId}: no city with pmsId ${property.parent}`)

  const c = ref(city)
  const p = ref(property)
  const b = ref(building)
  const u = ref(unit)

  const checkInSteps = collect<RawCheckInStep>(
    [p, property.accessInfo.checkInSteps],
    [b, building.accessInfo.checkInSteps],
    [u, unit.accessInfo.checkInSteps],
  )
  // Array.prototype.sort is stable: steps with the same order number stay outermost first.
  checkInSteps.sort((left, right) => left.value.order - right.value.order)

  const sources: Record<string, LayerRef> = {}
  const merged = mergeValues(
    '',
    [
      { source: c, value: city },
      { source: p, value: property },
      { source: b, value: building },
      { source: u, value: unit },
    ],
    sources,
  )

  return {
    unit,
    building,
    property,
    city,
    timezone: timeZoneOfCity(city),
    address: inherit<RawAddress>([b, building.profile.address], [p, property.profile.address]),
    houseRules: inherit<RawHouseRules>([u, unit.houseRules], [p, property.houseRules]),
    parking: inherit<RawParking>([u, unit.accessInfo.parking], [p, property.accessInfo.parking]),
    wifi: inherit<RawWifiDetails>([u, unit.profile.wifiDetails], [b, building.profile.wifiDetails]),
    elevator: inherit<RawElevator>([u, unit.otherDetails?.elevator], [b, building.otherDetails?.elevator]),
    smartLockCompatible: inherit<boolean>([b, building.profile.smartLockCompatible], [p, property.profile.smartLockCompatible]),
    accessGroupExternalId: inherit<string>([p, property.accessInfo.accessGroupExternalId]),
    checkInSteps,
    nearby: collect<RawNearbyPlace>([c, city.nearby], [p, property.nearby], [b, building.nearby], [u, unit.nearby]),
    pointOfContacts: collectUnique<RawPointOfContact>(
      (contact) => `${contact.type}|${contact.email.toLowerCase()}`,
      [p, property.pointOfContacts],
      [u, unit.pointOfContacts],
    ),
    fees: collectUnique<RawFee>((fee) => fee.name.toLowerCase(), [p, property.profile.fees], [u, unit.profile.fees]),
    faqs: collect<RawFaq>(
      [c, city.operationalInfo.faqs],
      [p, property.operationalInfo.faqs],
      [b, building.operationalInfo.faqs],
      [u, unit.operationalInfo.faqs],
    ),
    notes: texts([c, city.operationalInfo.notes], [p, property.operationalInfo.notes], [b, building.operationalInfo.notes], [u, unit.operationalInfo.notes]),
    checkInHints: texts(
      [c, city.operationalInfo.checkInHints],
      [p, property.operationalInfo.checkInHints],
      [b, building.operationalInfo.checkInHints],
      [u, unit.operationalInfo.checkInHints],
    ),
    merged: isPlainObject(merged) ? merged : {},
    sources,
  }
}

/** The unit as it is stored, or undefined for an unknown id. */
export function findUnit(pack: ArbioPack, unitResourceId: string): RawUnit | undefined {
  return hierarchyIndexOf(pack).unitsById.get(unitResourceId)
}

/**
 * The unit with its building, property and city, and with everything it inherits from them.
 * Throws for an id that is not a unit of the pack; use findUnit to test an id first.
 */
export function resolveUnit(pack: ArbioPack, unitResourceId: string): ResolvedUnit {
  const index = hierarchyIndexOf(pack)
  const cached = index.resolved.get(unitResourceId)
  if (cached !== undefined) return cached
  const unit = index.unitsById.get(unitResourceId)
  if (unit === undefined) throw new Error(`unknown unit: ${unitResourceId}`)
  // Frozen because the result is cached and shared between callers.
  const resolved = deepFreeze(resolve(pack, unit))
  index.resolved.set(unitResourceId, resolved)
  return resolved
}

/** Every unit of the pack, resolved, in file order. */
export function resolveAllUnits(pack: ArbioPack): ResolvedUnit[] {
  return pack.units.map((unit) => resolveUnit(pack, unit.resourceId))
}

/** The units of one building, in file order. */
export function unitsOfBuilding(pack: ArbioPack, buildingResourceId: string): RawUnit[] {
  const building = pack.buildings.find((candidate) => candidate.resourceId === buildingResourceId)
  return building === undefined ? [] : pack.units.filter((unit) => unit.parent === building.pmsId)
}

/** The buildings of one property, in file order. */
export function buildingsOfProperty(pack: ArbioPack, propertyResourceId: string): RawBuilding[] {
  const property = pack.properties.find((candidate) => candidate.resourceId === propertyResourceId)
  return property === undefined ? [] : pack.buildings.filter((building) => building.parent === property.pmsId)
}

/** The city, property and building a building sits in, with the zone of the city. */
export function resolveBuilding(pack: ArbioPack, buildingResourceId: string): { building: RawBuilding; property: RawProperty; city: RawCity; timezone: string } {
  const index = hierarchyIndexOf(pack)
  const building = pack.buildings.find((candidate) => candidate.resourceId === buildingResourceId)
  if (building === undefined) throw new Error(`unknown building: ${buildingResourceId}`)
  const property = index.propertiesByPmsId.get(building.parent)
  if (property === undefined) throw new Error(`building ${building.resourceId}: no property with pmsId ${building.parent}`)
  const city = index.citiesByPmsId.get(property.parent)
  if (city === undefined) throw new Error(`property ${property.resourceId}: no city with pmsId ${property.parent}`)
  return { building, property, city, timezone: timeZoneOfCity(city) }
}

function notePaths(prefix: string, value: unknown, layer: Layer, inventory: Map<string, Set<Layer>>): void {
  if (value === null || value === undefined) return
  if (Array.isArray(value)) {
    if (value.length > 0) note(`${prefix}[]`, layer, inventory)
    return
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) notePaths(prefix === '' ? key : `${prefix}.${key}`, child, layer, inventory)
    return
  }
  note(prefix, layer, inventory)
}

function note(path: string, layer: Layer, inventory: Map<string, Set<Layer>>): void {
  const layers = inventory.get(path)
  if (layers === undefined) inventory.set(path, new Set([layer]))
  else layers.add(layer)
}

/**
 * Which field holds a value on which layer, read from the data: dotted path -> layers on which at least
 * one entry has a non-null value (a non-empty list for paths ending in "[]"). This is how the table at the
 * top of this file was found; the tests pin it so that a new shared field in a later pack is noticed.
 */
export function layerFieldInventory(pack: ArbioPack): Record<string, Layer[]> {
  const inventory = new Map<string, Set<Layer>>()
  for (const node of [...pack.cities, ...pack.properties, ...pack.buildings, ...pack.units]) notePaths('', node, node.layer, inventory)
  const order: Layer[] = ['city', 'property', 'building', 'unit']
  const out: Record<string, Layer[]> = {}
  for (const path of [...inventory.keys()].sort()) {
    const layers = inventory.get(path)
    if (layers !== undefined) out[path] = order.filter((layer) => layers.has(layer))
  }
  return out
}
