import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseWav } from './audio'
import { SPEECH_TO_TEXT_PATH_SKILLS } from './constants'
import { GradiumError } from './errors'
import type { FfmpegRunner } from './ffmpeg'
import { createGradiumSpeechToText } from './stt'
import { fakeDeps, fakeOggOpus, ndjson, recordingLogger, scriptedFetch, toneWav } from './testing'

const KEY = randomBytes(32).toString('hex')
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0

const transcriptLines = [
  { type: 'ready', request_id: 'req_1', delay_in_frames: 16 },
  { type: 'text', text: 'Die', start_s: 1.5 },
  { type: 'end_text', stop_s: 1.7 },
  { type: 'text', text: 'Heizung', start_s: 1.8 },
  { type: 'end_text', stop_s: 2.3 },
  { type: 'text', text: 'ist kalt.', start_s: 2.4 },
  { type: 'end_text', stop_s: 3.0 },
  { type: 'end_of_stream' },
]

function noFfmpeg(): FfmpegRunner {
  return () => Promise.reject(new Error('ffmpeg must not run in this test'))
}

describe('Gradium file transcription', () => {
  it('posts a WhatsApp voice note unchanged with json_config, the key header and no redirect following', async () => {
    const { fetch, requests } = scriptedFetch([() => ndjson(transcriptLines)])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg: noFfmpeg() })
    const note = fakeOggOpus()

    const transcript = await stt.transcribe({ audio: note, mime: 'audio/ogg; codecs=opus', languageHint: 'de-DE' })

    expect(transcript.text).toBe('Die Heizung ist kalt.')
    expect(transcript.language).toBe('de')
    expect(transcript.durationSeconds).toBeCloseTo(3, 3)
    expect(requests).toHaveLength(1)
    const request = requests[0]
    expect(request?.method).toBe('POST')
    expect(request?.url.origin + request?.url.pathname).toBe('https://api.gradium.ai/api/speech/asr')
    expect(JSON.parse(request?.url.searchParams.get('json_config') ?? '{}')).toEqual({ language: 'de', delay_in_frames: 16 })
    expect(request?.headers['x-api-key']).toBe(KEY)
    expect(request?.headers['content-type']).toBe('audio/ogg')
    expect(request?.redirect).toBe('manual')
    expect(request?.url.toString()).not.toContain(KEY)
    expect(request?.body).toBe(note)
  })

  it('corrects timestamps by delay_in_frames x 80 ms', async () => {
    const { fetch } = scriptedFetch([() => ndjson(transcriptLines)])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg: noFfmpeg(), delayInFrames: 10 })
    const transcript = await stt.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg' })
    // delay 10 frames = 0.8 s
    expect(transcript.segments).toEqual([
      { text: 'Die', startSeconds: 0.7, stopSeconds: 0.9 },
      { text: 'Heizung', startSeconds: 1, stopSeconds: 1.5 },
      { text: 'ist kalt.', startSeconds: 1.6, stopSeconds: 2.2 },
    ])
  })

  it('sends "any" when no or an unsupported language is hinted', async () => {
    const { fetch, requests } = scriptedFetch([() => ndjson(transcriptLines), () => ndjson(transcriptLines)])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg: noFfmpeg() })
    const none = await stt.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg' })
    await stt.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg', languageHint: 'it' })
    expect(none.language).toBeUndefined()
    for (const request of requests) {
      expect(JSON.parse(request.url.searchParams.get('json_config') ?? '{}')).toMatchObject({ language: 'any' })
    }
  })

  it('posts a mono 16-bit WAV unchanged', async () => {
    const { fetch, requests } = scriptedFetch([() => ndjson(transcriptLines)])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg: noFfmpeg() })
    const wav = toneWav(16000, 0.5)
    const transcript = await stt.transcribe({ audio: wav, mime: 'audio/wav', languageHint: 'en' })
    expect(requests[0]?.headers['content-type']).toBe('audio/wav')
    expect(requests[0]?.body).toBe(wav)
    expect(transcript.durationSeconds).toBeCloseTo(0.5, 3)
  })

  it('wraps headerless PCM in a WAV header', async () => {
    const { fetch, requests } = scriptedFetch([() => ndjson(transcriptLines)])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg: noFfmpeg() })
    await stt.transcribe({ audio: new Uint8Array(32000), mime: 'audio/pcm;rate=16000' })
    const body = requests[0]?.body
    expect(body).toBeInstanceOf(Uint8Array)
    const info = body instanceof Uint8Array ? parseWav(body) : undefined
    expect(info?.sampleRate).toBe(16000)
    expect(info?.dataLength).toBe(32000)
  })

  it('uses the configurable path (Gradium skills scripts) instead of the documented one', async () => {
    const { fetch, requests } = scriptedFetch([() => ndjson(transcriptLines)])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), {
      fetch,
      ffmpeg: noFfmpeg(),
      speechToTextPath: SPEECH_TO_TEXT_PATH_SKILLS,
    })
    await stt.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg' })
    expect(requests[0]?.url.pathname).toBe('/api/post/speech/asr')
  })

  it('refuses to follow a redirect, so the key header never goes elsewhere', async () => {
    const { fetch, requests } = scriptedFetch([
      () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/api/post/speech/asr' } }),
    ])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg: noFfmpeg() })
    const failure = await stt.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg' }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(GradiumError)
    expect(failure).toMatchObject({ kind: 'redirect', status: 307, retryable: false })
    expect(requests).toHaveLength(1)
  })

  it('treats an opaque redirect (browser fetch) as a redirect too', async () => {
    const opaque = (): Response => {
      const response = new Response(null, { status: 200 })
      Object.defineProperty(response, 'type', { value: 'opaqueredirect' })
      return response
    }
    const { fetch } = scriptedFetch([opaque])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg: noFfmpeg() })
    await expect(stt.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg' })).rejects.toMatchObject({ kind: 'redirect' })
  })

  it('rejects oversized and empty recordings before anything is sent', async () => {
    const { fetch, requests } = scriptedFetch([])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg: noFfmpeg(), maxInputBytes: 1000 })
    await expect(stt.transcribe({ audio: new Uint8Array(1001), mime: 'audio/ogg' })).rejects.toMatchObject({ kind: 'too_large' })
    await expect(stt.transcribe({ audio: new Uint8Array(0), mime: 'audio/ogg' })).rejects.toMatchObject({ kind: 'invalid_input' })
    expect(requests).toHaveLength(0)
  })

  it('rejects a recording longer than the session limit before sending', async () => {
    const { fetch, requests } = scriptedFetch([])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg: noFfmpeg(), maxAudioSeconds: 2 })
    await expect(stt.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg' })).rejects.toMatchObject({ kind: 'too_large' })
    expect(requests).toHaveLength(0)
  })

  it('converts a video container with ffmpeg first, using an argument array and stdin', async () => {
    const calls: { args: readonly string[]; input: Uint8Array; timeoutMs: number }[] = []
    const ffmpeg: FfmpegRunner = (args, input, limits) => {
      calls.push({ args, input, timeoutMs: limits.timeoutMs })
      return Promise.resolve({ exitCode: 0, stdout: new Uint8Array(48000), stderr: '', timedOut: false, overflow: false })
    }
    const { fetch, requests } = scriptedFetch([() => ndjson(transcriptLines)])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg })
    // An MP4 whose index comes after the media data, as phones write it.
    const mp4 = new Uint8Array([0, 0, 0, 16, ...new TextEncoder().encode('ftypisom'), 0, 0, 0, 0, 0, 0, 0, 8, ...new TextEncoder().encode('mdat')])
    const transcript = await stt.transcribe({ audio: mp4, mime: 'video/mp4', languageHint: 'en' })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.input).toBe(mp4)
    expect(calls[0]?.timeoutMs).toBe(60_000)
    expect(calls[0]?.args).toContain('-map')
    expect(calls[0]?.args).toContain('cache:pipe:0')
    expect(calls[0]?.args.slice(-1)).toEqual(['pipe:1'])
    expect(requests[0]?.headers['content-type']).toBe('audio/wav')
    expect(transcript.durationSeconds).toBe(1)
  })

  it.skipIf(!hasFfmpeg)('converts a stereo WAV with the real ffmpeg into 24 kHz mono WAV', async () => {
    const logger = recordingLogger()
    const { fetch, requests } = scriptedFetch([() => ndjson(transcriptLines)])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(logger), { fetch })
    const stereo = toneWav(44100, 0.25, 2)
    const transcript = await stt.transcribe({ audio: stereo, mime: 'audio/wav', languageHint: 'de' })

    const body = requests[0]?.body
    const info = body instanceof Uint8Array ? parseWav(body) : undefined
    expect(info).toMatchObject({ format: 1, channels: 1, sampleRate: 24000, bitsPerSample: 16 })
    expect(info?.dataLength).toBeGreaterThan(24000 * 2 * 0.2)
    expect(transcript.durationSeconds).toBeGreaterThan(0.2)
    expect(transcript.durationSeconds).toBeLessThan(0.3)
    expect(logger.lines.some((line) => line.message === 'gradium.audio.converted')).toBe(true)
  })

  it.skipIf(!hasFfmpeg)('converts AAC in an MP4 with the index at the end (as phones write it) with the real ffmpeg', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gradium-test-'))
    try {
      const file = join(dir, 'clip.m4a')
      const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=0.6', '-c:a', 'aac', file])
      expect(made.status).toBe(0)
      const mp4 = new Uint8Array(readFileSync(file))
      const { fetch, requests } = scriptedFetch([() => ndjson(transcriptLines)])
      const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch })
      const transcript = await stt.transcribe({ audio: mp4, mime: 'audio/mp4' })
      const body = requests[0]?.body
      const info = body instanceof Uint8Array ? parseWav(body) : undefined
      expect(info).toMatchObject({ channels: 1, sampleRate: 24000 })
      expect(transcript.durationSeconds).toBeGreaterThan(0.5)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!hasFfmpeg)('reports garbage that ffmpeg cannot read as unsupported media', async () => {
    const { fetch, requests } = scriptedFetch([])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch })
    const garbage = new TextEncoder().encode('#EXTM3U\nhttp://169.254.169.254/latest\n')
    await expect(stt.transcribe({ audio: garbage, mime: 'audio/mpeg' })).rejects.toMatchObject({ kind: 'unsupported_media' })
    expect(requests).toHaveLength(0)
  })
})

