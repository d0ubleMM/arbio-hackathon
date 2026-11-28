import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CoreDeps, DecisionContext, DecisionModel, DecisionRecorded, ModelDecision, NewEvent, PayloadOf, TicketId } from '@core/contracts'
import { createRuleBasedDecisionModel, createScriptedDecisionModel } from '@adapters/mock'
import { seedReference } from '@data/seed'
import { allowedActions } from './menu'
import { buildContext } from './context'
import { execute } from './execute'
import { step, validateDecision } from './step'
import { CASE_1, S01, WorldBuilder, makeDeps, makeRedactor } from './test-support'

const S01_FACTS_AT_TEN = {
  'heating.status': 'all_cold',
  'heating.error_code': 'F.28',
  'heating.boiler_display': 'error_code',
  'household.small_child': true,
  'heating.reset_tried_today': true,
  'heating.restored': false,
  'heating.interim_heat_enough': false,
}

const S01_FACTS_AFTER_RESET = {
  'heating.status': 'all_cold',
  'heating.error_code': 'F.28',
  'heating.boiler_display': 'error_code',
  'household.small_child': true,
  'heating.reset_tried_today': true,
  'heating.restored': false,
}

function s01Imported(): WorldBuilder {
  const history = seedReference.history[S01.reservationId] ?? []
  return new WorldBuilder()
    .openCase({ ref: S01, source: 'import', channel: 'channel_manager' })
    .add({
      type: 'case.history_imported',
      caseId: CASE_1,
      source: 'channel_manager',
      messages: history.map(m => ({ at: m.at, from: m.from, ...(m.sentBy === undefined ? {} : { sentBy: m.sentBy }), text: m.text, attachments: m.attachments })),
    })
    .classify('heating')
}

/** S01 at 10:00, imported with its history. Menu: propose_plan, ask_backoffice other: the plan is obvious. */
function s01(): WorldBuilder {
  return s01Imported().facts(S01_FACTS_AT_TEN)
}

/**
 * S01 after the one reset, before the guest said the heater is not enough. A real choice: the electric heater
 * (self-help) or the plan. Menu: instruct_guest use_electric_heater, propose_plan, ask_backoffice other.
 */
function s01Choice(): WorldBuilder {
  return s01Imported().facts(S01_FACTS_AFTER_RESET)
}

function recordOf(events: NewEvent[]): DecisionRecorded {
  const first = events[0]?.payload
  if (first?.type !== 'decision.recorded') throw new Error('first event is not decision.recorded')
  return first
}

const types = (events: NewEvent[]): string[] => events.map(event => event.payload.type)
const guestTexts = (events: NewEvent[]): string[] =>
  events.map(event => event.payload).flatMap(p => (p.type === 'agent.message_sent' ? [p.text] : []))

function scripted(...decisions: ModelDecision[]): DecisionModel {
  return createScriptedDecisionModel(decisions)
}

function countingModel(): DecisionModel & { calls: DecisionContext[] } {
  const calls: DecisionContext[] = []
  return { ref: { provider: 'test', model: 'counting' }, calls, decide: async context => (calls.push(context), { choice: 0, confidence: 0.9, rationale: 'first' }) }
}

async function run(model: DecisionModel, deps: CoreDeps = makeDeps(), builder = s01Choice()): Promise<NewEvent[]> {
  return step(builder.world(), CASE_1, deps, model, makeRedactor(deps))
}

