import { describe, expect, it } from 'vitest'
import { knowledgeApi } from './index'
import { GLOBAL, KANALBLICK, LOFT_31, STAFF, TestLog, buildingScope, directory, staffFact, unitScope } from './test-world'

describe('list', () => {
  it('shows live entries newest first with readable scope labels from Arbio’s data', () => {
    const log = new TestLog()
    log.store(staffFact('checkin.late_self_checkin', true, GLOBAL, 'kn-global'))
    log.store({ ...staffFact('water.main_valve_location', 'Keller, Raum 3', buildingScope(KANALBLICK), 'kn-house'), note: 'vom Hausmeister' })
    log.store(staffFact('equipment.boiler.model', 'Vaillant ecoTEC VC 206', unitScope(LOFT_31), 'kn-unit'))
    const retired = log.store(staffFact('equipment.router.model', 'Vodafone Station', unitScope(LOFT_31), 'kn-old'))
    log.append({ type: 'knowledge.retired', knowledgeId: retired, staffId: STAFF, reason: 'getauscht' })

    const rows = knowledgeApi.list(log.world, directory)

    expect(rows.map((row) => [row.knowledgeId, row.scopeLabel])).toEqual([
      ['kn-unit', 'Lindenhof Loft 31 · Lindenhof (Back building)'],
      ['kn-house', 'Ganzes Haus · Kanalblick'],
      ['kn-global', 'Alle Wohnungen'],
    ])
    expect(rows[1]).toEqual(
      expect.objectContaining({ kind: 'fact', key: 'water.main_valve_location', value: 'Keller, Raum 3', scope: buildingScope(KANALBLICK), note: 'vom Hausmeister' }),
    )
    expect(rows[0]).not.toHaveProperty('note')
  })

  it('is empty for an empty world', () => {
    expect(knowledgeApi.list(new TestLog().world, directory)).toEqual([])
  })
})
