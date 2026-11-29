import { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { deferred } from '../engine/test-support'
import { createVoiceHandoverDemo } from '../voice-handover/demo-engine'
import { createVoiceCallRoutes } from '../voice-handover/routes'
import { expect, test, vi } from 'vitest'
import { createGuestVoiceRoutes } from './index'
import { asId, type ReservationId } from '../../core/contracts/ids'
import { encodeWav } from '../../adapters/gradium/audio'
import { createHarness } from '../http/test-support'
import { createRedactor, createSecretResolver } from '../security'
import * as callAudio from '../voice-handover/audio-config'
import type { HttpDeps } from '../../core/contracts/modules'
import type { RedactedText } from '../../core/contracts/security'

const path = '/api/g/guest-token/cases/C1/messages/M1/speech'

function fixture() {
  const reply = { id: 'M1', from: 'assistant', text: 'Hallo Demo-Gast. Ich helfe dir.' }
  const getView = vi.fn(() => ({ language: 'de', handledBy: 'assistant', messages: [reply] }))
  const verify = vi.fn((token: string) => token === 'guest-token' && { reservationId: 'R1' })
  const limit = vi.fn(() => ({ ok: true, retryAfterSeconds: 2 }))
  const config = { gradium: { apiKey: 'test-only' } as { apiKey: string; voiceId?: string } | undefined }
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
  return { app, reply, config, getView, limit, upstream, forReservation, verify }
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


test('shares one weighted render across matching listeners and preserves language, voice, format and edited text', async () => {
  const f = fixture()
  const provider = deferred<Response>()
  f.upstream.mockImplementationOnce(() => provider.promise)
  const first = f.app.request(path)
  const joined = f.app.request(path)
  expect(f.upstream).toHaveBeenCalledTimes(1)
  const source = new TransformStream<Uint8Array, Uint8Array>()
  provider.resolve(new Response(source.readable, { headers: { 'content-type': 'audio/ogg' } }))
  const reader = (await first).body!.getReader()
  const writer = source.writable.getWriter()
  await writer.write(Uint8Array.of(1))
  expect((await reader.read()).value).toEqual(Uint8Array.of(1))
  await writer.write(Uint8Array.of(2))
  await writer.close()
  expect(Array.from(await (await joined).bytes())).toEqual([1, 2])
  expect(Array.from(await (await f.app.request(path)).bytes())).toEqual([1, 2])
  expect(f.limit).toHaveBeenCalledExactlyOnceWith('guest-speech:R1', 10)

  f.getView.mockReturnValue({ language: 'en', handledBy: 'assistant', messages: [f.reply] })
  await (await f.app.request(path)).bytes()
  f.config.gradium!.voiceId = 'other-example-voice'
  await (await f.app.request(path)).bytes()
  await (await f.app.request(path + '?format=wav')).bytes()
  f.reply.text = 'An updated answer.'
  await (await f.app.request(path + '?format=wav')).bytes()
  expect(f.upstream).toHaveBeenCalledTimes(5)
  expect(f.limit).toHaveBeenCalledTimes(5)
})

test('rechecks the booking and human takeover before playing completed or pending recordings', async () => {
  const f = fixture()
  const provider = deferred<Response>()
  f.upstream.mockImplementationOnce(() => provider.promise)
  const first = f.app.request(path)
  const joined = f.app.request(path)
  f.getView.mockReturnValue({ language: 'de', handledBy: 'team', messages: [f.reply] })
  provider.resolve(new Response(Uint8Array.of(1), { headers: { 'content-type': 'audio/ogg' } }))
  await (await first).bytes()
  expect((await joined).status).toBe(409)
  expect((await f.app.request(path)).status).toBe(409)
  expect((await f.app.request(path.replace('C1', 'C2'))).status).toBe(404)
  expect(f.upstream).toHaveBeenCalledTimes(1)
})

test('a failed render and a long recording are never replayed as a complete cached clip', async () => {
  const f = fixture()
  f.upstream.mockResolvedValueOnce(new Response(null, { status: 503 }))
  expect((await f.app.request(path)).status).toBe(502)
  const large = new Uint8Array(512 * 1024 + 1)
  f.upstream.mockResolvedValueOnce(new Response(large, { headers: { 'content-type': 'audio/ogg' } }))
  expect((await (await f.app.request(path)).bytes()).length).toBe(large.length)
  expect(Array.from(await (await f.app.request(path)).bytes())).toEqual([1, 2, 3])
  expect(f.upstream).toHaveBeenCalledTimes(3)
})

test('the regular guest call keeps microphone input local when provider and local STT are both configured', async () => {
  const h = createHarness({ env: { GRADIUM_API_KEY: 'fixture-key', LOCAL_WHISPER_MODEL: 'fixture-model' } })
  const booking = asId<ReservationId>('r_now')
  const id = await h.engine.openCase({ reservationId: booking, channel: 'web' })
  const redactor = createRedactor({ directory: h.deps.directory, secrets: createSecretResolver([]) })
  const local = vi.fn(async () => 'The bathroom tap is dripping.')
  const factory = vi.spyOn(callAudio, 'localCallTranscriber').mockReturnValue(local)
  const upstream = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }))
  try {
    const app = createGuestVoiceRoutes(h.deps, redactor, upstream)
    const response = await app.request('/api/g/' + h.guestToken(booking) + '/cases/' + id + '/call/turn', {
      method: 'POST', headers: { 'content-type': 'audio/wav', 'x-turn-id': randomUUID() },
      body: Uint8Array.from(encodeWav(new Uint8Array(4_800), 24_000)),
    })
    expect(upstream).not.toHaveBeenCalled()
    expect(response.status).toBe(200)
    expect(factory).toHaveBeenCalledWith(h.deps.config.localWhisper)
    expect(local).toHaveBeenCalledTimes(1)
  } finally {
    factory.mockRestore()
  }
})

