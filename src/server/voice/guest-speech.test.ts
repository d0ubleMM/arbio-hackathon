import { Hono } from 'hono'
import { expect, test, vi } from 'vitest'
import { createGuestVoiceRoutes } from './index'
import type { HttpDeps } from '../../core/contracts/modules'
import type { RedactedText } from '../../core/contracts/security'

const path = '/api/g/guest-token/cases/C1/messages/M1/speech'

function fixture() {
  const reply = { id: 'M1', from: 'assistant', text: 'Hallo Demo-Gast. Ich helfe dir.' }
  const getView = vi.fn(() => ({ language: 'de', handledBy: 'assistant', messages: [reply] }))
  const verify = vi.fn((token: string) => token === 'guest-token' && { reservationId: 'R1' })
  const limit = vi.fn(() => ({ ok: true, retryAfterSeconds: 2 }))
  const config = { gradium: { apiKey: 'test-only' } as { apiKey: string } | undefined }
  const deps = {
    config, logger: {}, tokens: { verifyGuestToken: verify }, rateLimiter: { take: limit },
    engine: { eventsOfCase: () => [], world: () => ({ cases: { C1: { reservationId: 'R1' }, C2: { reservationId: 'R2' } } }) },
    core: { visibility: { guestCase: getView } },
  } as unknown as HttpDeps
  const forReservation = vi.fn(() => (text: string) => text.replace('Demo-Gast', '[GUEST_NAME]') as RedactedText)
  const upstream = vi.fn<typeof fetch>(async (_url, init) => {
    const { output_format } = JSON.parse(String(init?.body))
    return new Response(Uint8Array.of(1, 2, 3), { headers: { 'content-type': output_format === 'wav' ? 'audio/wav' : 'audio/ogg' } })
  })
  const app = new Hono().route('/', createGuestVoiceRoutes(deps, {
    forReservation, generic: () => { throw new Error('Unscoped redaction') },
  }, upstream))
  return { app, reply, config, getView, limit, upstream, forReservation }
}

test('renders only the reservation-redacted assistant reply in the language of the guest view', async () => {
  const f = fixture()
  const res = await f.app.request(path + '?text=client-supplied')
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toContain('audio/ogg')
  expect(res.headers.get('cache-control')).toContain('no-store')
  expect(Array.from(await res.bytes())).toEqual([1, 2, 3])
  expect(f.forReservation).toHaveBeenCalledWith('R1')
  const body = JSON.parse(String(f.upstream.mock.calls[0][1]?.body))
  expect(body.text).toBe('Hallo. Ich helfe dir.')
  const wav = await f.app.request(path + '?format=wav')
  expect(wav.headers.get('content-type')).toBe('audio/wav')
  await wav.arrayBuffer()
})

test('private details are neither spoken aloud nor sent as placeholder names to the provider', async () => {
  const f = fixture()
  f.reply.text = 'Dein Türcode ist [SECRET].'
  const res = await f.app.request(path)
  expect(res.status).toBe(200)
  await res.arrayBuffer()
  const outgoing = JSON.parse(String(f.upstream.mock.calls[0][1]?.body)).text
  expect(outgoing).toBe('Diese Antwort enthält persönliche Angaben. Du kannst sie im Chat lesen.')
})

test('another reservation, an invalid token, a cross-site request or a guest message cannot trigger synthesis', async () => {
  const f = fixture()
  expect((await f.app.request(path.replace('C1', 'C2'))).status).toBe(404)
  expect((await f.app.request(path.replace('guest-token', 'expired'))).status).toBe(401)
  expect((await f.app.request(path, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
  expect(f.getView).not.toHaveBeenCalled()
  for (const from of ['guest', 'team']) {
    f.reply.from = from
    expect((await f.app.request(path)).status).toBe(404)
  }
  expect(f.upstream).not.toHaveBeenCalled()
})

test('rejects unsupported formats and avoids provider calls if disabled or over budget', async () => {
  const f = fixture()
  expect((await f.app.request(path + '?format=bad')).status).toBe(400)
  f.limit.mockReturnValue({ ok: false, retryAfterSeconds: 2 })
  const limited = await f.app.request(path)
  expect(limited.status).toBe(429)
  expect(limited.headers.get('retry-after')).toBe('2')
  f.config.gradium = undefined
  expect((await f.app.request(path)).status).toBe(503)
  expect(f.upstream).not.toHaveBeenCalled()
})

test('a browser metadata probe returns the format without generating audio', async () => {
  const f = fixture()
  const response = await f.app.request(path, { method: 'HEAD' })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('audio/ogg')
  expect(f.limit).not.toHaveBeenCalled()
  expect(f.upstream).not.toHaveBeenCalled()
})

test('suppresses synthesis and metadata requests during human takeover', async () => {
  const f = fixture()
  f.getView.mockReturnValue({ language: 'de', handledBy: 'team', messages: [f.reply] })
  for (const method of ['HEAD', 'GET']) {
    expect((await f.app.request(path, { method })).status).toBe(409)
  }
  expect(f.upstream).not.toHaveBeenCalled()
})