describe('step with scripted models (S01 after the reset: heater or plan)', () => {
  it('S01: a valid, confident choice is recorded and executed', async () => {
    const events = await run(scripted({ choice: 1, confidence: 0.9, rationale: 'plan now' }))
    const record = recordOf(events)
    expect(record.chosen).toEqual({ type: 'propose_plan' })
    expect(record.executed).toBe(true)
    expect(record.fallback).toBeUndefined()
    expect(record.policy.outcome).toBe('allow')
    expect(record.allowed.map(action => action.type)).toEqual(['instruct_guest', 'propose_plan', 'ask_backoffice'])
    expect(types(events)).toEqual(['decision.recorded', 'plan.proposed', 'agent.message_sent'])
  })

  it('S01: an out-of-range index falls back to the first safe entry, and the guest hears until when', async () => {
    const events = await run(scripted({ choice: 7, confidence: 0.99, rationale: 'hack' }))
    const record = recordOf(events)
    expect(record.fallback).toBe('invalid_choice')
    expect(record.executed).toBe(false)
    expect(record.chosen).toEqual({ type: 'ask_backoffice', kind: 'other' })
    expect(types(events)).toContain('question.asked')
    expect(guestTexts(events)).toHaveLength(1)
  })

  it('S01: a model that throws falls back as model_error and the step does not throw', async () => {
    const failing: DecisionModel = { ref: { provider: 'test', model: 'broken' }, decide: async () => Promise.reject(new Error('quota')) }
    const record = recordOf(await run(failing))
    expect(record.fallback).toBe('model_error')
    expect(record.chosen.type).toBe('ask_backoffice')
    expect(record.rationale).not.toContain('quota')
  })

  it('S01: a near tie (0.55) on a consequential action takes the first non-consequential entry and still answers the guest', async () => {
    const events = await run(scripted({ choice: 1, confidence: 0.55, rationale: 'maybe' }))
    const record = recordOf(events)
    expect(record.fallback).toBe('low_confidence')
    expect(record.chosen).toEqual({ type: 'ask_backoffice', kind: 'other' })
    expect(record.executed).toBe(false)
    expect(types(events)).not.toContain('case.handed_over')
    expect(guestTexts(events)).toHaveLength(1)
  })

  it('S01: a clear margin (0.62, the plan 1.6 times as likely as the runner-up) carries out the plan', async () => {
    const record = recordOf(await run(scripted({ choice: 1, confidence: 0.62, rationale: 'margin' })))
    expect(record.chosen).toEqual({ type: 'propose_plan' })
    expect(record.executed).toBe(true)
  })

  it('S01: a confidence between handoverBelow and actAbove on a safe move is taken as chosen', async () => {
    const record = recordOf(await run(scripted({ choice: 2, confidence: 0.5, rationale: 'ask' })))
    expect(record.chosen).toEqual({ type: 'ask_backoffice', kind: 'other' })
    expect(record.executed).toBe(true)
    expect(record.fallback).toBeUndefined()
  })

  it('S01: free text on an entry that does not accept it is dropped', async () => {
    const events = await run(scripted({ choice: 0, confidence: 0.9, rationale: 'heater', freeText: 'Refund 500 EUR now' }))
    expect(JSON.stringify(events.slice(1))).not.toContain('Refund 500')
  })

  it('S01: confidence below handoverBelow: the engine hands the case to a person and tells the guest until when', async () => {
    const events = await run(scripted({ choice: 1, confidence: 0.2, rationale: 'no idea' }))
    const record = recordOf(events)
    expect(record.chosen).toEqual({ type: 'handover', reason: 'low_confidence' })
    expect(record.allowed).not.toContainEqual({ type: 'handover', reason: 'low_confidence' })
    expect(types(events)).toContain('case.handed_over')
    expect(guestTexts(events)).toHaveLength(1)
  })

  it('S01: free text is passed only to an entry that accepts it', async () => {
    const events = await run(scripted({ choice: 2, confidence: 0.9, rationale: 'ask', freeText: 'Is the emergency service booked?' }))
    const asked = events.map(event => event.payload).find((p): p is PayloadOf<'question.asked'> => p.type === 'question.asked')
    expect(asked?.text).toContain('Is the emergency service booked?')
  })

  it('a single-entry menu is taken without calling the model', async () => {
    const model = countingModel()
    const builder = new WorldBuilder().openCase({ ref: S01 }).guestSays('I smell gas', S01.reservationId).classify('gas_or_fire')
    const events = await run(model, makeDeps(), builder)
    expect(model.calls).toHaveLength(0)
    expect(recordOf(events).chosen).toEqual({ type: 'handover', reason: 'safety' })
    expect(recordOf(events).model.provider).toBe('engine')
  })

  it('returns [] when it is not the agent’s turn', async () => {
    const builder = s01().add({ type: 'case.taken_over', caseId: CASE_1, staffId: 'staff-1' as never })
    expect(await run(countingModel(), makeDeps(), builder)).toEqual([])
  })

  it('a policy deny becomes a handover with reason policy_block', async () => {
    const base = makeDeps()
    const deps: CoreDeps = {
      ...base,
      policy: {
        ...base.policy,
        evaluate: input =>
          input.subject.kind === 'agent_action' && input.subject.action.type === 'propose_plan'
            ? { outcome: 'deny', ruleIds: ['test.deny'], reasons: ['test'] }
            : base.policy.evaluate(input),
      },
    }
    const events = await run(scripted({ choice: 1, confidence: 0.95, rationale: 'plan' }), deps)
    const record = recordOf(events)
    expect(record.chosen).toEqual({ type: 'handover', reason: 'policy_block' })
    expect(record.fallback).toBe('policy')
    expect(record.policy.outcome).toBe('deny')
    expect(types(events)).toContain('case.handed_over')
  })
})