test('guest microphone transcription uses the booking speech budget and normal text turns keep their own bucket', async () => {
  const f = createVoiceHandoverDemo({ language: 'en' })
  const take = vi.spyOn(f.rateLimiter, 'take').mockImplementation((_key, cost) =>
    cost === 10 ? { ok: false, retryAfterSeconds: 4 } : { ok: true })
  const transcribe = vi.fn(async () => 'The tap is leaking.')
  const app = createVoiceCallRoutes(f, f.redactor, { transcribe })
  const url = '/api/g/' + f.guestToken + '/cases/' + f.caseId + '/call/turn'
  const audio = () => app.request(url, { method: 'POST', headers: { 'content-type': 'audio/wav', 'x-turn-id': randomUUID() }, body: Uint8Array.of(1) })
  const limited = await audio()
  expect(limited.status).toBe(429)
  expect(limited.headers.get('retry-after')).toBe('4')
  expect(take).toHaveBeenCalledWith('guest-speech:' + f.engine.world().cases[f.caseId].reservationId, 10)
  expect(transcribe).not.toHaveBeenCalled()
  const text = await app.request(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: randomUUID(), text: 'The tap is leaking.' }) })
  expect(text.status).toBe(200)
  take.mockReturnValue({ ok: true })
  expect((await audio()).status).toBe(200)
  expect(transcribe).toHaveBeenCalledTimes(1)
})


test('releases completed audio on expiry and evicts older clips at the entry limit', async () => {
  vi.useFakeTimers()
  try {
    const f = fixture()
    for (let n = 0; n < 17; n++) {
      f.reply.text = 'Example reply ' + n
      expect((await (await f.app.request(path)).bytes()).length).toBe(3)
    }
    expect(f.upstream).toHaveBeenCalledTimes(17)
    f.reply.text = 'Example reply 0'
    await (await f.app.request(path)).bytes()
    expect(f.upstream).toHaveBeenCalledTimes(18)
    await (await f.app.request(path)).bytes()
    expect(f.upstream).toHaveBeenCalledTimes(18)
    await vi.advanceTimersByTimeAsync(120_001)
    await (await f.app.request(path)).bytes()
    expect(f.upstream).toHaveBeenCalledTimes(19)
  } finally { vi.useRealTimers() }
})


