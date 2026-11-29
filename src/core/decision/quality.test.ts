import { describe, expect, it } from 'vitest'
import type { CoreDeps, DecisionContext, DecisionModel, DecisionRecorded, NewEvent } from '@core/contracts'
import { seedReference } from '@data/seed'
import { derivedAttribute, equipmentAbsent } from './derived-attributes'
import { allowedActions } from './menu'
import { execute } from './execute'
import { step } from './step'
import { CASE_1, S01, STUDIO_11, WorldBuilder, makeDeps, makeRedactor } from './test-support'
import { asId } from '@core/contracts'
import type { BuildingId, ReservationId, UnitId } from '@core/contracts'

/** Lindenhof Balcony 21 (front building, S04): central heating, no electric heater in the flat. */
const BALCONY_21 = {
  reservationId: asId<ReservationId>('rsv-03585cf0370c'),
  unitId: asId<UnitId>('unt-6afae923ccc8'),
  buildingId: asId<BuildingId>('bld-c4dd6b9eba2c'),
}

/** people.json: the colleague of Guest Communication on the night phone (an invented number, like all of the pack). */
const NIGHT_PHONE = '+493023125192'

function countingModel(choice = 0): DecisionModel & { calls: DecisionContext[] } {
  const calls: DecisionContext[] = []
  return { ref: { provider: 'test', model: 'counting' }, calls, decide: async context => (calls.push(context), { choice, confidence: 0.9, rationale: 'test' }) }
}

function recordOf(events: NewEvent[]): DecisionRecorded {
  const first = events[0]?.payload
  if (first?.type !== 'decision.recorded') throw new Error('first event is not decision.recorded')
  return first
}

const guestTexts = (events: NewEvent[]): string[] =>
  events.map(event => event.payload).flatMap(p => (p.type === 'agent.message_sent' ? [p.text] : []))

async function run(builder: WorldBuilder, model: DecisionModel, deps: CoreDeps = makeDeps()): Promise<NewEvent[]> {
  return step(builder.world(), CASE_1, deps, model, makeRedactor(deps))
}

const unit = (id: string) => seedReference.units.find(candidate => candidate.id === id)

describe('derived unit attributes (the way in from the check-in steps)', () => {
  const deps = makeDeps()

  it('S02: checkin.instructions is the way in door by door, without the backup key and without the battery note', () => {
    const text = derivedAttribute('checkin.instructions', unit(STUDIO_11.unitId), deps.directory.getReservation(STUDIO_11.reservationId), deps.directory)
    expect(typeof text).toBe('string')
    expect(text).toContain('Courtyard gate:')
    expect(text).toContain('From 22:00 to 06:00 use your code')
    expect(text).toContain('Apartment door:')
    expect(text).not.toMatch(/batter/i)
    expect(text).not.toMatch(/key box|bike room/i)
    expect(text).not.toMatch(/\d{4,}/)
  })

  it('S02: lock.backup.location names the key box without any code or "ask us"', () => {
    const text = derivedAttribute('lock.backup.location', unit(STUDIO_11.unitId), undefined, deps.directory)
    expect(text).toBe('A key box is in the bike room of the courtyard (left side).')
  })

  it('checkin.time is the booking’s check-in time in the building’s zone', () => {
    const reservation = deps.directory.getReservation(STUDIO_11.reservationId)
    expect(derivedAttribute('checkin.time', unit(STUDIO_11.unitId), reservation, deps.directory)).toMatch(/^\d{2}:\d{2}$/)
  })

  it('a step whose text holds a code-like number is never used', () => {
    const base = unit(STUDIO_11.unitId)
    if (base === undefined) throw new Error('no unit')
    const leaky = { ...base, checkInSteps: [{ order: 1, layer: 'unit' as const, title: 'Apartment door', instructions: 'Type 4711 and press the check mark.' }] }
    expect(derivedAttribute('checkin.instructions', leaky, undefined, deps.directory)).toBeUndefined()
  })

  it('S04: Balcony 21 lists equipment but no electric heater, Loft 31 has one', () => {
    expect(equipmentAbsent('equipment.electric_heater.location', unit(BALCONY_21.unitId))).toBe(true)
    expect(equipmentAbsent('equipment.electric_heater.location', unit(S01.unitId))).toBe(false)
    expect(equipmentAbsent('heating.thermostat.location', unit(BALCONY_21.unitId))).toBe(false)
  })
})