describe('Gradium transcription error mapping', () => {
  const cases: { name: string; response: () => Response; kind: string; retryable: boolean }[] = [
    {
      name: 'a revoked key (HTTP 500 plain text, code 1008)',
      response: () => new Response(`error from server 1008: API key ${KEY} is revoked or expired`, { status: 500 }),
      kind: 'auth',
      retryable: false,
    },
    {
      name: 'a missing key (HTTP 401 JSON)',
      response: () => new Response('{"detail":"No authentication provided."}', { status: 401 }),
      kind: 'auth',
      retryable: false,
    },
    {
      name: 'an unsupported content type from the proxy',
      response: () => new Response("unsupported content type for SST 'audio/mpeg'", { status: 500 }),
      kind: 'unsupported_media',
      retryable: false,
    },
    { name: 'rate limiting', response: () => new Response('slow down', { status: 429 }), kind: 'rate_limited', retryable: true },
    {
      name: 'an internal error (code 1011)',
      response: () => new Response('error from server 1011: boom', { status: 500 }),
      kind: 'server',
      retryable: true,
    },
    { name: 'a credit limit', response: () => new Response('out of credits', { status: 402 }), kind: 'quota', retryable: false },
  ]

  for (const testCase of cases) {
    it(`maps ${testCase.name}`, async () => {
      const { fetch } = scriptedFetch([testCase.response])
      const logger = recordingLogger()
      const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(logger), { fetch, ffmpeg: noFfmpeg() })
      const failure = await stt.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg' }).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(GradiumError)
      expect(failure).toMatchObject({ kind: testCase.kind, retryable: testCase.retryable })
      const error = failure instanceof GradiumError ? failure : undefined
      expect(error?.message).not.toContain(KEY)
      expect(error?.providerMessage ?? '').not.toContain(KEY)
      expect(JSON.stringify(logger.lines)).not.toContain(KEY)
    })
  }

  it('maps an error line inside the NDJSON stream', async () => {
    const { fetch } = scriptedFetch([() => ndjson([{ type: 'text', text: 'Hallo', start_s: 1 }, { type: 'error', message: 'worker crashed', code: 1011 }])])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg: noFfmpeg() })
    await expect(stt.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg' })).rejects.toMatchObject({ kind: 'server', code: 1011 })
  })

  it('maps a network failure and a timeout', async () => {
    const network = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), {
      fetch: () => Promise.reject(new TypeError('fetch failed')),
      ffmpeg: noFfmpeg(),
    })
    await expect(network.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg' })).rejects.toMatchObject({ kind: 'network', retryable: true })
    const timeout = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), {
      fetch: () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
      ffmpeg: noFfmpeg(),
    })
    await expect(timeout.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg' })).rejects.toMatchObject({ kind: 'timeout' })
  })

  it('rejects an answer in an unknown format', async () => {
    const { fetch } = scriptedFetch([() => ndjson([{ type: 'surprise' }, 'not json'])])
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { fetch, ffmpeg: noFfmpeg() })
    await expect(stt.transcribe({ audio: fakeOggOpus(), mime: 'audio/ogg' })).rejects.toMatchObject({ kind: 'bad_response' })
  })

  it('refuses an empty key and a non-https base URL at creation', () => {
    expect(() => createGradiumSpeechToText({ apiKey: '  ' }, fakeDeps())).toThrow(GradiumError)
    expect(() => createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { baseUrl: 'http://api.gradium.ai/api' })).toThrow(/https/)
    expect(() => createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { speechToTextPath: '/../x?y' })).toThrow(GradiumError)
  })
})