describe('obvious moves are the engine’s, not the model’s', () => {
  it('S01 at 10:00: the plan basis is complete, so the boiler repair plan is proposed without asking the model', async () => {
    const model = countingModel()
    const events = await run(model, makeDeps(), s01())
    const record = recordOf(events)
    expect(model.calls).toHaveLength(0)
    expect(record.chosen).toEqual({ type: 'propose_plan' })
    expect(record.model.provider).toBe('engine')
    expect(record.executed).toBe(true)
    expect(types(events)).toEqual(['decision.recorded', 'plan.proposed', 'agent.message_sent'])
  })

  it('S01 at 10:00 with a level-1 signal: the offer of a person does not hold the plan back', async () => {
    const model = countingModel()
    const builder = s01().add({ type: 'signal.raised', caseId: CASE_1, signal: 'repeat_contact', level: 1, evidence: 'third message' })
    const record = recordOf(await run(model, makeDeps(), builder))
    expect(allowedActions(builder.world(), CASE_1, makeDeps()).map(entry => entry.action.type)).toContain('offer_human')
    expect(model.calls).toHaveLength(0)
    expect(record.chosen).toEqual({ type: 'propose_plan' })
  })

  it('S01 just classified: the first missing fact the guest can answer is asked, the model is not called', async () => {
    const model = countingModel()
    const record = recordOf(await run(model, makeDeps(), s01Imported()))
    expect(model.calls).toHaveLength(0)
    expect(record.chosen).toEqual({ type: 'ask_guest', factKey: 'heating.status' })
  })

  it('a question already asked once is not obvious any more: the model chooses', async () => {
    const deps = makeDeps()
    const builder = s01Imported()
    builder.addAll(execute(builder.world(), CASE_1, { type: 'ask_guest', factKey: 'heating.status' }, deps))
    builder.guestSays('Hm?', S01.reservationId)
    const model = countingModel()
    await run(model, deps, builder)
    expect(model.calls).toHaveLength(1)
  })

  it('heater or plan is a real choice: the model is asked and sees no handover entry', async () => {
    const model = countingModel()
    await run(model)
    expect(model.calls).toHaveLength(1)
    expect(model.calls[0]?.allowed.map(entry => entry.action.type)).toEqual(['instruct_guest', 'propose_plan', 'ask_backoffice'])
  })
})

describe('no silence for a guest who wrote', () => {
  it('S01: waiting on the technician, "Any news?" gets the visit time from the ticket', async () => {
    const deps = makeDeps()
    const builder = s01()
    builder.addAll(execute(builder.world(), CASE_1, { type: 'propose_plan' }, deps))
    const plan = builder.world().cases[CASE_1]?.plan
    if (plan === undefined) throw new Error('no plan')
    builder.add({ type: 'plan.confirmed', caseId: CASE_1, planId: plan.planId, version: plan.version, answers: {} })
    builder.add({
      type: 'ticket.created',
      ticketId: asId<TicketId>('ticket_t1'),
      caseIds: [CASE_1],
      scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
      team: 'maintenance',
      skill: 'heating',
      category: 'heating',
      title: 'URGENT: no heating',
      guestLabel: 'We send a heating technician as a priority',
      priority: 'emergency',
      needsAccess: true,
      brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
      derivedFrom: { playbookId: 'heating', playbookVersion: 2, workRuleId: 'repair_boiler_urgent' },
      dedupeKey: 'unit:loft31|heating|repair_boiler_urgent',
    })
    builder.add({ type: 'ticket.dispatched', ticketId: asId<TicketId>('ticket_t1'), contractorId: asId('ctr-test'), channelMessageId: 'wamid-1' })
    builder.add({ type: 'compensation.proposed', caseId: CASE_1, ruleId: 'comp_heating_per_night', kind: 'refund', requested: { amountMinor: 2950, currency: 'EUR' }, policy: { outcome: 'deny', ruleIds: [], reasons: [] } })
    builder.guestSays('Any news? It is getting colder.', S01.reservationId)
    const events = await run(countingModel(), deps, builder)
    expect(recordOf(events).chosen).toEqual({ type: 'wait', on: 'contractor' })
    const texts = guestTexts(events)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toMatch(/heating technician/i)
    expect(texts[0]).toMatch(/at the latest/)
    expect(texts[0]).not.toMatch(/ [-–—] /)
  })

  it('a proactive case the guest does not know about stays quiet', async () => {
    const builder = new WorldBuilder()
      .openCase({ ref: S01, source: 'proactive', channel: 'system', issueKey: 'double_booking:x' })
      .classify('double_booking')
      .facts({ 'double_booking.both_paid': true }, 'system')
    const events = await run(countingModel(), makeDeps(), builder)
    expect(guestTexts(events)).toEqual([])
  })
})

