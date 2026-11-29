import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EventEnvelope, EventPayload, FactAssertion, FactExtraction, FactValue, MessageId, NewEvent, PerceptionModel, PlanId } from '@core/contracts'
import { createGeminiPerception } from '@adapters/gemini'
import { EXTRACT_FACTS_INSTRUCTIONS, EXTRACT_HISTORY_INSTRUCTIONS } from '@adapters/gemini/extract-facts'
import { answer, fakeApi, fakeDeps, TEST_CONFIG } from '@adapters/gemini/testkit'
import type { FakeApi } from '@adapters/gemini/testkit'
import { createMockPerception } from '@adapters/mock'
import { createEngineIoWith } from './index'
import { createHarness, Log, opened, S01, type Harness } from './test-support'

/**
 * Regression tests for two gaps of the first end-to-end run:
 * - models-1 (security audit): a typed answer became a fact, a model prompt and a ticket line unredacted.
 * - fact extraction read "the heater only warms the living room" as a change of heating.status (S01, 10:20).
 */

const CASE = asId<CaseId>('case_s01')
const MODEL = { provider: 'mock', model: 'x' }
/** The three things of this stay that must never leave the guest's own message. */
const PRIVATE = ['Zielińska', '9877347', S01.doorCode]
const TYPED = `13:00 please. This is ${S01.guestName}, call me on ${S01.guestPhone}, the door code ${S01.doorCode} jams.`

const NOTHING_READ = { guest_summary: [], wants_human: false, tone: 'calm', suspected_injection: false }

type ExtractInput = Parameters<PerceptionModel['extractFacts']>[0]

interface Setup {
  harness: Harness
  log: Log
  io: ReturnType<typeof createEngineIoWith>
}

function setup(perception: PerceptionModel, playbookId?: string): Setup {
  const harness = createHarness()
  harness.deps.models.perception = perception
  const log = new Log(harness)
  log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
  if (playbookId !== undefined) log.add({ type: 'case.classified', caseId: CASE, playbookId, category: playbookId, confidence: 0.9, model: MODEL })
  return { harness, log, io: createEngineIoWith(harness.deps, { mediaTools: harness.tools }) }
}

/** The real Gemini adapter on its fake API: what it records is the prompt a provider would have received. */
function gemini(replies: unknown[] = [NOTHING_READ]): { perception: PerceptionModel; api: FakeApi } {
  const api = fakeApi({ interactions: replies.map(reply => answer(reply)) })
  return { perception: createGeminiPerception(TEST_CONFIG, fakeDeps(), { client: api, retryDelayMs: 1 }), api }
}

/** The mock perception with a scripted extraction, recording every extraction input as it arrived. */
function scripted(facts: FactExtraction['facts'] = []): PerceptionModel & { inputs: ExtractInput[] } {
  const base = createMockPerception()
  const inputs: ExtractInput[] = []
  return {
    ...base,
    inputs,
    extractFacts: async input => {
      inputs.push(input)
      return { facts, guestSummary: [], wantsHuman: false, tone: 'calm', suspectedInjection: false }
    },
  }
}

type GuestMessage = Extract<EventPayload, { type: 'guest.message_received' }>

let messageCount = 0
function message(text: string, over: Partial<GuestMessage> = {}): GuestMessage {
  messageCount += 1
  return { type: 'guest.message_received', caseId: CASE, messageId: asId<MessageId>(`msg_guest_${messageCount}`), text, via: 'chat', mediaIds: [], ...over }
}

function agentSays(log: Log, text: string, over: Partial<Extract<EventPayload, { type: 'agent.message_sent' }>> = {}): void {
  messageCount += 1
  log.add({ type: 'agent.message_sent', caseId: CASE, messageId: asId<MessageId>(`msg_agent_${messageCount}`), kind: 'status', text, ...over })
}

function assertFacts(log: Log, source: Extract<EventPayload, { type: 'facts.asserted' }>['source'], provenance: FactAssertion['provenance'], facts: Record<string, FactValue>): void {
  const at = log.events.at(-1)?.at ?? asId('2026-11-28T09:00:00.000Z')
  log.add({ type: 'facts.asserted', caseId: CASE, source, assertions: Object.entries(facts).map(([key, value]) => ({ key, value, provenance, at })) })
}

