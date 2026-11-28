import { describe, expect, it } from 'vitest'
import type { KnowledgeId } from '@core/contracts'
import { knowledgeApi } from './index'
import {
  GARDEN_02,
  GLOBAL,
  KANALBLICK_LOFT,
  LINDENHOF_BACK,
  LOFT_31,
  STAFF,
  STUDIO_11,
  TestLog,
  buildingScope,
  directory,
  reportedFact,
  staffFact,
  unitScope,
} from './test-world'

const BOILER_MODEL = 'equipment.boiler.model'

describe('resolve: scope order', () => {
  it('S01 Lindenhof Loft 31: the unit entry beats the building and the global entry', () => {
    const log = new TestLog()
    log.store(staffFact(BOILER_MODEL, 'unbekannt, Typenschild prüfen', GLOBAL, 'kn-global'))
    log.store(staffFact(BOILER_MODEL, 'Vaillant ecoTEC (Haus)', buildingScope(LINDENHOF_BACK), 'kn-building'))
    log.store(staffFact(BOILER_MODEL, 'Vaillant ecoTEC VC 206, Baujahr 2009', unitScope(LOFT_31), 'kn-unit'))

    expect(knowledgeApi.resolve(log.world, BOILER_MODEL, { unitId: LOFT_31.unitId }, directory)?.id).toBe('kn-unit')
  })

  it('S01: Garden Flat 02 in the same back building gets the building entry, not Loft 31’s', () => {
    const log = new TestLog()
    log.store(staffFact(BOILER_MODEL, 'unbekannt', GLOBAL, 'kn-global'))
    log.store(staffFact(BOILER_MODEL, 'Vaillant ecoTEC (Haus)', buildingScope(LINDENHOF_BACK), 'kn-building'))
    log.store(staffFact(BOILER_MODEL, 'Vaillant ecoTEC VC 206', unitScope(LOFT_31), 'kn-unit'))

    expect(knowledgeApi.resolve(log.world, BOILER_MODEL, { unitId: GARDEN_02.unitId }, directory)?.id).toBe('kn-building')
  })

  it('S02 Studio 11 in the front building only sees the global entry', () => {
    const log = new TestLog()
    log.store(staffFact(BOILER_MODEL, 'unbekannt', GLOBAL, 'kn-global'))
    log.store(staffFact(BOILER_MODEL, 'Vaillant ecoTEC (Haus)', buildingScope(LINDENHOF_BACK), 'kn-building'))

    expect(knowledgeApi.resolve(log.world, BOILER_MODEL, { unitId: STUDIO_11.unitId }, directory)?.id).toBe('kn-global')
  })

  it('returns undefined when nothing applies, and ignores other keys', () => {
    const log = new TestLog()
    log.store(staffFact('equipment.router.model', 'FRITZ!Box', unitScope(LOFT_31), 'kn-router'))

    expect(knowledgeApi.resolve(log.world, BOILER_MODEL, { unitId: LOFT_31.unitId }, directory)).toBeUndefined()
    expect(knowledgeApi.resolve(log.world, 'equipment.router.model', { unitId: STUDIO_11.unitId }, directory)).toBeUndefined()
  })
})

describe('resolve: trust and age within one scope', () => {
  it('S01: a confirmed entry beats a newer craftsman report at the same scope', () => {
    const log = new TestLog()
    log.store(staffFact(BOILER_MODEL, 'Vaillant ecoTEC VC 206', unitScope(LOFT_31), 'kn-confirmed'))
    log.store(reportedFact(BOILER_MODEL, 'Vaillant ecoTEC plus', unitScope(LOFT_31), 'kn-reported'))

    expect(knowledgeApi.resolve(log.world, BOILER_MODEL, { unitId: LOFT_31.unitId }, directory)?.id).toBe('kn-confirmed')
  })

  it('S01: a reported unit entry still beats a confirmed building entry (scope first)', () => {
    const log = new TestLog()
    log.store(staffFact(BOILER_MODEL, 'Vaillant (Haus)', buildingScope(LINDENHOF_BACK), 'kn-building'))
    log.store(reportedFact(BOILER_MODEL, 'Vaillant ecoTEC VC 206', unitScope(LOFT_31), 'kn-reported'))

    expect(knowledgeApi.resolve(log.world, BOILER_MODEL, { unitId: LOFT_31.unitId }, directory)?.id).toBe('kn-reported')
  })

  it('among equally trusted entries the newest wins', () => {
    const log = new TestLog()
    log.store(staffFact(BOILER_MODEL, 'alt', unitScope(LOFT_31), 'kn-old'))
    log.store(staffFact(BOILER_MODEL, 'neu', unitScope(LOFT_31), 'kn-new'))

    expect(knowledgeApi.resolve(log.world, BOILER_MODEL, { unitId: LOFT_31.unitId }, directory)?.id).toBe('kn-new')
  })

  it('skips retired entries and falls back to the next scope', () => {
    const log = new TestLog()
    log.store(staffFact(BOILER_MODEL, 'Vaillant (Haus)', buildingScope(LINDENHOF_BACK), 'kn-building'))
    const unitEntry = log.store(staffFact(BOILER_MODEL, 'alte Therme', unitScope(LOFT_31), 'kn-unit'))
    log.append({ type: 'knowledge.retired', knowledgeId: unitEntry, staffId: STAFF, reason: 'Therme getauscht' })

    expect(knowledgeApi.resolve(log.world, BOILER_MODEL, { unitId: LOFT_31.unitId }, directory)?.id).toBe('kn-building')
  })
})

