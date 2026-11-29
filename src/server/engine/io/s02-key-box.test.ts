import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, CaseId, EventEnvelope, FactAssertion, IsoTime, ReservationId, StaffId, SystemActionRequested, UnitId } from '@core/contracts'
import { decisionApi } from '@core/decision'
import { knowledgeApi } from '@core/knowledge'
import { reconcilerApi } from '@core/reconciler'
import { visibilityApi } from '@core/visibility'
import { seedReference } from '@data/seed'
import { createEngine } from '../index'
import { createHarness } from './test-support'

/**
 * S02 at 00:15, end to end through the real engine, decision module, reconciler, policy and effects (mock
 * channels, no model decides anything here): Daniel stands at the backup key box of Lindenhof Studio 11 and
 * asks for its code. Owner's decision of 29 Nov: he gets it after a one-time code sent by text message to
 * the phone number of the booking, shown in the chat as a secret.
 */

const STUDIO_11 = {
  reservationId: asId<ReservationId>('rsv-198d6c3f0eda'),
  unitId: asId<UnitId>('unt-04d1cfc2733a'),
  buildingId: asId<BuildingId>('bld-c4dd6b9eba2c'),
}
const NIGHT_PHONE = '+493023125192'

const boxCode = (): string => {
  const secret = seedReference.secrets.find(entry => entry.unitId === STUDIO_11.unitId && entry.name === 'lockbox_code')
  if (secret === undefined) throw new Error('the seed has no key box code for Studio 11')
  return secret.value
}

/** The stay after Daniel's in the same flat: check-in on 1 Dec at 14:00Z, Daniel leaves on 1 Dec at 10:00Z. */
const NEXT_STAY = asId<ReservationId>('rsv-56d7e9131edb')

interface Scene {
  reservationId?: ReservationId
  now?: string
  /** What is known about the door when the case opens. */
  door?: Record<string, string | boolean>
}

/** What the proactive layer reads from the lock devices at 23:46 (see quality.test.ts). */
const DOOR_AT_2346 = { 'access.lock_battery_low': true, 'access.device_offline': true, 'access.guest_at_door': true, 'access.layer': 'apartment_door', 'access.status': 'code_not_working' }

// 23:46 in Berlin: the office closed at 23:00.
async function s02({ reservationId = STUDIO_11.reservationId, now = '2026-11-28T22:46:00.000Z', door = DOOR_AT_2346 }: Scene = {}) {
  const h = createHarness({ now })
  Object.assign(h.deps.core, { decision: decisionApi, reconciler: reconcilerApi, visibility: visibilityApi, knowledge: knowledgeApi })
  // The product's guest channel is the web page: a secret is released there, never sent as a chat text.
  h.deps.channels.contractor = { ...h.messaging, channel: 'web' }
  const engine = createEngine(h.deps)
  await engine.start()
  const caseId = asId<CaseId>('case_s02')
  const system = { kind: 'system', component: 'test' } as const
  const facts = (values: Record<string, string | boolean>): FactAssertion[] =>
    Object.entries(values).map(([key, value]) => ({ key, value, provenance: 'system', at: h.clock.now().toISOString() as IsoTime }))
  // The case the proactive layer opens for the lock, classified and with the door facts, in one batch.
  await engine.submit([
    { actor: system, payload: { type: 'case.opened', caseId, ...STUDIO_11, reservationId, channel: 'web', language: 'de', source: 'proactive' } },
    { actor: system, payload: { type: 'case.classified', caseId, playbookId: 'access', category: 'access', confidence: 0.9, model: { provider: 'test', model: 'test' } } },
    {
      actor: system,
      payload: {
        type: 'facts.asserted',
        caseId,
        source: 'lookup',
        assertions: facts(door),
      },
    },
  ])
  /**
   * A guest message. `read` is what a model reads from it (the harness has no model): asserted as perception
   * does it, in the same run as the message, before the agent's turn.
   */
  const say = (text: string, read: Record<string, string | boolean> = {}): Promise<EventEnvelope[]> =>
    engine.submit([
      { actor: { kind: 'guest', reservationId }, payload: { type: 'guest.message_received', caseId, messageId: h.deps.ids.next('message'), text, via: 'chat', mediaIds: [] } },
      ...(Object.keys(read).length === 0 ? [] : [{ actor: system, payload: { type: 'facts.asserted' as const, caseId, source: 'perception' as const, assertions: facts(read).map(fact => ({ ...fact, provenance: 'inferred' as const, confidence: 0.9 })) } }]),
    ])
  const agentTexts = (): string[] => engine.world().cases[caseId]?.transcript.filter(turn => turn.from === 'agent').map(turn => turn.text) ?? []
  const types = (): string[] => engine.eventsOfCase(caseId).map(event => event.payload.type)
  return { h, engine, caseId, say, agentTexts, types }
}

/**
 * The question that sends the on-call team to a guest at the key box (execute-office.ts keyBoxUnavailable).
 * The knowledge module rewrites the topic into sorted words, so the question is found by its text.
 */
function onCallQuestions(engine: Awaited<ReturnType<typeof s02>>['engine'], caseId: CaseId) {
  return Object.values(engine.world().questions).filter(question => question.caseIds.includes(caseId) && question.text.startsWith('Gast an der Schlüsselbox'))
}

function menuOf(engine: Awaited<ReturnType<typeof s02>>['engine'], h: Awaited<ReturnType<typeof s02>>['h'], caseId: CaseId) {
  const { directory, playbooks, policyRules, clock, ids, core } = h.deps
  const deps = { directory, playbooks, policyRules, clock, ids, state: core.state, playbook: core.playbook, policy: core.policy, knowledge: core.knowledge }
  return decisionApi.allowedActions(engine.world(), caseId, deps).map(entry => entry.action)
}