function assertions(events: NewEvent[]): FactAssertion[] {
  return events.flatMap(event => (event.payload.type === 'facts.asserted' ? event.payload.assertions : []))
}

function expectNothingPrivate(what: unknown): void {
  const text = JSON.stringify(what)
  for (const secret of PRIVATE) expect(text).not.toContain(secret)
}

async function perceiveAndStore(run: Setup, event: EventEnvelope): Promise<NewEvent[]> {
  const events = await run.io.perceive(event, run.log.world)
  run.log.addAll(events)
  return events
}

it('keeps a current emergency out of model classification and fact extraction', async () => {
  const { perception, api } = gemini()
  const run = setup(perception)
  const event = run.log.add(message('es brennt in der wohnung'))
  expect(await run.io.perceive(event, run.log.world)).toEqual([])
  expect(api.interactions).toHaveLength(0)
})

describe('G8 (models-1): a typed answer is redacted before it becomes a fact', () => {
  it('asserts the typed text without the name, the phone number and the door code of the stay', async () => {
    const run = setup(scripted(), 'late_checkout')
    const event = run.log.add(message(TYPED, { structured: { factKey: 'late_checkout.requested_time', value: TYPED } }))
    const events = await run.io.perceive(event, run.log.world)

    const asserted = assertions(events)
    expect(asserted).toHaveLength(1)
    expect(asserted[0]).toMatchObject({ key: 'late_checkout.requested_time', provenance: 'guest_confirmed', sourceEventId: event.id })
    // What the answer is about survives; only the personal data and the secret are gone.
    expect(asserted[0]?.value).toContain('13:00')
    expectNothingPrivate(events)
    // The guest's own message keeps the raw text.
    expect(event.payload.text).toContain(S01.doorCode)
  })

  it('redacts before it bounds the length, so no half of a phone number survives the cut', async () => {
    const run = setup(scripted(), 'late_checkout')
    const long = `${'late '.repeat(97)}${S01.guestPhone} and ${S01.doorCode}`
    const events = await run.io.perceive(run.log.add(message('typed', { structured: { factKey: 'late_checkout.requested_time', value: long } })), run.log.world)

    const value = assertions(events)[0]?.value
    expect(typeof value).toBe('string')
    expect(JSON.stringify(value)).not.toMatch(/\d{4}/)
  })

  it('does not take a typed number that is the door code of the stay as a fact', async () => {
    const perception = scripted()
    const run = setup(perception, 'heating')
    const code = Number(S01.doorCode)
    const events = await run.io.perceive(run.log.add(message('typed', { structured: { factKey: 'heating.room_temperature_c', value: code } })), run.log.world)

    expect(assertions(events)).toEqual([])
    expectNothingPrivate(events)
    // An ordinary number is still the guest's confirmed answer.
    const plain = await run.io.perceive(run.log.add(message('15', { structured: { factKey: 'heating.room_temperature_c', value: 15 } })), run.log.world)
    expect(assertions(plain)).toMatchObject([{ key: 'heating.room_temperature_c', value: 15, provenance: 'guest_confirmed' }])
  })

  it('leaves a tapped option exactly as the playbook lists it', async () => {
    const run = setup(scripted(), 'heating')
    const events = await run.io.perceive(run.log.add(message('No radiator gets warm', { structured: { factKey: 'heating.status', value: 'all_cold' } })), run.log.world)
    expect(assertions(events)).toMatchObject([{ key: 'heating.status', value: 'all_cold', provenance: 'guest_confirmed' }])
  })

  it('answers "What is wrong?" with a redacted fact and redacted model calls', async () => {
    const { perception, api } = gemini([{ playbook_id: 'heating', confidence: 0.9, suspected_injection: false }, NOTHING_READ])
    const run = setup(perception)
    const typed = `No heating. ${S01.guestName}, ${S01.guestPhone}, code ${S01.doorCode}.`
    const events = await run.io.perceive(run.log.add(message(typed, { structured: { factKey: 'case.problem', value: typed } })), run.log.world)

    expect(assertions(events)[0]).toMatchObject({ key: 'case.problem', provenance: 'guest_confirmed' })
    expect(api.interactions.length).toBe(2)
    expectNothingPrivate(events)
    expectNothingPrivate(api.interactions)
  })
})

