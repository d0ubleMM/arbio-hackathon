import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { localCallTranscriber, callIce } from './audio-config'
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
