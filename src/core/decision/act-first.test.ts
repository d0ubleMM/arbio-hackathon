import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, ReservationId, UnitId } from '@core/contracts'
import { reconcilerApi } from '@core/reconciler'
import { seedPlaybooks } from '@data/seed'
import { WorldBuilder, makeDeps } from './test-support'

/**
 * C: urgent work that needs no entry starts without waiting for the guest to confirm a plan. Calling the
 * building management about the central heating or hot water is such work, with or without a dated notice.
 */

/** Lindenhof Balcony 21 (front building, S04): central heating. */
const BALCONY_21 = {
  reservationId: asId<ReservationId>('rsv-03585cf0370c'),
  unitId: asId<UnitId>('unt-6afae923ccc8'),
  buildingId: asId<BuildingId>('bld-c4dd6b9eba2c'),
}

describe('C: calls to the building management start before the plan is confirmed', () => {
  it('the two rules are marked in the playbook data', () => {
    const rule = (playbookId: string, ruleId: string) => seedPlaybooks.find(playbook => playbook.id === playbookId)?.work.find(item => item.id === ruleId)
    expect(rule('heating', 'call_building_management_heating')).toMatchObject({ actFirst: true, needsAccess: false })
    expect(rule('hot_water', 'call_building_management_hot_water')).toMatchObject({ actFirst: true, needsAccess: false })
  })

  it('S04 without a notice on file: the central heating is out, no plan was confirmed, the call job exists', () => {
    const builder = new WorldBuilder()
      .openCase({ ref: BALCONY_21, source: 'import', channel: 'channel_manager' })
      .guestSays('We let it run for 5 minutes. Still cold. The radiators are cold too.', BALCONY_21.reservationId)
      .classify('heating')
      .facts({ 'heating.status': 'all_cold', 'heating.restored': false, 'heating.scope': 'building' })
    const world = builder.world()
    expect(Object.values(world.cases)[0]?.plan).toBeUndefined()
    const created = reconcilerApi.reconcile(world, makeDeps()).flatMap(event => (event.payload.type === 'ticket.created' ? [event.payload] : []))
    expect(created.map(ticket => ticket.derivedFrom.workRuleId)).toContain('call_building_management_heating')
    expect(created.find(ticket => ticket.derivedFrom.workRuleId === 'call_building_management_heating')).toMatchObject({ team: 'guest_comms', needsAccess: false })
  })
})
