import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { asId, type RedactedText } from '@core/contracts'
import { deferred } from '../engine/test-support'
import { createHarness, json } from '../http/test-support'
import { createBrowserCalls } from './browser'

it.each([
  'unchanged',
  'guest withdraws',
  'staff withdraws',
  'lease ends',
  'incomplete evidence',
  'guest withdraws during unrelated case message',
] as const)(
  'checks permission when appending agreed work at hangup (%s)',
  async (condition) => {
    const h = createHarness()
    const { deps } = h
    deps.redactor = { generic: s => s as RedactedText, forReservation: () => s => s as RedactedText }
    const db = new DatabaseSync(':memory:')
    const ref = randomUUID()
    const phone = '491555550101'
    let leased = true
    const browser = createBrowserCalls({
      deps,
      db,
      boundSender: () => phone,
      bridgeActive: id => id === ref && leased,
      transcribe: async () => 'Yes, please.',
    })
    const resume = deferred()
    try {
      const id = await deps.engine.openCase({
        reservationId: asId('r_now'), channel: 'whatsapp', language: 'en',
      })
      const session = await browser.openSession(id, phone, ref)
      expect(session).toBeDefined()
      const { callId, token } = session!
      const staff = '/api/staff/cases/' + id + '/phone/browser'
      const guest = '/api/phone/web/' + token
      const headers:Record<string,string> = { cookie: await h.staffCookie(), 'x-requested-with': 'backoffice' }
      const staffPost = async (path: string, body: unknown) => browser.app.fetch(json('POST', staff + path, body, headers))
      browser.setGuestConsent(ref, true)
      expect((await staffPost('/consent', { transcription: true })).status).toBe(200)
      expect((await staffPost('/call/join', { callId })).status).toBe(200)
      headers['x-transcription-revision'] = browser.captureRevision(id)!
      const beforeAnswer = Date.now() - 2_000
      headers['x-turn-capture-from'] = String(beforeAnswer)
      headers['x-turn-capture-until'] = String(beforeAnswer + 400)
      const offer = { callId, key: randomUUID(), text: 'I will send the cleaning team.' }
      expect((await staffPost('/call/turn', offer)).status).toBe(200)
      const answer = await browser.app.request(guest + '/call/turn', {
        method: 'POST',
        headers: { 'x-turn-capture-from': String(beforeAnswer + 600), 'x-turn-capture-until': String(beforeAnswer + 900),
          'content-type': 'audio/wav', 'x-call-id': callId, 'x-turn-id': randomUUID(), 'x-transcription-revision': headers['x-transcription-revision'] },
        body: new Uint8Array([0, 0]),
      })
      expect(answer.status).toBe(200)

      const queued = deferred<boolean>()
      const submit = deps.engine.submit
      vi.spyOn(deps.engine, 'submit').mockImplementationOnce(async (...args) => {
        queued.resolve(args[0].some(event => event.payload.type === 'ticket.created'))
        await resume.promise
        return submit(...args)
      })
      const hangup = staffPost('/call/return', { callId })
      expect(await Promise.race([queued.promise, hangup.then(() => false)])).toBe(true)
      if (condition === 'guest withdraws during unrelated case message') {
        const path = '/api/g/' + h.guestToken('r_now') + '/cases/' + id + '/messages'
        expect((await h.app.fetch(json('POST', path, { text: 'I am in the kitchen.' }))).status).toBe(200)
      }
      if (condition === 'guest withdraws' || condition === 'guest withdraws during unrelated case message') {
        browser.setGuestConsent(ref, false)
        browser.setGuestConsent(ref, true)
      }
      if (condition === 'staff withdraws') {
        for (const transcription of [false, true]) {
          expect((await staffPost('/consent', { transcription })).status).toBe(200)
        }
      }
      if (condition === 'lease ends') leased = false
      if (condition === 'incomplete evidence') {
        // The last segment could not be flushed. The two consent flags and their revision stay intact.
        db.prepare('UPDATE phone_web_sessions SET incomplete=1 WHERE id=?').run(ref)
      }
      resume.resolve()
      expect((await hangup).status).toBe(200)
      await staffPost('/call/return', { callId })

      const filed = condition === 'unchanged'
      const tickets = Object.keys(deps.engine.world().tickets)
      expect(tickets).toHaveLength(filed ? 1 : 0)
      const receiptKey = 'phone.followup.' + ref
      const ledger = deps.engine.eventsOfCase(id)
      const receipts = ledger.flatMap(({ payload }) => {
        if (payload.type !== 'facts.asserted') return []
        return payload.assertions.filter(a => a.key === receiptKey).map(a => a.value)
      })
      expect(receipts).toEqual([[filed ? 'filed' : 'review', ...tickets]])
      const reviews = ledger.filter(({ payload }) =>
        payload.type === 'question.asked' && payload.bundleKey === 'phone-review/' + ref)
      expect(reviews).toHaveLength(filed ? 0 : 1)
    } finally {
      resume.resolve()
      await browser.close()
      db.close()
    }
  },
)
