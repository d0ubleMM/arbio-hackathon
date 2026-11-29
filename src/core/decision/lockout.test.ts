import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, CoreDeps, DecisionContext, DecisionModel, NewEvent, ReservationId, UnitId } from '@core/contracts'
import { reconcilerApi } from '@core/reconciler'
import { allowedActions } from './menu'
import { execute } from './execute'
import { guestLockedOut, nightPhone, phoneAlmostEmpty } from './night-phone'
import { step } from './step'
import { CASE_1, KANALBLICK_LOFT, STUDIO_11, WorldBuilder, makeDeps, makeRedactor } from './test-support'

/**
 * B: a locked-out guest at night gets the allowed way in and the night phone number in one message, and no
 * text names the next shift. 01:00 in Berlin; the back office is open 07:00 to 23:00.
 */

const NIGHT = '2026-11-29T00:00:00.000Z'
/** people.json: the colleague of Guest Communication on the night phone (an invented number, like all of the pack). */
const NIGHT_PHONE = '+493023125192'
/** Lindenhof Balcony 21: a keypad lock, like most flats. */
const BALCONY_21 = {
  reservationId: asId<ReservationId>('rsv-03585cf0370c'),
  unitId: asId<UnitId>('unt-6afae923ccc8'),
  buildingId: asId<BuildingId>('bld-c4dd6b9eba2c'),
}

/** The stay after Daniel's in Studio 11: check-in on 1 Dec, two and a half days after this night. */
const NEXT_IN_STUDIO_11 = { ...STUDIO_11, reservationId: asId<ReservationId>('rsv-56d7e9131edb') }

function countingModel(): DecisionModel & { calls: DecisionContext[] } {
  const calls: DecisionContext[] = []
  return { ref: { provider: 'test', model: 'counting' }, calls, decide: async context => (calls.push(context), { choice: 0, confidence: 0.9, rationale: 'test' }) }
}

const texts = (events: NewEvent[]): string[] => events.flatMap(event => (event.payload.type === 'agent.message_sent' ? [event.payload.text] : []))
const NEXT_SHIFT = /07:00|wieder da|are back|next shift|morgen ab|tomorrow from/i

function lockedOut(ref: typeof STUDIO_11, language = 'de'): WorldBuilder {
  return new WorldBuilder(Date.parse(NIGHT) - 60_000)
    .openCase({ ref, language })
    .guestSays('Wir haben uns ausgesperrt, der Schlüssel ist drinnen.', ref.reservationId)
    .classify('access')
    .facts({ 'access.status': 'locked_out' })
}

async function turn(builder: WorldBuilder, deps: CoreDeps): Promise<{ events: NewEvent[]; calls: number }> {
  const model = countingModel()
  const events = await step(builder.world(), CASE_1, deps, model, makeRedactor(deps))
  return { events, calls: model.calls.length }
}

describe('the night phone number', () => {
  it('comes from the directory: the colleague of the policy’s night-phone team who holds the night phone', () => {
    expect(nightPhone(makeDeps({ now: NIGHT }))).toBe(NIGHT_PHONE)
  })

  it('the guest line the operator configured wins over the directory', () => {
    expect(nightPhone({ ...makeDeps({ now: NIGHT }), guestHelpPhone: '+4930555000111' })).toBe('+4930555000111')
  })
})

