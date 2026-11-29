import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CoreDeps, DecisionModel, EventEnvelope, EventId, GuestMessageReceived, IsoTime, NewEvent } from '@core/contracts'
import { reconcilerApi } from '@core/reconciler'
import { execute } from './execute'
import { react } from './reactions'
import { step } from './step'
import { CASE_1, S01, WorldBuilder, makeDeps, makeRedactor } from './test-support'

/**
 * E: a guest with a running job hears about that job first, and a guest who writes into a case a person has
 * gets a short acknowledgement with the time of the reply.
 */

const texts = (events: NewEvent[]): string[] => events.flatMap(event => (event.payload.type === 'agent.message_sent' ? [event.payload.text] : []))
const firstEntry: DecisionModel = { ref: { provider: 'test', model: 'first' }, decide: async () => ({ choice: 0, confidence: 0.9, rationale: 'test' }) }

/** S01 at 10:00 (Saturday): F.28, a child of two, the reset did not hold. */
function s01(): WorldBuilder {
  return new WorldBuilder(Date.parse('2026-11-28T09:00:00.000Z'))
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
}

describe('E1: the status names the running work before any "as soon as you confirm"', () => {
  it('S01: plan proposed and the emergency boiler job already open: "Any news?" gets the job, then the note about the plan', async () => {
    const deps: CoreDeps = makeDeps({ now: '2026-11-28T09:10:00.000Z' })
    const builder = s01()
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    // The emergency job starts without waiting for the confirmation (work rules with actFirst).
    const created = reconcilerApi.reconcile(builder.world(), deps).filter(event => event.payload.type === 'ticket.created')
    expect(created.length).toBeGreaterThan(0)
    builder.addAll(created)
    expect(builder.world().cases[CASE_1]?.plan?.status).toBe('proposed')
    builder.guestSays('Any news?', S01.reservationId)
    const [said] = texts(await step(builder.world(), CASE_1, deps, firstEntry, makeRedactor(deps)))
    if (said === undefined) throw new Error('no reply')
    // The running work first ...
    expect(said).toMatch(/^Thank you for your message\. We (?:send|have|are)/)
    expect(said).not.toContain('as soon as you confirm it, we get started')
    // ... then what still waits for the guest, after it.
    expect(said.indexOf('still waiting for your confirmation')).toBeGreaterThan(said.indexOf('Thank you for your message'))
  })

  it('S01 at 10:20: the urgent job runs before any plan: "Any news?" gets the job and the next update time first, then the plan', async () => {
    const deps: CoreDeps = makeDeps({ now: '2026-11-28T09:20:00.000Z' })
    const builder = s01()
    // The emergency job starts without a plan (work rules with actFirst): no plan was proposed yet.
    const created = reconcilerApi.reconcile(builder.world(), deps).filter(event => event.payload.type === 'ticket.created')
    expect(created.length).toBeGreaterThan(0)
    builder.addAll(created)
    expect(builder.world().cases[CASE_1]?.plan).toBeUndefined()
    builder.guestSays('Any news? It is getting colder. The heater only warms the living room.', S01.reservationId)
    const events = execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps)
    expect(events.map(event => event.payload.type)).toEqual(['plan.proposed', 'agent.message_sent'])
    const [said] = texts(events)
    if (said === undefined) throw new Error('no reply')
    // The running job and the time of the next update come first, before any introduction ...
    expect(said).toMatch(/^Thank you for your message\. We (?:send|have|are)/)
    expect(said).toMatch(/by \d{2}:\d{2} at the latest/)
    expect(said).not.toContain('I have read your messages so far')
    expect(said).not.toContain('Here is what I understood and what happens next.')
    // ... then the plan card for what is left.
    expect(said.indexOf('for the remaining steps')).toBeGreaterThan(said.indexOf('at the latest'))
  })

  it('the first plan without a running job keeps its introduction', () => {
    const deps: CoreDeps = makeDeps({ now: '2026-11-28T09:10:00.000Z' })
    const [said] = texts(execute(s01().world(), CASE_1, { type: 'propose_plan' }, deps))
    expect(said).toContain('Here is what I understood and what happens next.')
  })

  it('a plan without any running work still says that it waits for the confirmation', async () => {
    const deps: CoreDeps = makeDeps({ now: '2026-11-28T09:10:00.000Z' })
    const builder = s01()
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    builder.guestSays('Any news?', S01.reservationId)
    const [said] = texts(await step(builder.world(), CASE_1, deps, firstEntry, makeRedactor(deps)))
    expect(said).toContain('The plan is just above')
  })
})