describe('G8 (models-1): known facts reach the model redacted', () => {
  it('passes string and list values of the known facts through the redactor of the stay', async () => {
    const perception = scripted()
    const run = setup(perception, 'heating')
    // Facts as an earlier version, a live session or a media analysis may have stored them: raw.
    assertFacts(run.log, 'guest_answer', 'guest_confirmed', {
      'case.problem': `Cold. ${S01.guestName}, ${S01.guestPhone}`,
      'heating.error_code': [`F.28`, `door ${S01.doorCode}`],
      'heating.room_temperature_c': Number(S01.doorCode),
      'heating.status': 'all_cold',
    })
    await run.io.perceive(run.log.add(message('Still cold.')), run.log.world)

    expect(perception.inputs).toHaveLength(1)
    const known = perception.inputs[0]?.known ?? []
    expect(known.map(fact => fact.key).sort()).toEqual(['case.problem', 'heating.error_code', 'heating.room_temperature_c', 'heating.status'])
    expect(known.find(fact => fact.key === 'heating.status')?.value).toBe('all_cold')
    expect(known.find(fact => fact.key === 'heating.error_code')?.value).toEqual(['F.28', expect.not.stringContaining(S01.doorCode)])
    expectNothingPrivate(perception.inputs)
  })

  it('typed answer, then the next message: no fact, no model prompt and no event but the guest message holds the data', async () => {
    const { perception, api } = gemini()
    const run = setup(perception, 'late_checkout')
    const answerEvent = run.log.add(message(TYPED, { structured: { factKey: 'late_checkout.requested_time', value: TYPED } }))
    await perceiveAndStore(run, answerEvent)
    await perceiveAndStore(run, run.log.add(message('Is that possible?')))

    // The model was asked once (for the second message) and KNOWN carries the typed answer, redacted.
    expect(api.interactions).toHaveLength(1)
    expect(JSON.stringify(api.interactions)).toContain('late_checkout.requested_time = ')
    expectNothingPrivate(api.interactions)
    expectNothingPrivate(Object.values(run.log.world.cases[CASE]?.facts ?? {}))
    expectNothingPrivate(run.log.world.cases[CASE]?.factHistory)
    const holding = run.log.events.filter(event => PRIVATE.some(secret => JSON.stringify(event.payload).includes(secret)))
    expect(holding.map(event => event.id)).toEqual([answerEvent.id])
  })
})