describe('lookupAttribute', () => {
  it('S01 Loft 31: unit data comes first, even when knowledge says something else', () => {
    const log = new TestLog()
    log.store(staffFact('heating.scope', 'building', unitScope(LOFT_31), 'kn-wrong'))

    expect(knowledgeApi.lookupAttribute(log.world, LOFT_31.unitId, 'heating.scope', directory)).toEqual({ value: 'unit', source: 'unit_data' })
  })

  it('S01 Loft 31: falls back to stored knowledge for what the unit data lacks', () => {
    const log = new TestLog()
    log.store(staffFact(BOILER_MODEL, 'Vaillant ecoTEC VC 206', unitScope(LOFT_31), 'kn-unit'))

    expect(knowledgeApi.lookupAttribute(log.world, LOFT_31.unitId, BOILER_MODEL, directory)).toEqual({
      value: 'Vaillant ecoTEC VC 206',
      source: 'knowledge',
    })
  })

  it('S05 Kanalblick Loft: the router model is unknown everywhere', () => {
    const log = new TestLog()
    expect(knowledgeApi.lookupAttribute(log.world, KANALBLICK_LOFT.unitId, 'equipment.router.model', directory)).toBeUndefined()
  })

  it('turns lists into one line and ignores entries that say nothing', () => {
    const log = new TestLog()
    log.store(staffFact('parking.options', ['Garage Kanalblick', 'Straße'], unitScope(KANALBLICK_LOFT), 'kn-list'))
    log.store(staffFact('equipment.boiler.model', null, unitScope(KANALBLICK_LOFT), 'kn-null'))

    expect(knowledgeApi.lookupAttribute(log.world, KANALBLICK_LOFT.unitId, 'parking.options', directory)).toEqual({
      value: 'Garage Kanalblick, Straße',
      source: 'knowledge',
    })
    expect(knowledgeApi.lookupAttribute(log.world, KANALBLICK_LOFT.unitId, 'equipment.boiler.model', directory)).toBeUndefined()
  })
})

describe('precedents', () => {
  it('lists non-retired precedents of the key, newest first, and nothing else', () => {
    const log = new TestLog()
    const precedent = (knowledgeId: string, value: number) =>
      log.store({ knowledgeId, kind: 'precedent', key: 'compensation.heating', value, scope: GLOBAL, author: { kind: 'staff', staffId: STAFF }, trust: 'confirmed' })
    precedent('kn-p1', 4500)
    precedent('kn-p2', 6000)
    const retired = precedent('kn-p3', 9000)
    log.append({ type: 'knowledge.retired', knowledgeId: retired, staffId: STAFF, reason: 'Ausnahme' })
    log.store(staffFact('compensation.heating', 1, GLOBAL, 'kn-fact'))
    log.store({ knowledgeId: 'kn-other', kind: 'precedent', key: 'compensation.wifi', value: 2000, scope: GLOBAL, author: { kind: 'staff', staffId: STAFF }, trust: 'confirmed' })

    const ids: KnowledgeId[] = knowledgeApi.precedents(log.world, 'compensation.heating').map((entry) => entry.id)
    expect(ids).toEqual(['kn-p2', 'kn-p1'])
  })
})
