import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { encodeWav, parseWav, toBase64 } from './audio'
import { DEFAULT_VOICES } from './constants'
import { GradiumError } from './errors'
import { splitForSpeech } from './text'
import { createGradiumTextToSpeech } from './tts'
import { fakeDeps, ndjson, recordingLogger, scriptedFetch, tonePcm } from './testing'

const KEY = randomBytes(32).toString('hex')

function pcmResponse(bytes = tonePcm(24000, 0.1)): () => Response {
  return () => new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': 'audio/pcm' } })
}

function bodyOf(body: Uint8Array | string | undefined): Record<string, unknown> {
  return typeof body === 'string' ? (JSON.parse(body) as Record<string, unknown>) : {}
}

const SENTENCE_DE = 'Der Techniker kommt heute zwischen 14 und 16 Uhr, bitte lassen Sie die Tür zum Bad offen. '

describe('Gradium synthesis', () => {
  it('posts the documented JSON body with the German default voice and returns a WAV', async () => {
    const { fetch, requests } = scriptedFetch([pcmResponse()])
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(), { fetch })
    const result = await tts.synthesize({ text: 'Guten Tag.', language: 'de-DE' })

    expect(requests).toHaveLength(1)
    const request = requests[0]
    expect(request?.url.toString()).toBe('https://api.gradium.ai/api/speech/tts')
    expect(request?.headers['x-api-key']).toBe(KEY)
    expect(request?.headers['content-type']).toBe('application/json')
    expect(request?.redirect).toBe('manual')
    expect(bodyOf(request?.body)).toEqual({ text: 'Guten Tag.', voice_id: DEFAULT_VOICES.de, output_format: 'pcm_24000', only_audio: true })
    expect(result.mime).toBe('audio/wav')
    expect(parseWav(result.audio)).toMatchObject({ format: 1, channels: 1, sampleRate: 24000, bitsPerSample: 16, dataLength: 4800 })
  })

  it('uses the English default voice for English and other languages, with reading rules for the latter', async () => {
    const { fetch, requests } = scriptedFetch([pcmResponse(), pcmResponse()])
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(), { fetch })
    await tts.synthesize({ text: 'Hello.', language: 'en' })
    await tts.synthesize({ text: 'Bonjour.', language: 'fr' })
    expect(bodyOf(requests[0]?.body)).toMatchObject({ voice_id: DEFAULT_VOICES.en })
    expect(bodyOf(requests[0]?.body).json_config).toBeUndefined()
    expect(bodyOf(requests[1]?.body)).toMatchObject({ voice_id: DEFAULT_VOICES.en, json_config: '{"rewrite_rules":"fr"}' })
  })

  it('prefers the voice of the call over the configured one over the default', async () => {
    const { fetch, requests } = scriptedFetch([pcmResponse(), pcmResponse()])
    const tts = createGradiumTextToSpeech({ apiKey: KEY, voiceId: 'configured_voice' }, fakeDeps(), { fetch })
    await tts.synthesize({ text: 'Hallo.', language: 'de' })
    await tts.synthesize({ text: 'Hallo.', language: 'de', voiceId: 'call_voice' })
    expect(bodyOf(requests[0]?.body)).toMatchObject({ voice_id: 'configured_voice' })
    expect(bodyOf(requests[1]?.body)).toMatchObject({ voice_id: 'call_voice' })
  })

  it('unwraps a WAV answer', async () => {
    const wav = encodeWav(tonePcm(24000, 0.05), 24000)
    const { fetch } = scriptedFetch([() => new Response(new Uint8Array(wav), { headers: { 'content-type': 'audio/wav' } })])
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(), { fetch })
    const result = await tts.synthesize({ text: 'Kurz.', language: 'de' })
    expect(parseWav(result.audio)?.dataLength).toBe(2400)
  })

  it('splits a text above the per-session limit at sentence ends, one request after the other, and joins the audio', async () => {
    const text = SENTENCE_DE.repeat(40).trim()
    const pieces = splitForSpeech(text, 1500)
    expect(pieces.length).toBeGreaterThan(1)
    const { fetch, requests } = scriptedFetch(pieces.map(() => pcmResponse(tonePcm(24000, 0.1))))
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(), { fetch })
    const result = await tts.synthesize({ text, language: 'de' })

    expect(requests).toHaveLength(pieces.length)
    for (const request of requests) {
      const piece = String(bodyOf(request.body).text)
      expect(piece.length).toBeLessThanOrEqual(1500)
      expect(piece.endsWith('offen.')).toBe(true)
      expect(piece.startsWith('Der Techniker')).toBe(true)
    }
    expect(requests.map((request) => String(bodyOf(request.body).text)).join(' ')).toBe(text)
    expect(parseWav(result.audio)?.dataLength).toBe(4800 * pieces.length)
  })

  it('refuses empty and overlong texts before anything is sent', async () => {
    const { fetch, requests } = scriptedFetch([])
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(), { fetch, maxTotalChars: 100 })
    await expect(tts.synthesize({ text: '   ', language: 'de' })).rejects.toMatchObject({ kind: 'invalid_input' })
    await expect(tts.synthesize({ text: 'x'.repeat(101), language: 'de' })).rejects.toMatchObject({ kind: 'too_large' })
    expect(requests).toHaveLength(0)
  })

  it('maps the free-plan session limit and a JSON answer instead of audio', async () => {
    const { fetch } = scriptedFetch([
      () => new Response('error from server 1008: Session is too long, please upgrade your plan.', { status: 500 }),
      () => new Response('{"type":"error"}', { headers: { 'content-type': 'application/json' } }),
    ])
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(), { fetch })
    await expect(tts.synthesize({ text: 'Hallo.', language: 'de' })).rejects.toMatchObject({ kind: 'quota', code: 1008 })
    await expect(tts.synthesize({ text: 'Hallo.', language: 'de' })).rejects.toMatchObject({ kind: 'bad_response' })
  })

  it('refuses a redirect and never logs the key or the text', async () => {
    const logger = recordingLogger()
    const { fetch, requests } = scriptedFetch([() => new Response(null, { status: 301, headers: { location: 'https://x.example/' } })])
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(logger), { fetch })
    const failure = await tts.synthesize({ text: 'Ihr Code ist geheim.', language: 'de' }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(GradiumError)
    expect(failure).toMatchObject({ kind: 'redirect' })
    expect(requests).toHaveLength(1)
    const logged = JSON.stringify(logger.lines)
    expect(logged).not.toContain(KEY)
    expect(logged).not.toContain('geheim')
  })
})