describe('G6: the extraction knows what a message refers to', () => {
  const HEATER_FOLLOW_UP = 'Any news? It is getting colder. The heater only warms the living room.'

  function s01(perception: PerceptionModel): Setup {
    const run = setup(perception, 'heating')
    run.log.add({
      type: 'case.history_imported',
      caseId: CASE,
      source: 'channel_manager',
      messages: [
        { at: asId('2026-11-28T06:48:00.000Z'), from: 'guest', text: 'No heating since the night, the boiler shows F.28.', attachments: [] },
        {
          at: asId('2026-11-28T08:04:00.000Z'),
          from: 'staff',
          sentBy: 'Lena Hartmann',
          text: `Hi Anna, Lena Hartmann here. We are organising a technician. You can use the electric heater from the hallway cupboard in the meantime. Your code is still ${S01.doorCode}.`,
          attachments: [],
        },
        { at: asId('2026-11-28T08:11:00.000Z'), from: 'guest', text: 'One heater for the whole flat is not enough.', attachments: [] },
      ],
    })
    assertFacts(run.log, 'perception', 'inferred', { 'heating.status': 'all_cold', 'heating.restored': false, 'heating.interim_heat_enough': false })
    return run
  }

  it('sends the last lines of the conversation with the message, oldest first and redacted', async () => {
    const { perception, api } = gemini()
    const run = s01(perception)
    agentSays(run.log, 'A technician is on the way to you today.')
    await run.io.perceive(run.log.add(message(HEATER_FOLLOW_UP)), run.log.world)

    const prompt = api.interactions[0]?.input.map(part => (part.type === 'text' ? part.text : '')).join('\n') ?? ''
    const conversation = prompt.slice(prompt.indexOf('<<<BEGIN CONVERSATION>>>'), prompt.indexOf('\n<<<END CONVERSATION>>>'))
    expect(conversation.split('\n').slice(1)).toEqual([
      'Guest: No heating since the night, the boiler shows F.28.',
      expect.stringMatching(/^Colleague: .*You can use the electric heater from the hallway cupboard in the meantime\./),
      'Guest: One heater for the whole flat is not enough.',
      'Assistant: A technician is on the way to you today.',
    ])
    // The message that is being read is not repeated as context.
    expect(conversation).not.toContain('only warms the living room')
    expect(prompt.indexOf('<<<BEGIN CONVERSATION>>>')).toBeLessThan(prompt.indexOf('<<<BEGIN GUEST_MESSAGE>>>'))
    expect(prompt).not.toContain('Lena')
    expect(prompt).not.toContain('Hartmann')
    expect(prompt).not.toContain('Anna')
    expectNothingPrivate(api.interactions)
  })

  it('names the question the guest is answering', async () => {
    const { perception, api } = gemini()
    const run = s01(perception)
    agentSays(run.log, 'Is the heating working properly at the moment?', { kind: 'question', relatesTo: { factKey: 'heating.restored' } })
    await run.io.perceive(run.log.add(message('No, still the same.')), run.log.world)

    const prompt = JSON.stringify(api.interactions[0]?.input)
    expect(prompt).toMatch(/ASKED: the guest was last asked for f\d+ \(heating\.restored\)/)
  })

  it('names the step the guest was asked to do and the fact its outcome belongs to', async () => {
    const { perception, api } = gemini()
    const run = s01(perception)
    const instruction = `Please press the reset button with the flame symbol for 3 seconds. Your door code ${S01.doorCode} stays the same.`
    agentSays(run.log, instruction, { kind: 'instruction', relatesTo: { stepId: 'reset_boiler_once' } })
    run.log.add({ type: 'self_help.attempted', caseId: CASE, stepId: 'reset_boiler_once', attempt: 1, via: 'chat' })
    agentSays(run.log, 'Take your time, I am here.')
    await run.io.perceive(run.log.add(message('Done, nothing changed.')), run.log.world)

    const prompt = api.interactions[0]?.input.map(part => (part.type === 'text' ? part.text : '')).join('\n') ?? ''
    expect(prompt).toMatch(/ASKED: the guest was last asked to do the step in LAST_INSTRUCTION\. Whether it helped belongs to f\d+ \(heating\.restored\)\./)
    expect(prompt).toContain('<<<BEGIN LAST_INSTRUCTION>>>\nPlease press the reset button with the flame symbol for 3 seconds.')
    expectNothingPrivate(api.interactions)
  })

  it('does not name a question the guest has already answered', async () => {
    const { perception, api } = gemini()
    const run = s01(perception)
    agentSays(run.log, 'Is the heating working properly at the moment?', { kind: 'question', relatesTo: { factKey: 'heating.restored' } })
    run.log.add(message('No.'))
    await run.io.perceive(run.log.add(message(HEATER_FOLLOW_UP)), run.log.world)

    expect(JSON.stringify(api.interactions[0]?.input)).not.toContain('ASKED:')
  })

  it('shows the steps of the plan the guest has on the table', async () => {
    const { perception, api } = gemini()
    const run = s01(perception)
    run.log.add({
      type: 'plan.proposed',
      caseId: CASE,
      planId: asId<PlanId>('plan_1'),
      version: 1,
      understanding: ['Heating failed, boiler shows F.28.'],
      steps: [
        { id: 'work_repair_boiler', label: 'We send a heating technician as a priority', kind: 'dispatch' },
        { id: 'work_bring_extra_heater', label: 'We bring you an additional electric heater for the meantime', kind: 'dispatch' },
      ],
      asks: [],
      basedOnFacts: ['heating.status'],
      findingMediaIds: [],
    })
    await run.io.perceive(run.log.add(message(HEATER_FOLLOW_UP)), run.log.world)

    const prompt = api.interactions[0]?.input.map(part => (part.type === 'text' ? part.text : '')).join('\n') ?? ''
    expect(prompt).toContain(['<<<BEGIN PLAN>>>', 'We send a heating technician as a priority', 'We bring you an additional electric heater for the meantime', '<<<END PLAN>>>'].join('\n'))
  })

  it('tells the model that an imported history is a whole conversation, and sends nothing beside it', async () => {
    const { perception, api } = gemini()
    const run = setup(perception, 'heating')
    agentSays(run.log, 'An earlier line of the assistant.')
    const event = run.log.add({
      type: 'case.history_imported',
      caseId: CASE,
      source: 'channel_manager',
      messages: [
        { at: asId('2026-11-28T06:48:00.000Z'), from: 'guest', text: 'No heating since the night.', attachments: [] },
        { at: asId('2026-11-28T08:04:00.000Z'), from: 'staff', sentBy: 'Lena Hartmann', text: 'Use the electric heater from the hallway cupboard.', attachments: [] },
      ],
    })
    await run.io.perceive(event, run.log.world)

    const request = api.interactions[0]
    const prompt = request?.input.map(part => (part.type === 'text' ? part.text : '')).join('\n') ?? ''
    expect(request?.system_instruction).toBe(EXTRACT_HISTORY_INSTRUCTIONS)
    expect(prompt).toContain(['<<<BEGIN HISTORY>>>', 'Guest (2026-11-28 06:48 UTC): No heating since the night.', 'Colleague (2026-11-28 08:04 UTC): Use the electric heater from the hallway cupboard.', '<<<END HISTORY>>>'].join('\n'))
    for (const section of ['CONVERSATION', 'PLAN', 'GUEST_MESSAGE', 'ASKED']) expect(prompt).not.toContain(section)
  })

  it('reads a single message with the instructions for one message', async () => {
    const { perception, api } = gemini()
    const run = s01(perception)
    await run.io.perceive(run.log.add(message(HEATER_FOLLOW_UP)), run.log.world)
    expect(api.interactions[0]?.system_instruction).toBe(EXTRACT_FACTS_INSTRUCTIONS)
  })

  it('reads a plan correction with the plan it corrects, although that plan is no longer on the table', async () => {
    const { perception, api } = gemini()
    const run = s01(perception)
    const planId = asId<PlanId>('plan_1')
    run.log.add({
      type: 'plan.proposed',
      caseId: CASE,
      planId,
      version: 1,
      understanding: ['Heating failed.'],
      steps: [{ id: 'work_valve', label: 'We send someone to open the radiator valve', kind: 'dispatch' }],
      asks: [],
      basedOnFacts: ['heating.status'],
      findingMediaIds: [],
    })
    const event = run.log.add({ type: 'plan.correction_requested', caseId: CASE, planId, version: 1, text: 'Not one radiator, all of them are cold.' })
    expect(run.log.world.cases[CASE]?.plan?.status).toBe('superseded')
    await run.io.perceive(event, run.log.world)

    const prompt = api.interactions[0]?.input.map(part => (part.type === 'text' ? part.text : '')).join('\n') ?? ''
    expect(prompt).toContain('<<<BEGIN PLAN>>>\nWe send someone to open the radiator valve\n<<<END PLAN>>>')
    expect(prompt).toContain('<<<BEGIN GUEST_MESSAGE>>>\nNot one radiator, all of them are cold.')
  })
})

describe('G6: a reading does not replace what the guest confirmed in a plan', () => {
  it('keeps heating.status all_cold when a later message is read as some_cold (S01, 10:20)', async () => {
    const perception = scripted([
      { key: 'heating.status', value: 'some_cold', confidence: 0.9 },
      { key: 'heating.interim_heat_enough', value: false, confidence: 0.9 },
    ])
    const run = setup(perception, 'heating')
    assertFacts(run.log, 'perception', 'inferred', { 'heating.status': 'all_cold' })
    // What onPlanConfirmed asserts for the facts the plan is based on.
    assertFacts(run.log, 'plan_confirmation', 'guest_confirmed', { 'heating.status': 'all_cold' })
    const events = await perceiveAndStore(run, run.log.add(message('Any news? It is getting colder. The heater only warms the living room.')))

    expect(assertions(events).map(fact => [fact.key, fact.value])).toEqual([['heating.interim_heat_enough', false]])
    expect(run.log.world.cases[CASE]?.facts['heating.status']).toMatchObject({ value: 'all_cold', provenance: 'guest_confirmed' })
  })
})
