import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { encodeWav } from '@adapters/gradium/audio'
import { tonePcm } from '@adapters/gradium/testing'
import { asId, type RedactedText } from '@core/contracts'
import { deferred } from '../engine/test-support'
import { createHarness, json } from '../http/test-support'
import { createBrowserCalls } from './browser'

const phrases = {
  en: { staff: 'I will send the cleaning team.', guest: 'Yes, please.' },
  de: { staff: 'Ich schicke die Reinigung.', guest: 'Ja, bitte.' },
}
const clip = {
  staff: Buffer.from(encodeWav(tonePcm(24_000, 0.5, 360), 24_000)),
  guest: Buffer.from(encodeWav(tonePcm(24_000, 0.5, 720), 24_000)),
}
type Side = keyof typeof phrases.en

const scenarios = [
  ['direct answer', 'filed'],
  ['direct German answer', 'filed'],
  ['earlier answer transcribed last', 'review'],
  ['earlier offer transcribed last', 'filed'],
  ['retry gives the same earlier answer a later interval', 'review'],
  ['overlapping voices', 'review'],
  ['missing capture interval', 'review'],
  ['typed staff offer then spoken answer', 'filed'],
  ['typed staff and guest in a regular web call', 'filed'],
] as const

it.each(scenarios.flatMap(([scenario, expected]) => [false,true].map(deskIntake => ({scenario,expected,deskIntake}))))(
  'uses speech order at hangup: $scenario (internal desk $deskIntake)', async ({scenario,expected,deskIntake}) => {
  const { app, deps, clock, guestToken, staffCookie } = createHarness()
  const language = scenario === 'direct German answer' ? 'de' : 'en'
  const phrase = phrases[language]
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(clock.now())
  const advance = (ms: number) => {
    clock.advance(ms)
    vi.setSystemTime(clock.now())
  }
  deps.redactor = { generic: s => s as RedactedText, forReservation: () => s => s as RedactedText }
  const db = new DatabaseSync(':memory:')
  const bridge = randomUUID()
  const phone = '491555550102'
  const sttEntered = deferred()
  const sttContinue = deferred()
  const delayed = scenario === 'earlier answer transcribed last' ? 'guest'
    : scenario === 'earlier offer transcribed last' ? 'staff' : undefined
  const browser = createBrowserCalls({
    deps, db, deskIntake, boundSender: () => phone, bridgeActive: room => room === bridge,
    transcribe: async bytes => {
      const input = Buffer.from(bytes)
      const side = input.equals(clip.staff) ? 'staff' : 'guest'
      expect(input.equals(clip[side])).toBe(true)
      if (side === delayed) {
        sttEntered.resolve()
        await sttContinue.promise
      }
      return phrase[side]
    },
  })
  try {
    const id = await deps.engine.openCase({ reservationId: asId('r_now'), channel: 'whatsapp', language })
    const ordinary = scenario === 'typed staff and guest in a regular web call'
    const session = await browser.openSession(id, phone, ordinary || deskIntake ? undefined : bridge)
    expect(session).toBeDefined()
    const { callId, token } = session!
    const root = { staff: '/api/staff/cases/' + id + '/phone/browser', guest: '/api/phone/web/' + token }
    const staffHeaders = { cookie: await staffCookie(), 'x-requested-with': 'backoffice' }
    const staffPost = (path: string, body: unknown) => browser.app.fetch(json('POST', root.staff + path, body, staffHeaders))
    const room = token.split('.')[0]
    browser.setGuestConsent(room, true)
    expect((await staffPost('/consent', { transcription: true })).status).toBe(200)
    expect((await staffPost('/call/join', { callId })).status).toBe(200)
    const revision = browser.captureRevision(id)!
    const initial = Date.now()
    if (scenario === 'direct answer') {
      const state = await browser.app.request(root.staff + '/call', { headers: staffHeaders })
      expect(state.status).toBe(200)
      expect(await state.json()).toMatchObject({ audio: { serverTime: initial } })
    }
    const earlier = [initial + 1_000, initial + 1_500] as const
    const later = [initial + 3_000, initial + 3_500] as const
    const overlapping = [initial + 1_300, initial + 1_800] as const
    const key = { guest: randomUUID(), staff: randomUUID() }
    async function speak(side: Side, interval?: readonly [number, number]) {
      return browser.app.request(root[side] + '/call/turn', {
        method: 'POST',
        headers: {
          ...(side === 'staff' && staffHeaders),
          'content-type': 'audio/wav',
          'x-call-id': callId,
          'x-turn-id': key[side],
          'x-transcription-revision': revision,
          ...(interval && {
            'x-turn-capture-from': String(interval[0]),
            'x-turn-capture-until': String(interval[1]),
          }),
        },
        body: clip[side],
      })
    }
    async function type(side: Side) {
      return browser.app.fetch(json('POST', root[side] + '/call/turn',
        { callId, key: key[side], text: phrase[side] },
        {
          ...(side === 'staff' && staffHeaders),
          'x-transcription-revision': revision,
          ...((deskIntake || !ordinary) && {
            'x-turn-capture-from': String(Date.now()),
            'x-turn-capture-until': String(Date.now()),
          }),
        }))
    }
    advance(2_000)
    if (scenario === 'retry gives the same earlier answer a later interval') {
      expect((await speak('guest', earlier)).status).toBe(200)
      advance(2_000)
      expect((await speak('staff', later)).status).toBe(200)
      advance(2_000)
      const retry = await speak('guest', [initial + 5_000, initial + 5_500])
      expect([200, 409]).toContain(retry.status)
    } else if (delayed) {
      const pending = speak(delayed, earlier)
      expect(await Promise.race([sttEntered.promise.then(() => true), pending.then(() => false)])).toBe(true)
      advance(2_000)
      expect((await speak(delayed === 'staff' ? 'guest' : 'staff', later)).status).toBe(200)
      sttContinue.resolve()
      expect((await pending).status).toBe(200)
    } else {
      const typedOffer = ordinary || scenario === 'typed staff offer then spoken answer'
      expect((await (typedOffer ? type('staff') : speak('staff', earlier))).status).toBe(200)
      advance(2_000)
      const interval = scenario === 'overlapping voices' ? overlapping
        : scenario === 'missing capture interval' ? undefined : later
      expect((await (ordinary ? type('guest') : speak('guest', interval))).status).toBe(200)
      if (scenario === 'direct answer') {
        advance(1_000)
        expect((await speak('guest', later)).status).toBe(200)
      }
    }
    const messages = deps.engine.eventsOfCase(id).map(e => e.payload)
      .filter(e => e.type === 'staff.message_sent' || e.type === 'guest.message_received')
    const guestSavedFirst = delayed === 'staff' || scenario === 'retry gives the same earlier answer a later interval'
    const receiptOrder = guestSavedFirst ? [phrase.guest, phrase.staff] : [phrase.staff, phrase.guest]
    expect(messages.map(e => e.text)).toEqual(receiptOrder)
    if (scenario === 'direct answer') {
      const views = [
        await app.fetch(json('GET', '/api/g/' + guestToken('r_now') + '/cases/' + id)),
        await app.fetch(json('GET', '/api/staff/cases/' + id, undefined, staffHeaders)),
        await browser.app.request(root.staff + '/call', { headers: staffHeaders }),
        await browser.app.request(root.guest),
      ]
      for (const view of views) {
        expect(view.status).toBe(200)
        const body = await view.text()
        for (const endpoint of [...earlier, ...later]) expect(body).not.toContain(String(endpoint))
        expect(body).not.toMatch(/x-turn-capture-(?:from|until)|capture(?:Window|From|Until)/i)
      }
    }
    expect((await staffPost('/call/return', { callId })).status).toBe(200)
    const tickets = Object.keys(deps.engine.world().tickets)
    expect(tickets).toHaveLength(expected === 'filed' ? 1 : 0)
    const receipt = deps.engine.world().cases[id].facts['phone.followup.' + room].value
    expect(receipt).toEqual([expected, ...tickets])
    const questions = Object.values(deps.engine.world().questions)
      .filter(q => q.bundleKey === 'phone-review/' + room)
    expect(questions).toHaveLength(expected === 'review' ? 1 : 0)
  } finally {
    sttContinue.resolve()
    await browser.close()
    db.close()
    vi.useRealTimers()
  }
})