describe('Gradium streamed synthesis', () => {
  it('reads the JSON stream (only_audio false) and hands over whole samples with the sample rate', async () => {
    const audio = tonePcm(24000, 0.02)
    const { fetch, requests } = scriptedFetch([
      () =>
        ndjson([
          { type: 'ready', request_id: 'r', sample_rate: 24000 },
          // An odd split: the dangling byte is carried into the next chunk.
          { type: 'audio', audio: toBase64(audio.subarray(0, 101)) },
          { type: 'text', text: 'Hallo', start_s: 0 },
          { type: 'audio', audio: toBase64(audio.subarray(101)) },
          { type: 'end_of_stream' },
        ]),
    ])
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(), { fetch })
    const chunks: { bytes: number; rate: number }[] = []
    const stream = tts.stream
    if (stream === undefined) throw new Error('stream missing')
    await stream({ text: 'Hallo.', language: 'de' }, (pcm, rate) => chunks.push({ bytes: pcm.byteLength, rate }))
    expect(bodyOf(requests[0]?.body)).toMatchObject({ only_audio: false, output_format: 'pcm_24000' })
    expect(chunks).toEqual([
      { bytes: 100, rate: 24000 },
      { bytes: audio.byteLength - 100, rate: 24000 },
    ])
  })

  it('streams a long text as several requests in order', async () => {
    const text = SENTENCE_DE.repeat(40).trim()
    const count = splitForSpeech(text, 1500).length
    const { fetch, requests } = scriptedFetch(
      Array.from({ length: count }, (_, index) => () => ndjson([{ type: 'audio', audio: toBase64(new Uint8Array(2 * (index + 1))) }])),
    )
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(), { fetch })
    const sizes: number[] = []
    await tts.stream?.({ text, language: 'de' }, (pcm) => sizes.push(pcm.byteLength))
    expect(requests).toHaveLength(count)
    expect(sizes).toEqual(Array.from({ length: count }, (_, index) => 2 * (index + 1)))
  })

  it('maps an error line in the stream', async () => {
    const { fetch } = scriptedFetch([() => ndjson([{ type: 'error', message: 'Session is too long, please upgrade your plan.', code: 1008 }])])
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(), { fetch })
    await expect(tts.stream?.({ text: 'Hallo.', language: 'de' }, () => undefined)).rejects.toMatchObject({ kind: 'quota' })
  })

  it('passes an error thrown by the chunk handler through untouched', async () => {
    const { fetch } = scriptedFetch([() => ndjson([{ type: 'audio', audio: toBase64(new Uint8Array(4)) }])])
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(), { fetch })
    const own = new Error('player closed')
    await expect(
      tts.stream?.({ text: 'Hallo.', language: 'de' }, () => {
        throw own
      }),
    ).rejects.toBe(own)
  })

  it('treats a stream without audio as a bad response', async () => {
    const { fetch } = scriptedFetch([() => ndjson([{ type: 'ready' }, { type: 'end_of_stream' }])])
    const tts = createGradiumTextToSpeech({ apiKey: KEY }, fakeDeps(), { fetch })
    await expect(tts.stream?.({ text: 'Hallo.', language: 'de' }, () => undefined)).rejects.toMatchObject({ kind: 'bad_response' })
  })
})

