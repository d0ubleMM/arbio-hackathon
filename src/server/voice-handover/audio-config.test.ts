import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { encodeWav } from '../../adapters/gradium/audio'
import { LocalCallSpeechUnavailable, localCallTranscriber, configuredCallTranscriber, callIce } from './audio-config'
import { createVoiceCallRoutes } from './routes'
import { createVoiceHandoverDemo } from './demo-engine'

it('offers local transcription only with a readable model and both configured executables', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-call-audio-'))
  const modelPath = join(dir, 'model')
  const binary = join(dir, 'custom-whisper')
  try {
    vi.stubEnv('PATH', dir)
    const config = { modelPath, executable: binary }
    writeFileSync(modelPath, 'test model')
    expect(localCallTranscriber(config)).toBeUndefined()
    writeFileSync(binary, '', { mode: 0o700 })
    expect(localCallTranscriber(config)).toBeUndefined()
    writeFileSync(join(dir, 'ffmpeg'), '', { mode: 0o700 })
    expect(localCallTranscriber(config)).toBeTypeOf('function')
    vi.stubEnv('LOCAL_WHISPER_MODEL', modelPath)
    vi.stubEnv('LOCAL_WHISPER_BIN', '   ')
    writeFileSync(join(dir, 'whisper-cli'), '', { mode: 0o700 })
    expect(localCallTranscriber()).toBeTypeOf('function')
    rmSync(modelPath)
    expect(localCallTranscriber(config)).toBeUndefined()
  } finally {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps credentials out of unavailable call transports', () => {
  expect(callIce({ PILOT_TURN_SECRET: 'test' })).toBeUndefined()
  expect(callIce({ PILOT_TURN_URLS: 'stun:example.test', PILOT_TURN_SECRET: 'test' })).toBeUndefined()
  expect(callIce({ PILOT_TURN_URLS: 'turn:example.test', PILOT_TURN_SECRET: ' test ' })).toEqual({
    urls: ['turn:example.test'], secret: 'test',
  })
})

it('describes dictation and team audio independently on both guest and staff routes', async () => {
  const f = createVoiceHandoverDemo({ language: 'en' })
  const guest = '/api/g/' + f.guestToken + '/cases/' + f.caseId + '/call'
  const staff = '/api/staff/cases/' + f.caseId + '/call'
  const staffHeaders = { cookie: 'arbio_staff=' + f.staffSession }
  type Options = NonNullable<Parameters<typeof createVoiceCallRoutes>[2]>
  const options: Array<[Options, boolean, string | null]> = [
    [{ transcribe: null }, false, null],
    [{ transcribe: async () => '' }, true, null],
    [{ transcribe: null, audioTransport: 'direct' }, false, 'direct'],
    [{ transcribe: null, ice: { urls: ['turn:relay.test'], secret: 'test' } }, false, 'turn'],
    [{ transcribe: async () => '', audioTransport: 'https', captureAllowed: () => false }, false, 'https'],
    [{ transcribe: async () => '', audioTransport: 'https', captureAllowed: () => true }, true, 'https'],
  ]
  for (const [opts, transcription, transport] of options) {
    const app = createVoiceCallRoutes(f, f.redactor, opts)
    for (const response of [await app.request(guest), await app.request(staff, { headers: staffHeaders })]) {
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ audio: { transcription, transport } })
    }
  }
  const textOnly = createVoiceCallRoutes(f, f.redactor, { transcribe: null })
  expect((await textOnly.request(guest + '/turn', {method: 'POST', headers: {
    'content-type': 'audio/wav', 'x-turn-id': randomUUID(),
  }, body: Uint8Array.of(0)})).status).toBe(503)
  expect((await textOnly.request(guest + '/turn', {method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({ key: randomUUID(), text: 'I would like to speak with a person.' })})).status).toBe(200)
})

it('issues usable relay credentials when the case clock is replaying an old stay', async () => {
  const f = createVoiceHandoverDemo({ language: 'en' })
  const app = createVoiceCallRoutes({ ...f, clock: { now: () => new Date('2000-01-01T00:00:00Z') } }, f.redactor, {
    transcribe: null, ice: { urls: ['turn:localhost'], secret: randomUUID() },
  })
  const guest = '/api/g/' + f.guestToken + '/cases/' + f.caseId + '/call'
  const earliest = Math.floor(Date.now() / 1000) + 3600
  const response = await app.request(guest + '/turn', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: randomUUID(), text: 'Can I speak with a person?' }) })
  expect(response.status).toBe(200)
  const state = await (await app.request(guest)).json() as { phase: string; callId: string; iceServers: { username: string }[] }
  expect(state.phase).toBe('waiting')
  const [expires, role, callId] = state.iceServers[0].username.split(':')
  expect(role).toBe('guest')
  expect(callId).toBe(state.callId)
  expect(Number(expires)).toBeGreaterThanOrEqual(earliest)
  expect(Number(expires)).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3600)
})

it('uses Gradium only for attributed staff speech when local Whisper is unavailable', async () => {
  const fetchMock = vi.fn<typeof fetch>(async () =>
    new Response(
      `${JSON.stringify({ type: 'text', text: 'Heizung', start_s: 0.1 })}\n${JSON.stringify({ type: 'text', text: 'kalt', start_s: 0.4 })}\n`,
      { status: 200, headers: { 'content-type': 'application/x-ndjson' } },
    ),
  )
  const logger = { info() {}, warn() {}, error() {} }
  const transcribe = configuredCallTranscriber(
    { gradium: { apiKey: 'test-gradium-key' }, localWhisper: { modelPath: '/missing-test-whisper-model' } },
    { logger, fetch: fetchMock },
  )
  expect(transcribe).toBeTypeOf('function')
  const wav = encodeWav(new Uint8Array(24_000 * 2), 24_000)
  await expect(transcribe!(wav, 'audio/wav', 'de')).rejects.toBeInstanceOf(LocalCallSpeechUnavailable)
  await expect(transcribe!(wav, 'audio/wav', 'de', { role: 'guest' })).rejects.toBeInstanceOf(LocalCallSpeechUnavailable)
  expect(fetchMock).not.toHaveBeenCalled()
  const text = await transcribe!(wav, 'audio/wav', 'de', { role: 'staff' })
  expect(text).toBe('Heizung kalt')
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const [url, init] = fetchMock.mock.calls[0]!
  expect(String(url)).toContain('/speech/asr')
  expect(new Headers(init?.headers).get('x-api-key')).toBe('test-gradium-key')
})