describe('S02 at 10:00: Daniel asks whether a late arrival is fine', () => {
  function daniel(): WorldBuilder {
    return new WorldBuilder()
      .openCase({ ref: STUDIO_11, source: 'import', channel: 'channel_manager' })
      .guestSays('Hello, I will arrive late, maybe around 23:30. Is self check-in possible?', STUDIO_11.reservationId)
      .classify('arrival_info')
      .facts({ 'arrival_info.topic': 'late_arrival', 'stay.late_arrival': true })
  }

  it('the way in is explained from the unit data: no back-office question about checkin.instructions', async () => {
    const builder = daniel()
    const menu = allowedActions(builder.world(), CASE_1, makeDeps()).map(entry => entry.action)
    expect(menu).toContainEqual({ type: 'instruct_guest', stepId: 'explain_self_check_in' })
    expect(menu).not.toContainEqual({ type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: 'checkin.instructions' })
    const model = countingModel()
    const events = await run(builder, model)
    expect(model.calls).toHaveLength(0)
    expect(recordOf(events).chosen).toEqual({ type: 'instruct_guest', stepId: 'explain_self_check_in' })
    const [text] = guestTexts(events)
    expect(text).toContain('at any time of day or night')
    expect(text).toContain('From 22:00 to 06:00 use your code')
    expect(text).not.toMatch(/\d{4,}/)
  })
})

describe('S04: no question about an electric heater the flat does not have', () => {
  it('Balcony 21 with the central heating out: the heater step is not on the menu, nobody is asked where it stands', () => {
    const builder = new WorldBuilder()
      .openCase({ ref: BALCONY_21, source: 'import', channel: 'channel_manager' })
      .guestSays('We let it run for 5 minutes. Still cold. The radiators are cold too.', BALCONY_21.reservationId)
      .classify('heating')
      .facts({ 'heating.status': 'all_cold', 'heating.restored': false, 'heating.scope': 'building' })
    const menu = allowedActions(builder.world(), CASE_1, makeDeps()).map(entry => entry.action)
    expect(menu).not.toContainEqual({ type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: 'equipment.electric_heater.location' })
    expect(menu).not.toContainEqual({ type: 'instruct_guest', stepId: 'use_electric_heater' })
    expect(menu).toContainEqual({ type: 'propose_plan' })
  })
})

describe('offering a person is a choice, never the whole answer', () => {
  /** S01 after the plan went out: the guest is frustrated (level-1 signal) and asks "Any news?". */
  function waitingOnPlan(): WorldBuilder {
    const deps = makeDeps()
    const builder = new WorldBuilder()
      .openCase({ ref: S01, source: 'import', channel: 'channel_manager' })
      .guestSays('No heating, F.28, 15 degrees, our son is 2.', S01.reservationId)
      .classify('heating')
      .facts({
        'heating.status': 'all_cold',
        'heating.error_code': 'F.28',
        'heating.boiler_display': 'error_code',
        'household.small_child': true,
        'heating.reset_tried_today': true,
        'heating.restored': false,
        'heating.interim_heat_enough': false,
      })
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    return builder
      .add({ type: 'signal.raised', caseId: CASE_1, signal: 'negative_tone', level: 1, evidence: 'frustrated' })
      .guestSays('Any news? It is getting colder.', S01.reservationId)
  }

  it('with the offer the only real move, waiting stays on the menu and the model is asked', async () => {
    const builder = waitingOnPlan()
    const menu = allowedActions(builder.world(), CASE_1, makeDeps()).map(entry => entry.action)
    expect(menu).toEqual([{ type: 'wait', on: 'guest' }, { type: 'offer_human' }, { type: 'ask_backoffice', kind: 'other' }])
    const model = countingModel(0)
    const events = await run(builder, model)
    expect(model.calls).toHaveLength(1)
    expect(guestTexts(events)[0]).toContain('The plan is just above')
  })

  it('an offer the model chooses comes after the state of the plan, so "Any news?" is answered first', async () => {
    const events = await run(waitingOnPlan(), countingModel(1))
    const texts = guestTexts(events)
    expect(texts).toHaveLength(2)
    expect(texts[0]).toContain('The plan is just above')
    expect(texts[1]).toContain('talk to a person')
  })
})