describe('splitForSpeech', () => {
  it('returns a short text unchanged and nothing for blank text', () => {
    expect(splitForSpeech('  Hallo Welt.  ', 1500)).toEqual(['Hallo Welt.'])
    expect(splitForSpeech('   ', 1500)).toEqual([])
  })

  it('cuts at the last sentence end that fits', () => {
    expect(splitForSpeech('Erster Satz hier. Zweiter Satz hier. Dritter Satz.', 40)).toEqual(['Erster Satz hier. Zweiter Satz hier.', 'Dritter Satz.'])
  })

  it('does not cut after abbreviations, ordinals or numbers', () => {
    const text = 'Bitte bringen Sie z. B. Ersatzteile mit, am 3. Dezember ca. 10 Uhr inkl. Anfahrt. Danke schön.'
    const pieces = splitForSpeech(text, 90)
    expect(pieces).toEqual(['Bitte bringen Sie z. B. Ersatzteile mit, am 3. Dezember ca. 10 Uhr inkl. Anfahrt.', 'Danke schön.'])
  })

  it('falls back to clauses, then words, then a hard cut', () => {
    expect(splitForSpeech('eins zwei drei, vier fünf sechs sieben acht neun', 20)).toEqual(['eins zwei drei,', 'vier fünf sechs', 'sieben acht neun'])
    expect(splitForSpeech('a'.repeat(40), 16)).toEqual(['a'.repeat(16), 'a'.repeat(16), 'a'.repeat(8)])
  })

  it('keeps control tags in one piece', () => {
    const pieces = splitForSpeech('Bitte warten <break time="1.5s" /> und dann weiter sprechen', 30)
    expect(pieces.some((piece) => piece.includes('<break time="1.5s" />'))).toBe(true)
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(30)
  })

  it('never produces a piece above the limit and never loses text', () => {
    const text = 'Ja! Nein? Vielleicht… "Gut." (Sicher.) Ende. '.repeat(30)
    const pieces = splitForSpeech(text, 50)
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(50)
    expect(pieces.join(' ').replace(/\s+/g, ' ')).toBe(text.trim().replace(/\s+/g, ' '))
  })
})