describe('S02 at 00:15: the guest stands at the backup key box and asks for its code', () => {
  it('23:46: the way to the key box and the night phone number go out in one message', async () => {
    const { engine, agentTexts } = await s02()
    try {
      const [first] = agentTexts()
      expect(first).toContain('Ersatzschlüssel')
      expect(first).toContain('bike room')
      expect(first).toContain(NIGHT_PHONE)
      expect(first).not.toContain(boxCode())
      expect(agentTexts().join(' ')).not.toMatch(/07:00|Kolleginnen und Kollegen\. Sie sind/)
    } finally {
      await engine.stop()
    }
  })

  it('00:15: one-time code to the phone of the booking, then the box code is released in the chat as a secret', async () => {
    const { h, engine, caseId, say, agentTexts, types } = await s02()
    try {
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')

      // The agent starts the code check, tells the guest so, and promises no message that does not exist.
      const pending = engine.world().cases[caseId]?.verifications.find(item => item.purpose === 'reveal_access_secret')
      expect(pending?.status).toBe('requested')
      expect(agentTexts().at(-1)).toContain('per SMS')
      expect(agentTexts().join(' ')).not.toContain('keinen bestätigten Gästecode')
      expect(agentTexts().join(' ')).not.toMatch(/sichere[rn]? Nachricht|secure message/)
      expect(types()).not.toContain('system_action.requested')
      expect(onCallQuestions(engine, caseId)).toEqual([])
      // "Open the key box" is not offered before the code was delivered.
      expect(menuOf(engine, h, caseId)).not.toContainEqual({ type: 'instruct_guest', stepId: 'open_key_box' })

      // 00:20: the guest writes before typing the code: a reminder of the code, still no "open the box".
      h.clock.set(new Date('2026-11-28T23:16:00.000Z'))
      await say('And now?')
      expect(agentTexts().at(-1)).toContain('Bestätigungscode')
      expect(engine.world().cases[caseId]?.selfHelp.some(attempt => attempt.stepId === 'open_key_box')).toBe(false)

      // The guest types the code from the text message into the chat.
      const code = h.verification.codeFor('mock-verify-000001')
      if (code === undefined) throw new Error('the mock sent no one-time code')
      expect(await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code })).toEqual({ ok: true })

      // The policy lets the key box code go out, as a secret reference to this booking on the guest page.
      const events = engine.eventsOfCase(caseId)
      const requested = events.flatMap(event => (event.payload.type === 'system_action.requested' ? [event.payload] : []))
      expect(requested).toMatchObject([{ ruleId: 'send_backup_key_code', action: 'resend_access_code', policy: { outcome: 'allow' } }])
      const world = engine.world()
      const releases = Object.values(world.effects).filter(effect => effect.request.relatesTo.caseId === caseId && effect.request.content.kind === 'secret')
      expect(releases).toHaveLength(1)
      expect(releases[0]).toMatchObject({
        status: 'delivered',
        request: { channel: 'web', to: { kind: 'guest', reservationId: STUDIO_11.reservationId }, content: { kind: 'secret', template: 'access_code', secret: { name: 'lockbox_code', unitId: STUDIO_11.unitId } } },
      })
      // The guest page lists the release; its value is fetched by a separate, authenticated request.
      const view = visibilityApi.guestCase(world, caseId, { directory: h.deps.directory, playbooks: h.deps.playbooks, policyRules: h.deps.policyRules, clock: h.clock })
      expect(view.releases).toEqual([{ id: releases[0]?.id, name: 'lockbox_code' }])
      expect(h.deps.security.secrets.resolve({ unitId: STUDIO_11.unitId, name: 'lockbox_code', reservationId: STUDIO_11.reservationId })).toBe(boxCode())

      // Now, and only now, the guest is told to open the box with the code shown in the chat.
      expect(world.cases[caseId]?.facts['access.backup_code_sent']).toMatchObject({ value: true, provenance: 'system' })
      const texts = agentTexts()
      expect(texts.some(text => text.includes('Der Code der Schlüsselbox steht jetzt hier im Chat'))).toBe(true)
      expect(texts.at(-1)).toContain('an der Schlüsselbox ein')
      expect(world.cases[caseId]?.selfHelp.at(-1)?.stepId).toBe('open_key_box')

      // The code itself is in no event, no log line and no message to anyone.
      const secret = boxCode()
      expect(JSON.stringify(engine.eventsOfCase(caseId))).not.toContain(secret)
      expect(JSON.stringify(world.cases[caseId])).not.toContain(secret)
      expect(h.logger.lines.join('\n')).not.toContain(secret)
      expect(JSON.stringify(h.messaging.sent())).not.toContain(secret)
    } finally {
      await engine.stop()
    }
  })

  it('a wrong one-time code releases nothing', async () => {
    const { h, engine, caseId, say, types } = await s02()
    try {
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      const code = h.verification.codeFor('mock-verify-000001')
      const wrong = code === '000000' ? '111111' : '000000'
      for (let attempt = 0; attempt < 3; attempt += 1) await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code: wrong })
      expect(types()).not.toContain('system_action.requested')
      expect(Object.values(engine.world().effects).filter(effect => effect.request.content.kind === 'secret')).toEqual([])
      expect(engine.world().cases[caseId]?.facts['access.backup_code_sent']).toBeUndefined()
      expect(menuOf(engine, h, caseId)).not.toContainEqual({ type: 'instruct_guest', stepId: 'open_key_box' })
    } finally {
      await engine.stop()
    }
  })
})

describe('S02: the guest types the one-time code straight away', () => {
  it('nothing is decided between the code check and the box code, then "open the key box" follows', async () => {
    const { h, engine, caseId, say, agentTexts } = await s02()
    try {
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      const before = engine.eventsOfCase(caseId).length
      const code = h.verification.codeFor('mock-verify-000001')
      if (code === undefined) throw new Error('the mock sent no one-time code')
      // No message between the text message and the code: the normal path.
      expect(await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code })).toEqual({ ok: true })

      const after = engine.eventsOfCase(caseId).slice(before).map(event => event.payload)
      const order = after.map(payload => payload.type)
      expect(order).not.toContain('plan.proposed')
      expect(engine.world().cases[caseId]?.plan).toBeUndefined()
      // While the box code is on its way no decision step runs: the first one comes after the action completed.
      const requestedAt = order.indexOf('system_action.requested')
      const completedAt = order.indexOf('system_action.completed')
      expect(requestedAt).toBeGreaterThanOrEqual(0)
      expect(completedAt).toBeGreaterThan(requestedAt)
      expect(order.slice(requestedAt, completedAt)).not.toContain('decision.recorded')
      expect(order.slice(requestedAt, completedAt)).not.toContain('agent.message_sent')

      // The guest reads two messages after the code, in this order: the code is in the chat, then open the box.
      const said = after.flatMap(payload => (payload.type === 'agent.message_sent' ? [payload.text] : []))
      expect(said).toHaveLength(2)
      expect(said[0]).toContain('Der Code der Schlüsselbox steht jetzt hier im Chat')
      expect(said[1]).toContain('an der Schlüsselbox ein')
      expect(agentTexts().join(' ')).not.toContain('Hier ist, was ich verstanden habe')
      expect(engine.world().cases[caseId]?.selfHelp.at(-1)?.stepId).toBe('open_key_box')
      const releases = Object.values(engine.world().effects).filter(effect => effect.request.relatesTo.caseId === caseId && effect.request.content.kind === 'secret')
      expect(releases).toMatchObject([{ status: 'delivered', request: { content: { secret: { name: 'lockbox_code' } } } }])
    } finally {
      await engine.stop()
    }
  })
})