describe('"we locked ourselves out" at 01:00', () => {
  it('a flat with a keypad: the way in (the personal code) and the night number in one message, nobody is asked which door', async () => {
    const deps = makeDeps({ now: NIGHT })
    const { events, calls } = await turn(lockedOut(BALCONY_21), deps)
    expect(calls).toBe(0)
    expect(events[0]?.payload).toMatchObject({ type: 'decision.recorded', chosen: { type: 'instruct_guest', stepId: 'open_with_personal_code' } })
    const said = texts(events)
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('persönlichen Code')
    expect(said[0]).toContain(NIGHT_PHONE)
    expect(said.join(' ')).not.toMatch(NEXT_SHIFT)
    expect(said.join(' ')).not.toContain('Welche Tür')
    expect(said[0]?.replace(NIGHT_PHONE, '')).not.toMatch(/\d{4,}/)
  })

  it('a flat with a key lock: the team on call is the way in, at once and with the night number; nothing waits for 07:00', async () => {
    const deps = makeDeps({ now: NIGHT })
    const builder = lockedOut(KANALBLICK_LOFT)
    // C: the emergency job for the team on call exists before the guest confirms anything.
    const created = reconcilerApi.reconcile(builder.world(), deps).flatMap(event => (event.payload.type === 'ticket.created' ? [event.payload] : []))
    expect(created.map(ticket => [ticket.derivedFrom.workRuleId, ticket.priority])).toContainEqual(['no_way_in_on_call', 'emergency'])
    const { events, calls } = await turn(builder, deps)
    expect(calls).toBe(0)
    expect(events[0]?.payload).toMatchObject({ type: 'decision.recorded', chosen: { type: 'propose_plan' } })
    const plan = events.flatMap(event => (event.payload.type === 'plan.proposed' ? [event.payload] : []))[0]
    expect(plan?.steps.map(item => item.label)).toContain('Unser Bereitschaftsteam sorgt dafür, dass du hineinkommst')
    const said = texts(events)
    expect(said.join(' ')).toContain(NIGHT_PHONE)
    expect(said.join(' ')).not.toMatch(NEXT_SHIFT)
    expect(said.join(' ')).not.toContain('Welche Tür')
  })

  it('no holding text for an access emergency names the next shift: the back-office question is urgent and the guest gets a time and the number', () => {
    const deps = makeDeps({ now: NIGHT })
    for (const ref of [BALCONY_21, KANALBLICK_LOFT, STUDIO_11]) {
      const events = execute(lockedOut(ref).world(), CASE_1, { type: 'ask_backoffice', kind: 'other' }, deps, 'locked out')
      const question = events.flatMap(event => (event.payload.type === 'question.asked' ? [event.payload] : []))[0]
      expect(question?.urgency).toBe('now')
      const [said] = texts(events)
      expect(said).toContain('dringend')
      expect(said).toMatch(/bis \d{2}:\d{2} Uhr/)
      expect(said).toContain(NIGHT_PHONE)
      expect(said).not.toMatch(NEXT_SHIFT)
    }
  })

  it('by day the same guest gets the way in without the night number', async () => {
    const deps = makeDeps({ now: '2026-11-28T13:00:00.000Z' })
    const { events } = await turn(lockedOut(BALCONY_21), deps)
    expect(texts(events).join(' ')).not.toContain(NIGHT_PHONE)
  })

  it('a guest who is inside again is no access emergency: an ordinary question waits for the shift as before', () => {
    const deps = makeDeps({ now: NIGHT })
    const builder = lockedOut(BALCONY_21).facts({ 'access.inside': true }, 'guest_confirmed')
    const [said] = texts(execute(builder.world(), CASE_1, { type: 'ask_backoffice', kind: 'other' }, deps, 'left a bag outside'))
    expect(said).not.toContain(NIGHT_PHONE)
  })

  it('the menu of a locked-out guest never offers "open the key box" before its code was delivered', () => {
    const deps = makeDeps({ now: NIGHT })
    const builder = lockedOut(STUDIO_11).facts({ 'access.at_backup_key': true }, 'guest_confirmed')
    expect(allowedActions(builder.world(), CASE_1, deps).map(entry => entry.action)).toEqual([{ type: 'run_system_action', ruleId: 'send_backup_key_code' }])
    const sent = builder.facts({ 'access.backup_code_sent': true }, 'system')
    expect(allowedActions(sent.world(), CASE_1, deps).map(entry => entry.action)).toContainEqual({ type: 'instruct_guest', stepId: 'open_key_box' })
  })
})