describe('S02 at 23:46: the guest stands at the apartment door whose keypad cannot reach the lock', () => {
  function lockout(): WorldBuilder {
    return new WorldBuilder()
      .at('2026-11-28T22:40:00.000Z')
      .openCase({ ref: STUDIO_11, source: 'proactive', channel: 'system', issueKey: 'lock_battery_low:sml-a8eb8ee4c426:rsv-198d6c3f0eda' })
      .classify('access')
      .facts({ 'access.lock_battery_low': true, 'stay.arrives_tonight': true, 'lock.backup.key_storage': 'keybox' }, 'system')
      .facts({ 'access.device_offline': true, 'access.guest_at_door': true, 'access.layer': 'apartment_door', 'access.status': 'code_not_working' }, 'system')
  }

  it('the guest is told the way to the backup key at once, without asking the model, and no code is in the text', async () => {
    const model = countingModel()
    const events = await run(lockout(), model, makeDeps({ now: '2026-11-28T22:46:30.000Z' }))
    expect(model.calls).toHaveLength(0)
    expect(recordOf(events).chosen).toEqual({ type: 'instruct_guest', stepId: 'go_to_backup_key' })
    const [text] = guestTexts(events)
    expect(text).toContain('bike room')
    // B: the way in and the night phone number in one message (23:46 in Berlin, the office closed at 23:00).
    expect(text).toContain(NIGHT_PHONE)
    expect(text?.replace(NIGHT_PHONE, '')).not.toMatch(/\d{4,}/)
  })

  it('retyping the code is not suggested when the lock does not react', () => {
    const menu = allowedActions(lockout().world(), CASE_1, makeDeps({ now: '2026-11-28T22:46:30.000Z' })).map(entry => entry.action)
    expect(menu).not.toContainEqual({ type: 'instruct_guest', stepId: 'retype_code_slowly' })
  })

  it('without the door facts the battery case stays quiet for a guest who knows nothing', async () => {
    const builder = new WorldBuilder()
      .at('2026-11-28T17:30:00.000Z')
      .openCase({ ref: STUDIO_11, source: 'proactive', channel: 'system' })
      .classify('access')
      .facts({ 'access.lock_battery_low': true, 'stay.arrives_tonight': true }, 'system')
    const events = await run(builder, countingModel(), makeDeps({ now: '2026-11-28T17:31:00.000Z' }))
    expect(guestTexts(events)).toEqual([])
  })
})

describe('a guest who has not arrived is not asked about the flat', () => {
  it('S02 at 18:30: Daniel’s proactive heating case asks him nothing about radiators before he is there', () => {
    const builder = new WorldBuilder()
      .at('2026-11-28T17:20:00.000Z')
      .openCase({ ref: STUDIO_11, source: 'proactive', channel: 'system', issueKey: 'arrival_into_open_problem:rsv-198d6c3f0eda:heating:bld-c4dd6b9eba2c' })
      .classify('heating')
      .facts({ 'heating.scope': 'building', 'heating.building_outage_at_arrival': true }, 'system')
    const deps = makeDeps({ now: '2026-11-28T17:30:00.000Z' })
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    const menu = allowedActions(builder.world(), CASE_1, deps).map(entry => entry.action.type)
    expect(menu).not.toContain('ask_guest')
    expect(menu).not.toContain('request_media')
  })
})