test('a second microphone turn waits for this participant’s active transcription and can retry after it completes', async () => {
  const f = createVoiceHandoverDemo({ language: 'en' })
  const answer = deferred<string>()
  const started = deferred()
  const transcribe = vi.fn(async () => { started.resolve(); return answer.promise })
  const app = createVoiceCallRoutes(f, f.redactor, { transcribe })
  const turn = () => app.request('/api/g/' + f.guestToken + '/cases/' + f.caseId + '/call/turn', { method: 'POST',
    headers: { 'content-type': 'audio/wav', 'x-turn-id': randomUUID() }, body: Uint8Array.of(1) })
  const first = turn()
  await started.promise
  expect((await turn()).status).toBe(429)
  expect(transcribe).toHaveBeenCalledTimes(1)
  answer.resolve('The tap is leaking.')
  expect((await first).status).toBe(200)
  expect((await turn()).status).toBe(200)
})

test('a guest grant revoked during local transcription cannot add a call turn', async () => {
  const f = createVoiceHandoverDemo({language:'en'})
  const ready = deferred(), answer = deferred<string>()
  const original = f.tokens.verifyGuestToken
  const verify = vi.fn(original)
  const app = createVoiceCallRoutes({...f,tokens:{...f.tokens,verifyGuestToken:verify}}, f.redactor, {
    transcribe: async () => { ready.resolve(); return answer.promise },
  })
  const seq = f.engine.world().seq
  const pending = app.request('/api/g/'+f.guestToken+'/cases/'+f.caseId+'/call/turn', {method:'POST',
    headers:{'content-type':'audio/wav','x-turn-id':randomUUID()},body:Uint8Array.of(1)})
  await ready.promise
  verify.mockReturnValue(undefined)
  answer.resolve('I would like a human.')
  expect((await pending).status).toBe(401)
  expect(f.engine.world().seq).toBe(seq)
})

test.each(['expired','handover','main transfer','changed reply'] as const)('a pending synthesized reply respects %s before returning audio', async change => {
  const f = fixture(), started = deferred(), rendered = deferred<Response>()
  f.upstream.mockImplementationOnce(async () => { started.resolve(); return rendered.promise })
  const pending = f.app.request(path)
  await started.promise
  if (change === 'expired') f.verify.mockReturnValue(false)
  else if (change === 'handover') f.getView.mockReturnValue({language:'de',handledBy:'team',messages:[f.reply]})
  else if (change === 'main transfer') f.getView.mockImplementation(() => ({language:'de',handledBy:'assistant',handedToMain:true,messages:[f.reply]}))
  else f.reply.text = 'Neue Auskunft.'
  rendered.resolve(new Response(Uint8Array.of(7),{headers:{'content-type':'audio/ogg'}}))
  const result = await pending
  expect(result.status).toBe(change === 'expired' ? 401 : 409)
  expect((await result.bytes()).length).toBe(0)
})


test('a long WAV keeps its render slot until the original audio ends', async () => {
  const f = fixture()
  const audio = new TransformStream<Uint8Array, Uint8Array>()
  f.upstream.mockResolvedValueOnce(new Response(audio.readable, { headers: { 'content-type': 'audio/wav' } }))
  const wav = path + '?format=wav'
  const first = await f.app.request(wav)
  const reader = first.body!.getReader()
  const writer = audio.writable.getWriter()
  const large = new Uint8Array(512 * 1024 + 1)
  await writer.write(large)
  expect((await reader.read()).value!.length).toBe(large.length)
  const another = f.app.request(wav)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(f.upstream).toHaveBeenCalledTimes(1)
  await writer.write(Uint8Array.of(2))
  expect((await reader.read()).value).toEqual(Uint8Array.of(2))
  await writer.close()
  expect(Array.from(await (await another).bytes())).toEqual([1, 2, 3])
  expect(f.upstream).toHaveBeenCalledTimes(2)
})
