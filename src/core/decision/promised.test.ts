import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { AgentAction, CoreDeps, DecisionContext, DecisionModel, NewEvent, PolicyRules, StaffId } from '@core/contracts'
import { seedPolicyRules } from '@data/seed'
import { allowedActions } from './menu'
import { execute } from './execute'
import { heldByPerson, openPromises, promisesDue, standingPromiseLine } from './promised'
import { viewOf } from './case-view'
import { step } from './step'
import { CASE_1, STUDIO_11, WorldBuilder, makeDeps, makeRedactor } from './test-support'

/**
 * A system action the assistant promised and that a one-time code guards still runs in a case a person has
 * (promised.ts). The rule is read from the playbook and the policy; S02 (the backup key box of Studio 11) is
 * the case at hand, the flat is not named anywhere in the rule.
 */

const NIGHT = '2026-11-28T23:15:00.000Z'
const CODE_CHECK: AgentAction = { type: 'run_system_action', ruleId: 'send_backup_key_code' }
/** What the lock devices report at 23:46 (see quality.test.ts). */
const DOOR = { 'access.lock_battery_low': true, 'access.device_offline': true, 'access.guest_at_door': true, 'access.layer': 'apartment_door', 'access.status': 'code_not_working' }
const AT_BOX = 'I found the box in the bike room. Which code?'

const menu = (builder: WorldBuilder, deps: CoreDeps): AgentAction[] => allowedActions(builder.world(), CASE_1, deps).map(entry => entry.action)
const view = (builder: WorldBuilder, deps: CoreDeps) => {
  const found = viewOf(builder.world(), CASE_1, deps)
  if (found === undefined) throw new Error('no case')
  return found
}

function atTheDoor(): WorldBuilder {
  return new WorldBuilder(Date.parse(NIGHT) - 1_800_000).openCase({ ref: STUDIO_11, source: 'proactive' }).classify('access').facts(DOOR, 'system')
}

/** 23:46: the assistant sends the guest to the backup key box and says what happens there. */
function sentToTheBox(deps: CoreDeps): WorldBuilder {
  const builder = atTheDoor()
  const events = execute(builder.world(), CASE_1, { type: 'instruct_guest', stepId: 'go_to_backup_key' }, deps)
  expect(events.map(event => event.payload.type)).toEqual(['self_help.attempted', 'agent.message_sent'])
  return builder.addAll(events)
}

const handedOver = (builder: WorldBuilder): WorldBuilder =>
  builder
    .add({ type: 'case.handed_over', caseId: CASE_1, reason: 'playbook_rule', summary: ['Handed over'] })
    .add({ type: 'agent.message_sent', caseId: CASE_1, messageId: asId('message_handover'), kind: 'holding', text: 'A colleague is taking over.' })

const reportsTheBox = (builder: WorldBuilder): WorldBuilder =>
  builder.guestSays(AT_BOX, STUDIO_11.reservationId).facts({ 'access.at_backup_key': true }, 'guest_confirmed')

function neverAsked(): DecisionModel & { calls: DecisionContext[] } {
  const calls: DecisionContext[] = []
  return { ref: { provider: 'test', model: 'never' }, calls, decide: async context => (calls.push(context), { choice: 0, confidence: 0.9, rationale: 'test' }) }
}

describe('a promise is read from the playbook and the policy', () => {
  it('the way to the key box the assistant described promises the box code: open, not reached yet', () => {
    const deps = makeDeps({ now: NIGHT })
    const promises = openPromises(view(sentToTheBox(deps), deps))
    expect(promises.map(promise => ({ rule: promise.rule.id, fact: promise.fact, value: promise.value, reached: promise.reached }))).toEqual([
      { rule: 'send_backup_key_code', fact: 'access.at_backup_key', value: true, reached: false },
    ])
  })

  it('nothing is promised to a guest the assistant never sent there', () => {
    const deps = makeDeps({ now: NIGHT })
    expect(openPromises(view(atTheDoor(), deps))).toEqual([])
    const builder = reportsTheBox(handedOver(atTheDoor()))
    expect(openPromises(view(builder, deps))).toEqual([])
    expect(menu(builder, deps)).toEqual([])
  })

  it('the other way the assistant sends a guest to the box (the arrival guide) promises the same', () => {
    const deps = makeDeps({ now: NIGHT })
    const builder = atTheDoor()
      .add({ type: 'system_action.requested', caseId: CASE_1, action: 'send_unit_info', ruleId: 'send_backup_key_directions', effectId: asId('effect_directions'), policy: { outcome: 'allow', ruleIds: [], reasons: [] } })
      .add({ type: 'system_action.completed', caseId: CASE_1, action: 'send_unit_info', ruleId: 'send_backup_key_directions', ok: true, detail: 'sent' })
    expect(openPromises(view(builder, deps)).map(promise => promise.rule.id)).toEqual(['send_backup_key_code'])
    expect(menu(reportsTheBox(handedOver(builder)), deps)).toEqual([CODE_CHECK])
  })

  it('an action the policy does not guard with a one-time code is never promised', () => {
    const unguarded: PolicyRules = { ...seedPolicyRules, systemActions: { ...seedPolicyRules.systemActions, resend_access_code: { staffApproval: false } } }
    const deps = makeDeps({ now: NIGHT, policyRules: unguarded })
    const builder = reportsTheBox(handedOver(sentToTheBox(deps)))
    expect(openPromises(view(builder, deps))).toEqual([])
    expect(menu(builder, deps)).toEqual([])
  })

  it('nor one a person has to approve', () => {
    const approved: PolicyRules = { ...seedPolicyRules, systemActions: { ...seedPolicyRules.systemActions, resend_access_code: { verification: 'reveal_access_secret', staffApproval: true } } }
    const deps = makeDeps({ now: NIGHT, policyRules: approved })
    expect(menu(reportsTheBox(handedOver(sentToTheBox(deps))), deps)).toEqual([])
  })
})

