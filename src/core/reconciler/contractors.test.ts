import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, ContractorId, Scope, Team, TicketId, TicketState, UnitId } from '@core/contracts'
import { reconcilerApi } from './index'
import { localToUtc, workingIntervals } from './time'
import { ARBIO, Log, testDeps, type TestDeps } from './test-support'

const BRIEF = { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' as const }, likelyParts: [] }

function ticket(log: Log, input: { id: string; team: Team; skill?: string; unitId: string; buildingId: string; dueBy: string }): TicketState {
  const scope: Scope = { level: 'unit', unitId: asId<UnitId>(input.unitId), buildingId: asId<BuildingId>(input.buildingId) }
  log.add({
    type: 'ticket.created',
    ticketId: asId<TicketId>(input.id),
    caseIds: [],
    scope,
    team: input.team,
    ...(input.skill === undefined ? {} : { skill: input.skill }),
    category: 'other',
    title: 'Test job',
    guestLabel: 'Test job',
    priority: 'normal',
    dueBy: asId(input.dueBy),
    needsAccess: true,
    brief: BRIEF,
    derivedFrom: { playbookId: 'other', playbookVersion: 1, workRuleId: 'test' },
    dedupeKey: `test|${input.id}`,
  })
  const created = log.world.tickets[asId<TicketId>(input.id)]
  if (created === undefined) throw new Error('ticket not created')
  return created
}

function decline(log: Log, t: TicketState, contractorId: string): TicketState {
  log.add({ type: 'ticket.declined', ticketId: t.id, contractorId: asId<ContractorId>(contractorId) })
  const next = log.world.tickets[t.id]
  if (next === undefined) throw new Error('ticket missing')
  return next
}

function setup(iso?: string): { deps: TestDeps; log: Log } {
  const deps = testDeps(iso)
  return { deps, log: new Log(deps) }
}

describe('pickContractor', () => {
  it('S05 Kanalblick Loft, Saturday 10:00: cleaning goes to the partner company before single cleaners', () => {
    const { deps, log } = setup()
    const t = ticket(log, { id: 't_clean', team: 'cleaning', skill: 'cleaning', unitId: ARBIO.kanalblickLoft, buildingId: ARBIO.kanalblick, dueBy: '2026-11-28T13:00:00.000Z' })
    const choice = reconcilerApi.pickContractor(log.world, t, deps)
    expect(choice.reason).toBe('available')
    expect(choice.contractor?.name).toBe('CleanCrew Berlin')
    expect(choice.earliest).toEqual({ from: '2026-11-28T09:00:00.000Z', to: '2026-11-28T17:00:00.000Z' })
  })

  it('S05 Kanalblick Loft: contractors who declined are not asked again, until nobody is left', () => {
    const { deps, log } = setup()
    let t = ticket(log, { id: 't_clean', team: 'cleaning', skill: 'cleaning', unitId: ARBIO.kanalblickLoft, buildingId: ARBIO.kanalblick, dueBy: '2026-11-28T13:00:00.000Z' })
    t = decline(log, t, ARBIO.cleanCrewBerlin)
    expect(reconcilerApi.pickContractor(log.world, t, deps).contractor?.name).toBe('Ana Popescu')
    t = decline(log, t, ARBIO.anaPopescu)
    expect(reconcilerApi.pickContractor(log.world, t, deps).contractor?.name).toBe('Olena Shevchenko')
    t = decline(log, t, ARBIO.olena)
    expect(reconcilerApi.pickContractor(log.world, t, deps)).toEqual({ reason: 'all_declined' })
  })

  it('Lindenhof: the skill decides: an electrical job goes to ElektroBlitz, who works Monday to Friday only', () => {
    const { deps, log } = setup()
    const t = ticket(log, { id: 't_power', team: 'maintenance', skill: 'electrical', unitId: ARBIO.loft31, buildingId: ARBIO.backBuilding, dueBy: '2026-11-29T09:00:00.000Z' })
    const choice = reconcilerApi.pickContractor(log.world, t, deps)
    // Nobody before Sunday 10:00 and ElektroBlitz has no after-hours service.
    expect(choice.reason).toBe('none_in_time')
    expect(choice.contractor).toBeUndefined()
    expect(choice.earliest).toEqual({ from: '2026-11-30T07:00:00.000Z', to: '2026-11-30T16:00:00.000Z' })
  })

  it('S01 Loft 31: on Saturday Kowalczyk is offered with his after-hours service and his Monday slot', () => {
    const { deps, log } = setup()
    const t = ticket(log, { id: 't_boiler', team: 'maintenance', skill: 'heating', unitId: ARBIO.loft31, buildingId: ARBIO.backBuilding, dueBy: '2026-11-28T09:00:00.000Z' })
    const choice = reconcilerApi.pickContractor(log.world, t, deps)
    expect(choice.reason).toBe('none_in_time')
    expect(choice.contractor?.name).toBe('Haustechnik Kowalczyk')
    expect(choice.contractor?.afterHours?.callOutFee).toEqual({ amountMinor: 18_000, currency: 'EUR' })
    expect(choice.earliest?.from).toBe('2026-11-30T06:00:00.000Z')
  })

  it('S01 Loft 31: on Monday morning Kowalczyk is available within his hours', () => {
    const { deps, log } = setup('2026-11-30T08:00:00.000Z')
    const t = ticket(log, { id: 't_boiler', team: 'maintenance', skill: 'heating', unitId: ARBIO.loft31, buildingId: ARBIO.backBuilding, dueBy: '2026-11-30T12:00:00.000Z' })
    const choice = reconcilerApi.pickContractor(log.world, t, deps)
    expect(choice).toEqual({ contractor: deps.directory.getContractor(asId(ARBIO.kowalczyk)), reason: 'available', earliest: { from: '2026-11-30T08:00:00.000Z', to: '2026-11-30T15:00:00.000Z' } })
  })

  it('Hofgarten (Vienna): Installateur Wagner works Saturday 08:00 to 12:00 in Vienna time', () => {
    const { deps, log } = setup()
    const t = ticket(log, { id: 't_tap', team: 'maintenance', skill: 'plumbing', unitId: ARBIO.hofgartenClassic3, buildingId: ARBIO.hofgarten, dueBy: '2026-11-28T12:00:00.000Z' })
    const choice = reconcilerApi.pickContractor(log.world, t, deps)
    expect(choice.contractor?.name).toBe('Installateur Wagner')
    expect(choice.earliest).toEqual({ from: '2026-11-28T09:00:00.000Z', to: '2026-11-28T11:00:00.000Z' })
  })

  it('Lindenhof: no pest control serves Berlin', () => {
    const { deps, log } = setup()
    const t = ticket(log, { id: 't_pests', team: 'maintenance', skill: 'pest_control', unitId: ARBIO.loft31, buildingId: ARBIO.backBuilding, dueBy: '2026-11-29T09:00:00.000Z' })
    expect(reconcilerApi.pickContractor(log.world, t, deps)).toEqual({ reason: 'none_for_team' })
  })
})

describe('working hours in the building time zone', () => {
  it('converts local wall-clock times across daylight saving time', () => {
    expect(new Date(localToUtc(2026, 11, 30, 7 * 60, 'Europe/Berlin')).toISOString()).toBe('2026-11-30T06:00:00.000Z')
    expect(new Date(localToUtc(2026, 7, 6, 7 * 60, 'Europe/Berlin')).toISOString()).toBe('2026-07-06T05:00:00.000Z')
    expect(new Date(localToUtc(2026, 3, 29, 9 * 60, 'Europe/Vienna')).toISOString()).toBe('2026-03-29T07:00:00.000Z')
  })

  it('lists the overlapping intervals, clipped to the start', () => {
    const hours = { 6: [{ from: '08:00', to: '12:00' }], 1: [{ from: '07:30', to: '16:30' }] }
    const from = Date.parse('2026-11-28T09:00:00.000Z')
    const to = Date.parse('2026-11-30T07:00:00.000Z')
    expect(workingIntervals(hours, 'Europe/Vienna', from, to).map((i) => [new Date(i.from).toISOString(), new Date(i.to).toISOString()])).toEqual([
      ['2026-11-28T09:00:00.000Z', '2026-11-28T11:00:00.000Z'],
      ['2026-11-30T06:30:00.000Z', '2026-11-30T15:30:00.000Z'],
    ])
  })
})
