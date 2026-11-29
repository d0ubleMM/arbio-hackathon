import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, CaseId, EventEnvelope, FactAssertion, IsoTime, ReservationId, SystemActionRequested, UnitId } from '@core/contracts'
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
  const say = (text: string): Promise<EventEnvelope[]> =>
    engine.submit([{ actor: { kind: 'guest', reservationId }, payload: { type: 'guest.message_received', caseId, messageId: h.deps.ids.next('message'), text, via: 'chat', mediaIds: [] } }])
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
