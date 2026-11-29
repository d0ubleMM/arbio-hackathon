import { randomBytes, randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import { createHarness, json } from './test-support'

it('budgets only same-site microphone packets separately from regular case API traffic', async () => {
  const token = randomBytes(32).toString('base64url')
  const paths = [
    `/api/phone/web/${randomUUID()}.${token}/call/audio`,
    '/api/staff/cases/case_1/phone/browser/call/audio',
    `/api/g/${token}/cases/import%3Acase_1/call/audio`,
    '/api/staff/cases/import:case_1/call/audio',
  ]
  const audio = new Hono()
  for (const path of paths) audio.post(path, c => c.body(null,204))
  const h = createHarness({rateCapacity:1,mount:paths.map(path => ({path,app:audio}))})
  const packet = (url:string, type = 'audio/l16;rate=24000;channels=1', extra:Record<string,string> = {}) =>
    h.app.fetch(json('POST',url,undefined,{'content-type':type,...extra}))
  for (const path of paths) {
    expect((await packet(path, undefined,{'sec-fetch-site':'cross-site'})).status).toBe(403)
    expect((await packet(path)).status).toBe(204)
  }
  // A different content type and sibling API requests share the regular address bucket.
  expect((await packet(paths[0], 'application/octet-stream')).status).toBe(204)
  expect((await h.app.fetch(json('GET','/api/other'))).status).toBe(429)
  for (const path of paths) {
    expect((await packet(path.replace('/audio','/turn'))).status).toBe(429)
    expect((await h.app.fetch(json('GET',path))).status).toBe(429)
    expect((await packet(path)).status).toBe(204)
  }
})