describe('while the one-time code is pending', () => {
  it('a guest who gets no text message is told the way forward, and asking for a person hands the case over', async () => {
    const { h, engine, caseId, say, agentTexts, types } = await s02()
    try {
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      h.clock.set(new Date('2026-11-28T23:17:00.000Z'))
      await say('Ich bekomme keine SMS, die Nummer in der Buchung gehört meiner Frau')
      const reminder = agentTexts().at(-1) ?? ''
      expect(reminder).toContain('Bestätigungscode')
      // The label of the button on the guest page (web/src/app/strings.ts guest.codeResend), and the person.
      expect(reminder).toContain('Kommt keine SMS an')
      expect(reminder).toContain('„Neuen Code schicken“')
      expect(reminder).toMatch(/Kollegin oder einem Kollegen/)
      expect(reminder).not.toMatch(/\bSie\b|\bIhnen\b|[–—]/)
      expect(reminder).not.toContain(boxCode())
      expect(types()).not.toContain('system_action.requested')

      h.clock.set(new Date('2026-11-28T23:18:00.000Z'))
      await say('Dann möchte ich bitte mit einem Kollegen sprechen.')
      expect(engine.world().cases[caseId]?.status).toBe('handed_over')
      expect(Object.values(engine.world().effects).filter(effect => effect.request.content.kind === 'secret')).toEqual([])
    } finally {
      await engine.stop()
    }
  })
})

describe('the box code is for the guest whose stay is running', () => {
  it('two days before check-in, while another guest lives in the flat: no box code, the on-call team is asked', async () => {
    // 29 Nov, 23:00 in Berlin. Daniel is in Studio 11 until 1 Dec; the next guest arrives on 1 Dec.
    const { h, engine, caseId, say, agentTexts } = await s02({ reservationId: NEXT_STAY, now: '2026-11-29T22:00:00.000Z' })
    try {
      const next = h.deps.directory.getReservation(NEXT_STAY)
      const current = h.deps.directory.getReservation(STUDIO_11.reservationId)
      expect(next?.unitId).toBe(STUDIO_11.unitId)
      expect(Date.parse(next?.checkIn ?? '')).toBeGreaterThan(h.clock.now().getTime())
      expect(Date.parse(current?.checkIn ?? '')).toBeLessThanOrEqual(h.clock.now().getTime())
      expect(Date.parse(current?.checkOut ?? '')).toBeGreaterThan(h.clock.now().getTime())

      await say('Ich stehe an der Schlüsselbox.')
      const code = h.verification.codeFor('mock-verify-000001')
      if (code === undefined) throw new Error('the mock sent no one-time code')
      // The one-time code is right: it proves who writes, not that their stay has begun.
      expect(await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code })).toEqual({ ok: true })

      const events = engine.eventsOfCase(caseId).map(event => event.payload)
      const completed = events.flatMap(payload => (payload.type === 'system_action.completed' ? [payload] : []))
      expect(completed).toEqual([{ type: 'system_action.completed', caseId, action: 'resend_access_code', ruleId: 'send_backup_key_code', ok: false, detail: 'outside_stay' }])
      const world = engine.world()
      expect(Object.values(world.effects).filter(effect => effect.request.content.kind === 'secret')).toEqual([])
      expect(world.cases[caseId]?.facts['access.backup_code_sent']).toBeUndefined()
      const view = visibilityApi.guestCase(world, caseId, { directory: h.deps.directory, playbooks: h.deps.playbooks, policyRules: h.deps.policyRules, clock: h.clock })
      expect(view.releases ?? []).toEqual([])
      expect(menuOf(engine, h, caseId)).not.toContainEqual({ type: 'instruct_guest', stepId: 'open_key_box' })
      expect(world.cases[caseId]?.selfHelp.some(attempt => attempt.stepId === 'open_key_box')).toBe(false)

      // The on-call path: one question to the team that says why, and an honest message to the guest.
      const asked = onCallQuestions(engine, caseId)
      expect(asked).toHaveLength(1)
      expect(asked[0]).toMatchObject({ team: 'local_ops', urgency: 'now', status: 'open' })
      expect(asked[0]?.text).toContain('bevor jemand einen Schlüssel herausgibt')
      expect(asked[0]?.why).toContain('noch nicht begonnen')
      const texts = agentTexts()
      expect(texts.join(' ')).not.toContain('steht jetzt hier im Chat')
      expect(texts.at(-1)).toContain('nur während deines Aufenthalts')
      expect(texts.at(-1)).toContain('Bereitschaftsdienst')
      expect(texts.at(-1)).not.toMatch(/\bSie\b|\bIhnen\b|[–—]/)

      const secret = boxCode()
      expect(JSON.stringify(engine.eventsOfCase(caseId))).not.toContain(secret)
      expect(JSON.stringify(h.messaging.sent())).not.toContain(secret)
      expect(h.logger.lines.join('\n')).not.toContain(secret)
    } finally {
      await engine.stop()
    }
  })

  it.each([
    ['at the minute of check-out', '2026-12-01T10:00:00.000Z'],
    ['after check-out', '2026-12-01T11:30:00.000Z'],
  ])('Daniel %s: the system action is refused', async (_label, now) => {
    const { h, engine, caseId } = await s02({ now: '2026-11-30T22:46:00.000Z' })
    try {
      expect(h.deps.directory.getReservation(STUDIO_11.reservationId)?.checkOut).toBe('2026-12-01T10:00:00.000Z')
      h.clock.set(new Date(now))
      const requested: SystemActionRequested = { type: 'system_action.requested', caseId, action: 'resend_access_code', ruleId: 'send_backup_key_code', effectId: h.deps.ids.next('effect'), policy: { outcome: 'allow', ruleIds: [], reasons: [] } }
      await engine.submit([{ actor: { kind: 'system', component: 'test' }, payload: requested }])
      const completed = engine.eventsOfCase(caseId).flatMap(event => (event.payload.type === 'system_action.completed' ? [event.payload] : []))
      expect(completed).toMatchObject([{ ruleId: 'send_backup_key_code', ok: false, detail: 'outside_stay' }])
      expect(Object.values(engine.world().effects).filter(effect => effect.request.content.kind === 'secret')).toEqual([])
    } finally {
      await engine.stop()
    }
  })
})