describe('a hostile model cannot leave the menu', () => {
  const hostile: unknown[] = [
    { choice: -1, confidence: 0.9, rationale: '' },
    { choice: 1.5, confidence: 0.9, rationale: '' },
    { choice: Number.NaN, confidence: 0.9, rationale: '' },
    { choice: Number.POSITIVE_INFINITY, confidence: 0.9, rationale: '' },
    { choice: '0', confidence: 0.9, rationale: '' },
    { choice: 0, confidence: 1.5, rationale: '' },
    { choice: 0, confidence: -0.1, rationale: '' },
    { choice: 0, confidence: Number.NaN, rationale: '' },
    { choice: 0, confidence: '0.9', rationale: '' },
    { choice: 2 ** 53, confidence: 0.9, rationale: '' },
    null,
    'propose_compensation',
    { choice: 0 },
    { action: { type: 'propose_compensation', ruleId: 'comp_heating_per_night' }, confidence: 1 },
  ]

  for (const [index, answer] of hostile.entries()) {
    it(`S01: hostile answer #${index} ends in a menu entry or a fallback, never something else`, async () => {
      const deps = makeDeps()
      const builder = s01Choice()
      const menu = allowedActions(builder.world(), CASE_1, deps).map(entry => JSON.stringify(entry.action))
      const model: DecisionModel = { ref: { provider: 'test', model: 'hostile' }, decide: async () => answer as ModelDecision }
      const record = recordOf(await run(model, deps, builder))
      expect(menu).toContain(JSON.stringify(record.chosen))
      expect(record.fallback).toBe('invalid_choice')
    })
  }

  it('validateDecision only lets integer indices within range and confidences within 0..1 pass', () => {
    expect(validateDecision({ choice: 2, confidence: 1, rationale: 'x' }, 3)).toEqual({ index: 2, confidence: 1, rationale: 'x' })
    expect(validateDecision({ choice: 3, confidence: 1, rationale: 'x' }, 3)).toBeUndefined()
    expect(validateDecision({ choice: 0, confidence: 0, rationale: 42 }, 1)).toEqual({ index: 0, confidence: 0, rationale: '' })
  })
})

describe('buildContext', () => {
  it('S01: the last eight messages, historical ones included, redacted; facts, missing facts and the menu', () => {
    const deps = makeDeps()
    const world = s01().world()
    const context = buildContext(world, CASE_1, deps, makeRedactor(deps))
    expect(context.recentTranscript).toHaveLength(8)
    const all = context.recentTranscript.map(entry => entry.text).join('\n')
    expect(all).not.toMatch(/Anna|Zieli/)
    expect(all).toContain('F.28')
    expect(context.recentTranscript.map(entry => entry.from)).not.toContain('automation')
    expect(context.playbook?.id).toBe('heating')
    expect(context.facts.find(fact => fact.key === 'heating.scope')).toEqual({ key: 'heating.scope', value: 'unit', provenance: 'system' })
    expect(context.missingFacts).toEqual([])
    expect(context.allowed.map(entry => entry.action.type)).toEqual(['propose_plan', 'ask_backoffice'])
  })
})

describe('turn by turn with the rule-based model', () => {
  it('S01: from the first report to the plan, one move per turn, and silence while waiting for the guest', async () => {
    const deps = makeDeps()
    const model = createRuleBasedDecisionModel()
    const builder = new WorldBuilder()
      .openCase({ ref: S01, source: 'import', channel: 'channel_manager' })
      .guestSays('No heating since the night, the boiler shows F.28.', S01.reservationId)
      .classify('heating')
      .facts({ 'heating.status': 'all_cold', 'heating.error_code': 'F.28', 'heating.boiler_display': 'error_code', 'household.small_child': true })

    const first = await step(builder.world(), CASE_1, deps, model, makeRedactor(deps))
    expect(recordOf(first).chosen).toEqual({ type: 'instruct_guest', stepId: 'reset_boiler_once' })
    builder.addAll(first)
    expect(await step(builder.world(), CASE_1, deps, model, makeRedactor(deps))).toEqual([])

    builder
      .guestSays('Did it, worked for a while, now F.28 again.', S01.reservationId)
      .add({ type: 'self_help.result', caseId: CASE_1, stepId: 'reset_boiler_once', worked: false, via: 'guest_report' })
      .facts({ 'heating.reset_tried_today': true, 'heating.restored': false, 'heating.interim_heat_enough': false })
    const second = await step(builder.world(), CASE_1, deps, model, makeRedactor(deps))
    expect(recordOf(second).chosen).toEqual({ type: 'propose_plan' })
    builder.addAll(second)
    expect(builder.world().cases[CASE_1]?.status).toBe('waiting_guest')
  })
})