describe('locked out means: the stay has started, or the guest stands at the door or the key box', () => {
  function noCode(ref: typeof STUDIO_11): WorldBuilder {
    return new WorldBuilder(Date.parse(NIGHT) - 60_000)
      .openCase({ ref, language: 'de' })
      .guestSays('Ich habe noch keinen Türcode bekommen.', ref.reservationId)
      .classify('access')
      .facts({ 'access.status': 'no_code_received' })
  }
  const ask = (builder: WorldBuilder, deps: CoreDeps) => {
    const events = execute(builder.world(), CASE_1, { type: 'ask_backoffice', kind: 'other' }, deps, 'no code yet')
    const question = events.flatMap(event => (event.payload.type === 'question.asked' ? [event.payload] : []))[0]
    return { question, said: texts(events).join(' ') }
  }
  const caseOf = (builder: WorldBuilder) => {
    const found = builder.world().cases[CASE_1]
    if (found === undefined) throw new Error('no case')
    return found
  }

  it('days before arrival, "no code arrived" at night is no emergency: the question waits for the shift, no night number', () => {
    const deps = makeDeps({ now: NIGHT })
    const stay = deps.directory.getReservation(NEXT_IN_STUDIO_11.reservationId)
    expect(Date.parse(stay?.checkIn ?? '')).toBeGreaterThan(Date.parse(NIGHT) + 48 * 3_600_000)
    const builder = noCode(NEXT_IN_STUDIO_11)
    expect(guestLockedOut(caseOf(builder), deps)).toBe(false)
    const { question, said } = ask(builder, deps)
    expect(question?.urgency).toBe('next_shift')
    expect(said).not.toContain('dringend')
    expect(said).not.toContain(NIGHT_PHONE)
  })

  it('the same words from a guest whose stay has started are an emergency', () => {
    const deps = makeDeps({ now: NIGHT })
    const stay = deps.directory.getReservation(STUDIO_11.reservationId)
    expect(Date.parse(stay?.checkIn ?? '')).toBeLessThanOrEqual(Date.parse(NIGHT))
    const builder = noCode(STUDIO_11)
    expect(guestLockedOut(caseOf(builder), deps)).toBe(true)
    const { question, said } = ask(builder, deps)
    expect(question?.urgency).toBe('now')
    expect(said).toContain('dringend')
    expect(said).toContain(NIGHT_PHONE)
  })

  it.each([
    ['the lock devices see the guest at the door', { 'access.guest_at_door': true }],
    ['the guest stands at the key box', { 'access.at_backup_key': true }],
    ['the door fell shut behind the guest', { 'access.status': 'locked_out' }],
  ] as const)('before check-in, %s: locked out all the same', (_label, facts) => {
    const deps = makeDeps({ now: NIGHT })
    const builder = noCode(NEXT_IN_STUDIO_11).facts({ ...facts }, 'system')
    expect(guestLockedOut(caseOf(builder), deps)).toBe(true)
    expect(ask(builder, deps).question?.urgency).toBe('now')
  })
})

describe('a guest whose phone is almost empty', () => {
  const saying = (text: string) => lockedOut(STUDIO_11).guestSays(text, STUDIO_11.reservationId).world().cases[CASE_1]
  const almostEmpty = (text: string): boolean => {
    const c = saying(text)
    if (c === undefined) throw new Error('no case')
    return phoneAlmostEmpty(c)
  }

  it.each(['My phone has 8% battery.', 'Hello?? My phone has 8 % battery', 'my phone is at 10%', 'Mein Handy hat nur noch 5 % Akku.', 'Mein Akku ist bei 0%'])('is read from "%s"', text => {
    expect(almostEmpty(text)).toBe(true)
  })

  it.each(['My phone has 80% battery.', 'My phone is at 100 %, no worries.', 'Mein Handy hat 80 % Akku.', 'Mein Akku ist bei 100%', 'My phone has 18% left', 'my phone shows 110%'])('is not read from "%s"', text => {
    expect(almostEmpty(text)).toBe(false)
  })
})