/**
 * The replay of 29 Nov with the real model: at 23:58 the case goes to the night team, at 00:15 the guest
 * stands at the box and got no reply, because a handed-over case is not the agent's turn. The way to the box
 * and the code check were promised at 23:46: that promise is kept, the case stays with the team.
 */
describe('S02 with the handover at 23:58 in between', () => {
  type S02 = Awaited<ReturnType<typeof s02>>
  const secretReleases = (engine: S02['engine'], caseId: CaseId) =>
    Object.values(engine.world().effects).filter(effect => effect.request.relatesTo.caseId === caseId && effect.request.content.kind === 'secret')

  /** 23:58: "Hello?? My phone has 8% battery." The playbook hands a guest who is still outside with an almost empty phone to a person. */
  const STILL_OUTSIDE = { 'access.inside': false, 'access.device_signal': 'blinks_red' }
  const ALMOST_EMPTY = { 'access.inside': false, 'guest.phone_battery_low': true }

  /**
   * 23:47 and 23:58 as in the replay. At 23:58 the playbook hands a guest who is still outside with an almost
   * empty phone to a person.
   */
  async function handedOverAt2358({ h, engine, caseId, say }: S02): Promise<void> {
    h.clock.set(new Date('2026-11-28T22:47:00.000Z'))
    await say('The door of the apartment does not open. The keypad blinks red. I am standing in the staircase with my suitcase.', STILL_OUTSIDE)
    h.clock.set(new Date('2026-11-28T22:58:00.000Z'))
    await say('Hello?? My phone has 8% battery.', ALMOST_EMPTY)
    expect(engine.world().cases[caseId]?.status).toBe('handed_over')
  }

  it('23:58: the handover, the way that stays open and the night phone number go out in one message', async () => {
    const scene = await s02()
    const { engine, caseId } = scene
    try {
      await handedOverAt2358(scene)
      const at2358 = engine.world().cases[caseId]?.transcript.filter(turn => turn.from === 'agent' && turn.at === '2026-11-28T22:58:00.000Z') ?? []
      const said = at2358.map(turn => turn.text)
      expect(said).toHaveLength(1)
      expect(said[0]).toContain('übernimmt dein dringendes Anliegen jetzt')
      expect(said[0]).toContain('bis morgen, 00:30 Uhr')
      // The promise of 23:46 stands: the guest still writes when he is at the box, and the code check follows.
      expect(said[0]).toContain('Schlüsselbox')
      expect(said[0]).toContain('per SMS')
      expect(said[0]).toContain(NIGHT_PHONE)
      expect(said[0]).not.toMatch(/\bSie\b|\bIhnen\b|[–—]/)
      expect(said[0]).not.toContain(boxCode())
      expect(engine.world().cases[caseId]?.handover?.reason).toBe('playbook_rule')
    } finally {
      await engine.stop()
    }
  })

  it('00:15 after the handover: the code check starts, the correct code releases the box code, the case stays with the team', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts, types } = scene
    try {
      await handedOverAt2358(scene)
      const handover = engine.world().cases[caseId]?.handover

      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')

      // The one-time code check starts although a person has the case, and the guest is told so.
      const pending = engine.world().cases[caseId]?.verifications.find(item => item.purpose === 'reveal_access_secret')
      expect(pending?.status).toBe('requested')
      expect(agentTexts().at(-1)).toContain('per SMS')
      expect(agentTexts().at(-1)).toContain('Bestätigungscode')
      expect(types()).not.toContain('system_action.requested')
      expect(engine.world().cases[caseId]).toMatchObject({ status: 'handed_over', owner: { kind: 'agent' }, handover })

      const code = h.verification.codeFor('mock-verify-000001')
      if (code === undefined) throw new Error('the mock sent no one-time code')
      expect(await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code })).toEqual({ ok: true })

      // The box code is released on the guest page, exactly as without the handover.
      const events = engine.eventsOfCase(caseId)
      const requested = events.flatMap(event => (event.payload.type === 'system_action.requested' ? [event.payload] : []))
      expect(requested).toMatchObject([{ ruleId: 'send_backup_key_code', action: 'resend_access_code', policy: { outcome: 'allow' } }])
      const world = engine.world()
      const releases = secretReleases(engine, caseId)
      expect(releases).toHaveLength(1)
      expect(releases[0]).toMatchObject({
        status: 'delivered',
        request: { channel: 'web', to: { kind: 'guest', reservationId: STUDIO_11.reservationId }, content: { kind: 'secret', template: 'access_code', secret: { name: 'lockbox_code', unitId: STUDIO_11.unitId } } },
      })
      const view = visibilityApi.guestCase(world, caseId, { directory: h.deps.directory, playbooks: h.deps.playbooks, policyRules: h.deps.policyRules, clock: h.clock })
      expect(view.releases).toEqual([{ id: releases[0]?.id, name: 'lockbox_code' }])
      expect(agentTexts().at(-1)).toContain('Der Code der Schlüsselbox steht jetzt hier im Chat')

      // The night team keeps the case: the handover stands and nothing else of the agent's menu opened up.
      expect(world.cases[caseId]).toMatchObject({ status: 'handed_over', owner: { kind: 'agent' }, handover })
      expect(menuOf(engine, h, caseId)).toEqual([])
      expect(world.cases[caseId]?.selfHelp.some(attempt => attempt.stepId === 'open_key_box')).toBe(false)
      expect(world.cases[caseId]?.plan).toBeUndefined()
      const chosen = events.flatMap(event => (event.payload.type === 'decision.recorded' && event.at >= (handover?.at ?? '') ? [event.payload.chosen] : []))
      expect(chosen.filter(action => action.type !== 'handover')).toEqual([{ type: 'run_system_action', ruleId: 'send_backup_key_code' }])

      // The team reads in the case that the code check ran and that the code was delivered.
      const staff = visibilityApi.staffCase(world, caseId, events, { directory: h.deps.directory, playbooks: h.deps.playbooks, policyRules: h.deps.policyRules, clock: h.clock })
      const timeline = staff.timeline.map(entry => entry.text)
      expect(timeline.some(text => text.includes('run send_backup_key_code'))).toBe(true)
      expect(timeline.some(text => text.startsWith('One-time code sent'))).toBe(true)
      expect(timeline.some(text => text.startsWith('One-time code passed'))).toBe(true)
      expect(timeline.some(text => text.startsWith('System action resend access code done'))).toBe(true)
      expect(world.cases[caseId]?.facts['access.backup_code_sent']).toMatchObject({ value: true, provenance: 'system' })

      // The code itself is in no event, no log line and no message to anyone.
      const secret = boxCode()
      expect(JSON.stringify(engine.eventsOfCase(caseId))).not.toContain(secret)
      expect(JSON.stringify(world.cases[caseId])).not.toContain(secret)
      expect(h.logger.lines.join('\n')).not.toContain(secret)
      expect(JSON.stringify(h.messaging.sent())).not.toContain(secret)
    } finally {
      await engine.stop()
    }
  })

  it('any other message into the handed-over case gets the acknowledgement, never a code check', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts, types } = scene
    try {
      await handedOverAt2358(scene)
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('Is anybody coming? It is cold out here.')
      expect(agentTexts().at(-1)).toContain('Danke, deine Nachricht ist angekommen')
      expect(agentTexts().at(-1)).toContain(NIGHT_PHONE)
      expect(types()).not.toContain('verification.requested')
      expect(menuOf(engine, h, caseId)).toEqual([])

      // At the box: the check starts. A later message that asks for nothing promised is acknowledged again,
      // also once the one-time code has run out: no second text message nobody asked for.
      h.clock.set(new Date('2026-11-28T23:20:00.000Z'))
      await say('Ich stehe jetzt an der Schlüsselbox.')
      expect(types().filter(type => type === 'verification.requested')).toHaveLength(1)
      // He says it again while the code can still be typed in: reminded of the code, no second text message.
      h.clock.set(new Date('2026-11-28T23:22:00.000Z'))
      await say('I am at the box. Where is the code?')
      expect(agentTexts().at(-1)).toContain('Bitte gib hier den Bestätigungscode ein')
      expect(agentTexts().at(-1)).toContain(NIGHT_PHONE)
      expect(types().filter(type => type === 'verification.requested')).toHaveLength(1)
      h.clock.set(new Date('2026-11-28T23:50:00.000Z'))
      await say('It is very cold out here.')
      expect(agentTexts().at(-1)).toContain('Danke, deine Nachricht ist angekommen')
      expect(types().filter(type => type === 'verification.requested')).toHaveLength(1)
      // He says again that he is at the box: a new code, since the first one can no longer be typed in.
      h.clock.set(new Date('2026-11-28T23:52:00.000Z'))
      await say('I am at the key box. Please send the code again.')
      expect(types().filter(type => type === 'verification.requested')).toHaveLength(2)
      expect(agentTexts().at(-1)).toContain('per SMS')
      expect(secretReleases(engine, caseId)).toEqual([])
      expect(engine.world().cases[caseId]?.status).toBe('handed_over')
    } finally {
      await engine.stop()
    }
  })

  it('a colleague took the case over herself: the promised code check still runs, the case stays hers', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts } = scene
    try {
      const sophie = h.deps.directory.listParties({ role: 'staff' })[0]
      if (sophie === undefined) throw new Error('the seed has no staff')
      const staffId = asId<StaffId>(String(sophie.id))
      h.clock.set(new Date('2026-11-28T22:58:00.000Z'))
      await engine.submit([{ actor: { kind: 'staff', staffId }, payload: { type: 'case.taken_over', caseId, staffId } }])
      expect(engine.world().cases[caseId]).toMatchObject({ status: 'handed_over', owner: { kind: 'staff', staffId } })

      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      expect(agentTexts().at(-1)).toContain('per SMS')
      const code = h.verification.codeFor('mock-verify-000001')
      if (code === undefined) throw new Error('the mock sent no one-time code')
      expect(await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code })).toEqual({ ok: true })
      expect(secretReleases(engine, caseId)).toMatchObject([{ status: 'delivered', request: { content: { secret: { name: 'lockbox_code' } } } }])
      expect(engine.world().cases[caseId]).toMatchObject({ status: 'handed_over', owner: { kind: 'staff', staffId } })
      expect(menuOf(engine, h, caseId)).toEqual([])
    } finally {
      await engine.stop()
    }
  })

  it('the code check was already running when the case was handed over: the correct code still releases the box code', async () => {
    const scene = await s02()
    const { h, engine, caseId, say } = scene
    try {
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      h.clock.set(new Date('2026-11-28T23:16:00.000Z'))
      await say('Still outside, the keypad blinks red.', STILL_OUTSIDE)
      h.clock.set(new Date('2026-11-28T23:17:00.000Z'))
      await say('Hello?? My phone has 8% battery.', ALMOST_EMPTY)
      expect(engine.world().cases[caseId]?.status).toBe('handed_over')

      const code = h.verification.codeFor('mock-verify-000001')
      if (code === undefined) throw new Error('the mock sent no one-time code')
      expect(await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code })).toEqual({ ok: true })
      expect(secretReleases(engine, caseId)).toMatchObject([{ status: 'delivered', request: { content: { secret: { name: 'lockbox_code' } } } }])
      expect(engine.world().cases[caseId]?.status).toBe('handed_over')
    } finally {
      await engine.stop()
    }
  })

  it('outside the guest\'s own stay nothing is released after a handover either, and the guest is told', async () => {
    const scene = await s02({ reservationId: NEXT_STAY, now: '2026-11-29T22:00:00.000Z' })
    const { h, engine, caseId, say, agentTexts } = scene
    try {
      h.clock.set(new Date('2026-11-29T22:04:00.000Z'))
      await say('Die Tür geht nicht auf, das Tastenfeld blinkt rot.', STILL_OUTSIDE)
      h.clock.set(new Date('2026-11-29T22:05:00.000Z'))
      await say('Hello?? My phone has 8% battery.', ALMOST_EMPTY)
      expect(engine.world().cases[caseId]?.status).toBe('handed_over')
      h.clock.set(new Date('2026-11-29T22:10:00.000Z'))
      await say('Ich stehe an der Schlüsselbox.')
      const code = h.verification.codeFor('mock-verify-000001')
      if (code === undefined) throw new Error('the mock sent no one-time code')
      expect(await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code })).toEqual({ ok: true })
      const completed = engine.eventsOfCase(caseId).flatMap(event => (event.payload.type === 'system_action.completed' ? [event.payload] : []))
      expect(completed).toMatchObject([{ ruleId: 'send_backup_key_code', ok: false, detail: 'outside_stay' }])
      expect(Object.values(engine.world().effects).filter(effect => effect.request.content.kind === 'secret')).toEqual([])
      expect(onCallQuestions(engine, caseId)).toHaveLength(1)
      expect(agentTexts().at(-1)).toContain('nur während deines Aufenthalts')
      expect(engine.world().cases[caseId]?.status).toBe('handed_over')
      expect(JSON.stringify(engine.eventsOfCase(caseId))).not.toContain(boxCode())
    } finally {
      await engine.stop()
    }
  })

  // -------------------------------------------------------------------------------------------------
  // Round 2 (review of 29 Nov): where the promise ends, one reply per message, and the limits of the code check
  // -------------------------------------------------------------------------------------------------

  const staffOf = (h: S02['h']): StaffId => {
    const sophie = h.deps.directory.listParties({ role: 'staff' })[0]
    if (sophie === undefined) throw new Error('the seed has no staff')
    return asId<StaffId>(String(sophie.id))
  }
  const takeOver = ({ h, engine, caseId }: S02) => {
    const staffId = staffOf(h)
    return engine.submit([{ actor: { kind: 'staff', staffId }, payload: { type: 'case.taken_over', caseId, staffId } }])
  }
  const colleagueWrites = ({ h, engine, caseId }: S02, text: string) => {
    const staffId = staffOf(h)
    return engine.submit([{ actor: { kind: 'staff', staffId }, payload: { type: 'staff.message_sent', caseId, messageId: h.deps.ids.next('message'), staffId, text } }])
  }
  const requests = (scene: S02): number => scene.types().filter(type => type === 'verification.requested').length
  const wrongCode = (h: S02['h'], requestId: string): string => (h.verification.codeFor(requestId) === '000000' ? '111111' : '000000')
  /** The guest types a wrong code until the check fails (the policy's maxAttempts). */
  async function failTheCode({ h, engine, caseId }: S02, requestId: string): Promise<void> {
    const wrong = wrongCode(h, requestId)
    for (let attempt = 0; attempt < h.deps.policyRules.verification.maxAttempts; attempt += 1) await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code: wrong })
    expect(engine.world().cases[caseId]?.verifications.find(item => item.purpose === 'reveal_access_secret')?.status).toBe('failed')
  }
  const NOT_TO_THE_BOX = 'Bitte geh nicht zur Schlüsselbox, der Schlüssel fehlt dort. Mein Kollege ist in 10 Minuten mit einem Schlüssel bei dir. Warte bitte an der Wohnungstür.'

  it('a colleague took the case and wrote "do not go to the key box": a later "I am at the box" starts no code check', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts, types } = scene
    try {
      h.clock.set(new Date('2026-11-28T22:58:00.000Z'))
      await takeOver(scene)
      h.clock.set(new Date('2026-11-28T23:10:00.000Z'))
      await colleagueWrites(scene, NOT_TO_THE_BOX)
      const before = agentTexts().length

      // 00:12, two minutes after the colleague: the colleague is in conversation, the agent says nothing.
      h.clock.set(new Date('2026-11-28T23:12:00.000Z'))
      await say('Ich stehe jetzt an der Schlüsselbox.')
      expect(types()).not.toContain('verification.requested')
      expect(agentTexts()).toHaveLength(before)
      expect(menuOf(engine, h, caseId)).toEqual([])

      // 00:25: he says it again. The message is acknowledged, the promise stays over.
      h.clock.set(new Date('2026-11-28T23:25:00.000Z'))
      await say('I am at the key box. Which code?')
      expect(types()).not.toContain('verification.requested')
      expect(types()).not.toContain('system_action.requested')
      expect(agentTexts().slice(before)).toHaveLength(1)
      expect(agentTexts().at(-1)).toContain('Danke, deine Nachricht ist angekommen')
      expect(secretReleases(engine, caseId)).toEqual([])
      expect(engine.world().cases[caseId]).toMatchObject({ status: 'handed_over', owner: { kind: 'staff' } })
    } finally {
      await engine.stop()
    }
  })

  it('after the handover at 23:58 a colleague wrote before the guest reached the box: no code check either', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts, types } = scene
    try {
      await handedOverAt2358(scene)
      h.clock.set(new Date('2026-11-28T23:05:00.000Z'))
      await colleagueWrites(scene, 'Ich bin unterwegs zu dir und bringe einen Schlüssel mit. Bitte warte an der Wohnungstür.')
      h.clock.set(new Date('2026-11-28T23:07:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      expect(types()).not.toContain('verification.requested')
      expect(menuOf(engine, h, caseId)).toEqual([])
      // Also a report only a model recognises opens nothing.
      h.clock.set(new Date('2026-11-28T23:20:00.000Z'))
      await say('Ok, bike room, the box is in front of me. And now?', { 'access.at_backup_key': true })
      expect(types()).not.toContain('verification.requested')
      expect(types()).not.toContain('system_action.requested')
      expect(agentTexts().at(-1)).toContain('Danke, deine Nachricht ist angekommen')
      expect(secretReleases(engine, caseId)).toEqual([])
      expect(engine.world().cases[caseId]?.status).toBe('handed_over')
    } finally {
      await engine.stop()
    }
  })

  it('the code check was running when the colleague wrote: the typed code releases nothing, the guest hears that the colleague has the case', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts, types } = scene
    try {
      await handedOverAt2358(scene)
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      expect(requests(scene)).toBe(1)
      h.clock.set(new Date('2026-11-28T23:16:00.000Z'))
      await colleagueWrites(scene, NOT_TO_THE_BOX)
      // The guest asks again: no reminder of a code that leads nowhere any more.
      h.clock.set(new Date('2026-11-28T23:17:00.000Z'))
      const before = agentTexts().length
      await say('I am at the box. Where is the code?')
      expect(agentTexts()).toHaveLength(before)
      expect(requests(scene)).toBe(1)

      const code = h.verification.codeFor('mock-verify-000001')
      if (code === undefined) throw new Error('the mock sent no one-time code')
      await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code })
      expect(types()).not.toContain('system_action.requested')
      expect(secretReleases(engine, caseId)).toEqual([])
      expect(engine.world().cases[caseId]?.facts['access.backup_code_sent']).toBeUndefined()
      expect(agentTexts().slice(before)).toHaveLength(1)
      expect(agentTexts().at(-1)).toContain('bei dem dein Anliegen liegt')
      expect(agentTexts().at(-1)).not.toMatch(/\bSie\b|\bIhnen\b|[–—]/)
      expect(engine.world().cases[caseId]?.status).toBe('handed_over')
    } finally {
      await engine.stop()
    }
  })

  it('the code check started in the agent\'s own case, then a colleague took over and wrote: the typed code releases nothing', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts, types } = scene
    try {
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      expect(requests(scene)).toBe(1)
      h.clock.set(new Date('2026-11-28T23:16:00.000Z'))
      await takeOver(scene)
      h.clock.set(new Date('2026-11-28T23:17:00.000Z'))
      await colleagueWrites(scene, NOT_TO_THE_BOX)

      const code = h.verification.codeFor('mock-verify-000001')
      if (code === undefined) throw new Error('the mock sent no one-time code')
      await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code })
      expect(types()).not.toContain('system_action.requested')
      expect(secretReleases(engine, caseId)).toEqual([])
      expect(agentTexts().at(-1)).toContain('bei dem dein Anliegen liegt')
      expect(engine.world().cases[caseId]).toMatchObject({ status: 'handed_over', owner: { kind: 'staff' } })
    } finally {
      await engine.stop()
    }
  })

  it('a box report only the model recognises gets one reply: the code check, no acknowledgement before it', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts } = scene
    try {
      await handedOverAt2358(scene)
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      const before = agentTexts().length
      await say('Ok, bike room, there is the box in front of me. And now?', { 'access.at_backup_key': true })
      const said = agentTexts().slice(before)
      expect(said).toHaveLength(1)
      expect(said[0]).toContain('per SMS')
      expect(said[0]).not.toContain('deine Nachricht ist angekommen')
      expect(requests(scene)).toBe(1)
      expect(engine.world().cases[caseId]?.status).toBe('handed_over')
    } finally {
      await engine.stop()
    }
  })

  it('with the promise open, any other message gets exactly one acknowledgement', async () => {
    const scene = await s02()
    const { h, engine, say, agentTexts, types } = scene
    try {
      await handedOverAt2358(scene)
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      const before = agentTexts().length
      await say('Is anybody coming? It is cold out here.', { 'access.inside': false })
      const said = agentTexts().slice(before)
      expect(said).toHaveLength(1)
      expect(said[0]).toContain('Danke, deine Nachricht ist angekommen')
      expect(types()).not.toContain('verification.requested')
      // Two minutes later: the acknowledgement still stands, nothing is said twice.
      h.clock.set(new Date('2026-11-28T23:17:00.000Z'))
      await say('Hello?')
      expect(agentTexts().slice(before)).toHaveLength(1)
    } finally {
      await engine.stop()
    }
  })

  it('three wrong one-time codes in the handed-over case: one short line with the way to a new code, no offer of a person', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts, types } = scene
    try {
      await handedOverAt2358(scene)
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      const before = agentTexts().length
      h.clock.set(new Date('2026-11-28T23:16:00.000Z'))
      await failTheCode(scene, 'mock-verify-000001')

      const said = agentTexts().slice(before)
      expect(said).toHaveLength(1)
      expect(said[0]).toContain('Bestätigungscode')
      expect(said[0]).toContain('neuen Code')
      expect(said[0]).toContain('an der Schlüsselbox')
      expect(said[0]).not.toMatch(/Möchtest du|\bSie\b|\bIhnen\b|[–—]/)
      expect(said[0]).not.toContain(boxCode())
      expect(types()).not.toContain('human.offered')
      expect(engine.world().cases[caseId]?.humanOffer).toBeUndefined()
      expect(requests(scene)).toBe(1)
      expect(secretReleases(engine, caseId)).toEqual([])
      expect(engine.world().cases[caseId]?.status).toBe('handed_over')

      // What the line says is true: he writes again from the box and gets a new code.
      h.clock.set(new Date('2026-11-28T23:18:00.000Z'))
      await say('Ich stehe an der Schlüsselbox.')
      expect(requests(scene)).toBe(2)
      expect(agentTexts().at(-1)).toContain('per SMS')
    } finally {
      await engine.stop()
    }
  })

  it('three wrong codes after a colleague has written: the line says the colleague takes it from here', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts, types } = scene
    try {
      await handedOverAt2358(scene)
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      h.clock.set(new Date('2026-11-28T23:16:00.000Z'))
      await colleagueWrites(scene, NOT_TO_THE_BOX)
      const before = agentTexts().length
      await failTheCode(scene, 'mock-verify-000001')
      const said = agentTexts().slice(before)
      expect(said).toHaveLength(1)
      expect(said[0]).toContain('bei dem dein Anliegen liegt')
      expect(said[0]).not.toContain('neuen Code')
      expect(said[0]).not.toMatch(/Möchtest du|\bSie\b|\bIhnen\b|[–—]/)
      expect(types()).not.toContain('human.offered')
      expect(secretReleases(engine, caseId)).toEqual([])
    } finally {
      await engine.stop()
    }
  })

  it('at most three one-time codes per hour in the handed-over case: the fourth report gets a line and the colleague, no text message', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts, types } = scene
    try {
      await handedOverAt2358(scene)
      for (const [index, minute] of [15, 18, 21].entries()) {
        h.clock.set(new Date(`2026-11-28T23:${minute}:00.000Z`))
        await say('Ich stehe an der Schlüsselbox.')
        expect(requests(scene)).toBe(index + 1)
        await failTheCode(scene, `mock-verify-00000${index + 1}`)
      }
      const before = agentTexts().length
      h.clock.set(new Date('2026-11-28T23:24:00.000Z'))
      await say('Ich stehe an der Schlüsselbox.')
      expect(requests(scene)).toBe(3)
      const said = agentTexts().slice(before)
      expect(said).toHaveLength(1)
      expect(said[0]).toContain('keinen weiteren')
      expect(said[0]).toContain('bei dem dein Anliegen liegt')
      expect(said[0]).toContain(NIGHT_PHONE)
      expect(said[0]).not.toMatch(/Möchtest du|\bSie\b|\bIhnen\b|[–—]/)
      expect(types()).not.toContain('human.offered')
      expect(h.verification.codeFor('mock-verify-000004')).toBeUndefined()
      expect(secretReleases(engine, caseId)).toEqual([])
      expect(engine.world().cases[caseId]?.status).toBe('handed_over')

      // An hour after the first code the way is open again.
      h.clock.set(new Date('2026-11-29T00:16:00.000Z'))
      await say('Ich stehe immer noch an der Schlüsselbox.')
      expect(requests(scene)).toBe(4)
    } finally {
      await engine.stop()
    }
  })

  it('after the box code was released in the handed-over case: the guest is asked to write when inside, the team reads that the code was shown', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts } = scene
    try {
      await handedOverAt2358(scene)
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      const code = h.verification.codeFor('mock-verify-000001')
      if (code === undefined) throw new Error('the mock sent no one-time code')
      const before = agentTexts().length
      expect(await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code })).toEqual({ ok: true })
      const said = agentTexts().slice(before)
      expect(said).toHaveLength(1)
      expect(said[0]).toContain('Der Code der Schlüsselbox steht jetzt hier im Chat')
      expect(said[0]).toContain('sobald du in der Wohnung bist')
      expect(said[0]).not.toMatch(/\bSie\b|\bIhnen\b|[–—]/)
      expect(said[0]).not.toContain(boxCode())

      const world = engine.world()
      const staff = visibilityApi.staffCase(world, caseId, engine.eventsOfCase(caseId), { directory: h.deps.directory, playbooks: h.deps.playbooks, policyRules: h.deps.policyRules, clock: h.clock })
      const done = staff.timeline.find(entry => entry.type === 'system_action.completed')
      expect(done).toMatchObject({ text: 'System action resend access code done', reason: 'key_box_code_shown_to_guest' })
      const decided = staff.timeline.filter(entry => entry.type === 'decision.recorded').at(-1)
      expect(decided?.reason).toContain('the guest is asked to write when inside')
      expect(JSON.stringify(staff.timeline)).not.toContain(boxCode())
    } finally {
      await engine.stop()
    }
  })
})

