import { randomBytes, randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { createHarness, json } from './test-support'

it('budgets only same-site microphone packets separately from regular case API traffic', async () => {
  const token = `${randomUUID()}.${randomBytes(32).toString('base64url')}`
  const guest = '/api/phone/web/'+token+'/call/audio', staff = '/api/staff/cases/case_1/phone/browser/call/audio'
  const audio = new Hono().post(guest, c => c.body(null,204)).post(staff,c => c.body(null,204))
  const h = createHarness({rateCapacity:1,mount:[{path:'/api/phone/web/:token',app:audio},{path:'/api/staff/cases/:id/phone/browser',app:audio}]})
  const packet = (url:string, type = 'audio/l16;rate=24000;channels=1', extra:Record<string,string> = {}) =>
    h.app.fetch(json('POST',url,undefined,{'content-type':type,...extra}))
  expect((await packet(guest, undefined,{'sec-fetch-site':'cross-site'})).status).toBe(403)
  for (const url of [guest,staff,guest,staff]) expect((await packet(url)).status).toBe(204)
  // A different content type and sibling API requests share the regular address bucket.
  expect((await packet(guest, 'application/octet-stream')).status).toBe(204)
  expect((await h.app.fetch(json('GET','/api/other'))).status).toBe(429)
  expect((await packet(staff.replace('/audio','/turn'))).status).toBe(429)
  expect((await packet(guest)).status).toBe(204)
})