describe('in a case a person has', () => {
  it('the guest reports what the promise waits for: the promised action is the whole menu, and no model is asked', async () => {
    const deps = makeDeps({ now: NIGHT })
    const builder = reportsTheBox(handedOver(sentToTheBox(deps)))
    expect(heldByPerson(view(builder, deps).case)).toBe(true)
    expect(menu(builder, deps)).toEqual([CODE_CHECK])

    const model = neverAsked()
    const events: NewEvent[] = await step(builder.world(), CASE_1, deps, model, makeRedactor(deps))
    expect(model.calls).toHaveLength(0)
    expect(events.map(event => event.payload.type)).toEqual(['decision.recorded', 'verification.requested', 'agent.message_sent'])
    expect(events[0]?.payload).toMatchObject({ chosen: CODE_CHECK, allowed: [CODE_CHECK], executed: true, model: { provider: 'engine' } })
    // The team reads in the case why the agent acted in their case.
    expect(events[0]?.payload).toMatchObject({ rationale: expect.stringContaining('promised to the guest before a person took the case') })
    builder.addAll(events)
    // The handover stands; the check is running, so nothing is on the menu until the guest reports again.
    expect(builder.world().cases[CASE_1]).toMatchObject({ status: 'handed_over', owner: { kind: 'agent' } })
    expect(menu(builder, deps)).toEqual([])
  })

  it('the same when a colleague took the case over herself', () => {
    const deps = makeDeps({ now: NIGHT })
    const staffId = asId<StaffId>('staff_1')
    const builder = reportsTheBox(sentToTheBox(deps).add({ type: 'case.taken_over', caseId: CASE_1, staffId }, { kind: 'staff', staffId }))
    expect(builder.world().cases[CASE_1]).toMatchObject({ status: 'handed_over', owner: { kind: 'staff' } })
    expect(menu(builder, deps)).toEqual([CODE_CHECK])
  })

  it('any other message opens nothing', () => {
    const deps = makeDeps({ now: NIGHT })
    const waiting = handedOver(sentToTheBox(deps)).guestSays('Is anybody coming?', STUDIO_11.reservationId)
    expect(promisesDue(view(waiting, deps))).toEqual([])
    expect(menu(waiting, deps)).toEqual([])
    // He was at the box before; a later message about something else is not a report.
    const later = reportsTheBox(handedOver(sentToTheBox(deps))).guestSays('It is very cold out here.', STUDIO_11.reservationId)
    expect(menu(later, deps)).toEqual([])
  })

  it('a colleague has answered the report: the person is on it, the agent stays out', () => {
    const deps = makeDeps({ now: NIGHT })
    const builder = reportsTheBox(handedOver(sentToTheBox(deps))).add({ type: 'staff.message_sent', caseId: CASE_1, messageId: asId('message_staff'), staffId: asId('staff_1'), text: 'I am calling you now.' })
    expect(menu(builder, deps)).toEqual([])
  })

  it('a guest who is inside, an action that ran already and a closed case get nothing', () => {
    const deps = makeDeps({ now: NIGHT })
    const inside = reportsTheBox(handedOver(sentToTheBox(deps))).facts({ 'access.inside': true }, 'guest_confirmed')
    expect(openPromises(view(inside, deps))).toEqual([])

    const ran = reportsTheBox(handedOver(sentToTheBox(deps)))
      .add({ type: 'system_action.requested', caseId: CASE_1, action: 'resend_access_code', ruleId: 'send_backup_key_code', effectId: asId('effect_code'), policy: { outcome: 'allow', ruleIds: [], reasons: [] } })
    expect(menu(ran, deps)).toEqual([])

    const closed = reportsTheBox(handedOver(sentToTheBox(deps))).add({ type: 'case.resolved', caseId: CASE_1, confirmedBy: 'staff' })
    expect(menu(closed, deps)).toEqual([])
  })

  it('a case that is the agent’s own is not touched by this rule', () => {
    const deps = makeDeps({ now: NIGHT })
    const own = reportsTheBox(sentToTheBox(deps))
    expect(promisesDue(view(own, deps))).toEqual([])
    // Its own menu decides there (menu.ts, the at-box branch).
    expect(menu(own, deps)).toEqual([CODE_CHECK])
  })
})

describe('the handover message says that the promise stands', () => {
  it('on the way to the box, and at the box with the code check still open', () => {
    const deps = makeDeps({ now: NIGHT })
    const onTheWay = standingPromiseLine(view(sentToTheBox(deps), deps))
    expect(onTheWay).toContain('write to me here when you are standing at the box')
    expect(onTheWay).toContain('short code by text message')
    const atTheBox = standingPromiseLine(view(reportsTheBox(sentToTheBox(deps)), deps))
    expect(atTheBox).toContain('type in the short confirmation code from the text message')
    expect(standingPromiseLine(view(atTheDoor(), deps))).toBeUndefined()
  })
})
