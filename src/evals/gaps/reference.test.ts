import { describe, expect, it } from 'vitest'
import { referenceGaps, requiredAttributeKeys, routerBrands } from './index'
import { UNIT_A, UNIT_B, article, fakeDeps, tapPlaybook, wifiPlaybook } from './test-fixtures'

describe('referenceGaps', () => {
  it('collects attribute keys from self-help steps, equipment and looked-up facts', () => {
    expect(requiredAttributeKeys(wifiPlaybook)).toEqual(['router.location', 'router.model'])
    expect(requiredAttributeKeys(tapPlaybook)).toEqual(['bathroom.tap.model', 'router.location'])
  })

  it('yields one missing_reference_data gap per key and unit, blank values count as missing', () => {
    const gaps = referenceGaps(fakeDeps()).filter((gap) => gap.kind === 'missing_reference_data')
    const found = gaps.map((gap) => [gap.key, gap.scope.level === 'unit' ? gap.scope.unitId : '', gap.occurrences, gap.category])
    expect(found).toEqual([
      ['bathroom.tap.model', UNIT_A, 1, 'tap'],
      // Needed by both playbooks: one gap, counted twice.
      ['router.location', UNIT_B, 2, 'tap'],
    ])
    for (const gap of gaps) {
      expect(gap).toMatchObject({ evidence: [], guestWaitMinutes: 0, status: 'open' })
    }
  })

  it('flags notes that name another router than the unit data as stale_knowledge', () => {
    const deps = fakeDeps({
      [UNIT_A]: [article('kn-1', 'Router: Vodafone Station, hallway cupboard. Provider: Vodafone Kabel.')],
      [UNIT_B]: [article('kn-2', 'Router: Vodafone Station, restart it by unplugging.')],
    })
    const stale = referenceGaps(deps).filter((gap) => gap.kind === 'stale_knowledge')
    expect(stale).toHaveLength(1)
    expect(stale[0]).toMatchObject({ key: 'router.model', scope: { level: 'unit', unitId: UNIT_A }, category: 'wifi' })
  })

  it('does not flag notes without a router name or with the same maker', () => {
    const deps = fakeDeps({
      [UNIT_A]: [article('kn-1', 'Restart the FRITZ!Box. Provider: Vodafone Kabel.'), article('kn-2', 'Trash goes to the courtyard.')],
    })
    expect(referenceGaps(deps).filter((gap) => gap.kind === 'stale_knowledge')).toHaveLength(0)
  })

  it('recognises router makers, not providers', () => {
    expect([...routerBrands('New router (FRITZ!Box 5590 Fiber)')]).toEqual(['avm'])
    expect([...routerBrands('Provider: Vodafone Kabel')]).toEqual([])
    expect([...routerBrands('Telekom Speedport Smart 4')]).toEqual(['telekom'])
  })

  it('is deterministic', () => {
    expect(referenceGaps(fakeDeps())).toEqual(referenceGaps(fakeDeps()))
  })
})