/**
 * At most three one-time codes per case and purpose within an hour (CODE_REQUEST_LIMIT in the policy): the
 * agent asks for no fourth one, and the engine sends no fourth one whoever asks for it.
 */
describe('the limit of one-time codes per case and hour', () => {
  type S02 = Awaited<ReturnType<typeof s02>>
  const requests = (scene: S02): number => scene.types().filter(type => type === 'verification.requested').length
  async function failTheCode({ h, engine, caseId }: S02, requestId: string): Promise<void> {
    const wrong = h.verification.codeFor(requestId) === '000000' ? '111111' : '000000'
    for (let attempt = 0; attempt < h.deps.policyRules.verification.maxAttempts; attempt += 1) await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code: wrong })
  }

  it('the agent\'s own case: after three codes the on-call team is asked and the guest is told, no fourth text message', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, agentTexts } = scene
    try {
      for (const [index, minute] of [15, 18, 21].entries()) {
        h.clock.set(new Date(`2026-11-28T23:${minute}:00.000Z`))
        await say('Ich stehe an der Schlüsselbox.')
        expect(requests(scene)).toBe(index + 1)
        await failTheCode(scene, `mock-verify-00000${index + 1}`)
      }
      expect(onCallQuestions(engine, caseId)).toEqual([])
      const before = agentTexts().length
      h.clock.set(new Date('2026-11-28T23:24:00.000Z'))
      await say('Ich stehe an der Schlüsselbox.')
      expect(requests(scene)).toBe(3)
      expect(h.verification.codeFor('mock-verify-000004')).toBeUndefined()
      const asked = onCallQuestions(engine, caseId)
      expect(asked).toHaveLength(1)
      expect(asked[0]).toMatchObject({ team: 'local_ops', urgency: 'now', status: 'open' })
      expect(asked[0]?.why).toContain('Bestätigungscode')
      const said = agentTexts().slice(before)
      expect(said).toHaveLength(1)
      expect(said[0]).toContain('keinen weiteren')
      expect(said[0]).toContain('Bereitschaftsdienst')
      expect(said[0]).toContain(NIGHT_PHONE)
      expect(said[0]).not.toMatch(/\bSie\b|\bIhnen\b|[–—]/)
      expect(Object.values(engine.world().effects).filter(effect => effect.request.content.kind === 'secret')).toEqual([])

      // He writes once more: no second question to the team, no code, but an answer.
      h.clock.set(new Date('2026-11-28T23:27:00.000Z'))
      await say('Ich stehe immer noch an der Schlüsselbox.')
      expect(requests(scene)).toBe(3)
      expect(onCallQuestions(engine, caseId)).toHaveLength(1)
      expect(agentTexts().length).toBeGreaterThan(before + 1)
    } finally {
      await engine.stop()
    }
  })

  it('"Send a new code" on the guest page: the engine sends no fourth code within the hour, the one already sent stays valid', async () => {
    const scene = await s02()
    const { h, engine, caseId, say, types } = scene
    try {
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      expect(await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })).toEqual({ ok: true })
      expect(await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })).toEqual({ ok: true })
      const third = h.verification.codeFor('mock-verify-000003')
      if (third === undefined) throw new Error('the mock sent no third code')

      // The fourth start: nothing goes to the provider, and the code the guest already has still works.
      await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })
      expect(h.verification.codeFor('mock-verify-000004')).toBeUndefined()
      expect(await engine.checkVerification({ caseId, purpose: 'reveal_access_secret', code: third })).toEqual({ ok: true })
      expect(types()).toContain('system_action.requested')
    } finally {
      await engine.stop()
    }
  })

  it('no code is on its way and the limit is reached: the start fails, nothing is sent', async () => {
    const scene = await s02()
    const { h, engine, caseId, say } = scene
    try {
      h.clock.set(new Date('2026-11-28T23:15:00.000Z'))
      await say('I found the box in the bike room. Which code?')
      await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })
      await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })
      await failTheCode(scene, 'mock-verify-000003')
      expect(await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })).toEqual({ ok: false })
      expect(h.verification.codeFor('mock-verify-000004')).toBeUndefined()
      expect(engine.world().cases[caseId]?.verifications.find(item => item.purpose === 'reveal_access_secret')?.status).toBe('failed')

      // An hour after the first code a start goes through again.
      h.clock.set(new Date('2026-11-29T00:16:00.000Z'))
      expect(await engine.startVerification({ caseId, purpose: 'reveal_access_secret' })).toEqual({ ok: true })
      expect(h.verification.codeFor('mock-verify-000004')).toBeDefined()
    } finally {
      await engine.stop()
    }
  })
})