describe('E2: a guest writes into a case that was handed to a person', () => {
  function handedOver(language = 'en'): WorldBuilder {
    const builder = new WorldBuilder(Date.parse('2026-11-28T12:30:00.000Z'))
      .openCase({ ref: S01, source: 'import', channel: 'channel_manager', language })
      .guestSays('No heating, F.28', S01.reservationId)
      .classify('heating')
    return builder
      .add({ type: 'case.handed_over', caseId: CASE_1, reason: 'playbook_rule', summary: ['Handed over'] })
      .add({ type: 'agent.message_sent', caseId: CASE_1, messageId: asId('message_handover'), kind: 'holding', text: 'A colleague is taking over and will reply here by 13:50.' })
  }

  /** The reaction to the guest message the builder stored last, as the engine calls it. */
  function reactToLastMessage(builder: WorldBuilder, deps: CoreDeps): NewEvent[] {
    const world = builder.world()
    const last = world.cases[CASE_1]?.transcript.at(-1)
    if (last === undefined || last.from !== 'guest') throw new Error('the last turn is not the guest’s')
    const payload: GuestMessageReceived = { type: 'guest.message_received', caseId: CASE_1, messageId: last.id, text: last.text, via: 'chat', mediaIds: [] }
    const event: EventEnvelope<GuestMessageReceived> = { id: asId<EventId>('event_guest'), seq: 999, at: last.at as IsoTime, actor: { kind: 'guest', reservationId: S01.reservationId }, payload }
    return react(world, event, deps)
  }

  it('S01 at 17:10, "So we will be cold until Monday??": a short acknowledgement with the reply time, no silence', () => {
    const builder = handedOver().at('2026-11-28T16:09:58.000Z').guestSays('So we will be cold until Monday??', S01.reservationId)
    const events = reactToLastMessage(builder, makeDeps({ now: '2026-11-28T16:10:00.000Z' }))
    expect(events.map(event => event.payload.type)).toEqual(['agent.message_sent'])
    expect(events[0]?.payload).toMatchObject({ kind: 'holding' })
    const [said] = texts(events)
    expect(said).toBe('Thank you, your message has arrived. I have passed it to the colleague who has your request. You will get a reply here by 17:25.')
  })

  it('in German with du, and at night the time is the night phone’s', () => {
    const builder = handedOver('de').at('2026-11-28T23:29:58.000Z').guestSays('Hallo? Ist da noch jemand?', S01.reservationId)
    const [said] = texts(reactToLastMessage(builder, makeDeps({ now: '2026-11-28T23:30:00.000Z' })))
    expect(said).toBe('Danke, deine Nachricht ist angekommen. Ich habe sie an die Kollegin oder den Kollegen weitergegeben, bei dem dein Anliegen liegt. Du bekommst hier bis 01:00 Uhr eine Antwort.')
    expect(said).not.toMatch(/\bSie\b|Ihnen|[–—]| - /)
  })

  it('not again right after the handover text, an earlier acknowledgement or a colleague’s reply', () => {
    const justHandedOver = handedOver().guestSays('ok thanks', S01.reservationId)
    expect(reactToLastMessage(justHandedOver, makeDeps({ now: justHandedOver.now() }))).toEqual([])

    const acknowledged = handedOver().at('2026-11-28T16:09:58.000Z').guestSays('Any news?', S01.reservationId)
    acknowledged.addAll(reactToLastMessage(acknowledged, makeDeps({ now: '2026-11-28T16:10:00.000Z' })))
    acknowledged.guestSays('Hello??', S01.reservationId)
    expect(reactToLastMessage(acknowledged, makeDeps({ now: acknowledged.now() }))).toEqual([])

    const answered = handedOver().at('2026-11-28T16:09:58.000Z')
      .add({ type: 'staff.message_sent', caseId: CASE_1, messageId: asId('message_staff'), staffId: asId('staff_1'), text: 'I am on it.' })
      .guestSays('Thank you', S01.reservationId)
    expect(reactToLastMessage(answered, makeDeps({ now: answered.now() }))).toEqual([])
  })

  it('a case the agent still has gets no acknowledgement: the agent answers itself', () => {
    const builder = new WorldBuilder().openCase({ ref: S01 }).guestSays('No heating', S01.reservationId).classify('heating')
    expect(reactToLastMessage(builder, makeDeps()).filter(event => event.payload.type === 'agent.message_sent')).toEqual([])
  })
})
