import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { toPcm24k } from './guest-audio'
import { speechLanguage, spokenWords, transcribeGuestLocally } from './local-stt'
import { createLocalSpeechToText } from './offline-stt'
import { heldOutDfa, publicEvaluationAudio } from '../voice-emotion/test-support'
import { expect, test, vi } from 'vitest'
import type { RedactedText } from '../../core/contracts/security'
import { createGradiumSpeechToText, createGradiumTextToSpeech, streamGradiumReply } from './guest-speech'

const config = { apiKey: 'test-key' }
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
const text = 'Der Hausdienst ist unterwegs.' as RedactedText

function bytes(data: number[], type: string) {
  return new Response(Uint8Array.from(data), { headers: { 'content-type': type } })
}

test('starts a guest reply without waiting for completion and cancels upstream on interruption', async () => {
  const abort = new AbortController()
  const cancel = vi.fn()
  const source = new ReadableStream<Uint8Array>({
    start(sink) { sink.enqueue(Uint8Array.of(79, 103, 103, 83)) },
    cancel,
  })
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    new Response(source, { headers: { 'content-type': 'audio/ogg; codecs=opus' } }),
  )
  const stream = await streamGradiumReply(config, { fetch, logger }, { text, language: 'de-DE', signal: abort.signal })
  const [url, request] = fetch.mock.calls[0]
  expect(String(url)).toBe('https://eu.api.gradium.ai/api/speech/tts')
  expect(request?.headers).toMatchObject({ 'x-api-key': config.apiKey })
  expect(JSON.parse(String(request?.body))).toMatchObject({
    text, model_name: 'default', output_format: 'opus', only_audio: true, voice_id: 'p6Uutkyi3j2iNAUu',
    json_config: JSON.stringify({ rewrite_rules: 'de' }),
  })
  const reader = stream.getReader()
  expect((await reader.read()).value).toEqual(Uint8Array.of(79, 103, 103, 83))
  const pending = reader.read()
  abort.abort()
  await expect(pending).rejects.toThrow('interrupted')
  expect(cancel).toHaveBeenCalledOnce()
})

test('supports the browser WAV fallback and the configured brand voice', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(bytes([1, 2, 3], 'audio/wav'))
  const stream = await streamGradiumReply({ ...config, voiceId: 'brand' }, { fetch, logger }, {
    text, language: 'en-US', format: 'wav',
  })
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ voice_id: 'brand', output_format: 'wav' })
  expect(await new Response(stream).bytes()).toEqual(Uint8Array.of(1, 2, 3))
})

test('delivers whole PCM samples when an HTTP chunk ends halfway through a sample', async () => {
  const source = new ReadableStream<Uint8Array>({
    start(sink) {
      sink.enqueue(Uint8Array.of(1, 2, 3))
      sink.enqueue(Uint8Array.of(4, 5, 6))
      sink.close()
    },
  })
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(source, { headers: { 'content-type': 'audio/pcm' } }))
  const onChunk = vi.fn()
  await createGradiumTextToSpeech(config, { fetch, logger }).stream!({ text, language: 'en-GB' }, onChunk)
  expect(onChunk.mock.calls.map(([audio, sampleRate]) => [Array.from(audio), sampleRate])).toEqual([
    [[1, 2], 24_000], [[3, 4, 5, 6], 24_000],
  ])
  expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).voice_id).toBe('EfuzJVuTmw_mA7PC')
})

test('keeps upstream errors and unexpected data out of the audio response', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response('private provider detail', { status: 401 }))
    .mockResolvedValueOnce(new Response('private provider detail', { headers: { 'content-type': 'text/plain' } }))
    .mockResolvedValueOnce(new Response(null, { headers: { 'content-type': 'audio/wav' } }))
  const client = createGradiumTextToSpeech(config, { fetch, logger })
  for (let i = 0; i < 3; i++) {
    await expect(client.synthesize({ text, language: 'de' })).rejects.toThrow('Speech provider rejected the request')
  }
})

test('parses ASR segments once, including an unterminated last line, and rejects mid-stream failure', async () => {
  const ndjson = (body: string) => new Response(body, { headers: { 'content-type': 'application/x-ndjson' } })
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(ndjson('{"type":"text","text":"Kein"}\n{"type":"end_text","text":"Kein"}\n{"type":"text","text":"Wasser."}'))
    .mockResolvedValueOnce(ndjson('{"type":"error","message":"private provider detail"}'))
    .mockResolvedValueOnce(ndjson('not valid json'))
  const input = { audio: new Uint8Array(48_000), mime: 'audio/pcm', languageHint: 'de-DE' }
  const clearedPcmSha256 = [createHash('sha256').update(input.audio).digest('hex')]
  const client = createGradiumSpeechToText(config, { fetch, logger }, { clearedPcmSha256 })
  await expect(client.transcribe(input)).resolves.toEqual({ text: 'Kein Wasser.', durationSeconds: 1 })
  const [target, request] = fetch.mock.calls[0]
  const url = new URL(String(target))
  expect(url.origin + url.pathname).toBe('https://eu.api.gradium.ai/api/speech/asr')
  expect(JSON.parse(url.searchParams.get('json_config')!)).toEqual({ language: 'de' })
  expect(request?.headers).toMatchObject({ 'content-type': 'audio/pcm' })
  await expect(client.transcribe(input)).rejects.toThrow('invalid transcript')
  await expect(client.transcribe(input)).rejects.toThrow('invalid transcript')
})

test('rejects unsupported or empty recordings before requesting transcription', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
  const client = createGradiumSpeechToText(config, { fetch, logger }, { clearedPcmSha256: ['fixture'] })
  await expect(client.transcribe({ audio: new Uint8Array(), mime: 'audio/wav' })).rejects.toThrow('size')
  await expect(client.transcribe({ audio: Uint8Array.of(1, 2), mime: 'text/plain' })).rejects.toThrow('format')
  expect(fetch).not.toHaveBeenCalled()
})

test.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0)('decodes a browser Opus WebM recording and strips container metadata locally', async () => {
  const audio = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.25',
    '-metadata', 'title=SYNTHETIC_PRIVATE_METADATA', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'])
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{"type":"end_of_stream"}', {
    headers: { 'content-type': 'application/x-ndjson' },
  }))
  const clearedPcmSha256 = [createHash('sha256').update(await toPcm24k(audio, 'audio/webm')).digest('hex')]
  const client = createGradiumSpeechToText(config, { fetch, logger }, { clearedPcmSha256 })
  const result = await client.transcribe({ audio, mime: 'audio/webm;codecs=opus' })
  expect(result.durationSeconds).toBeCloseTo(0.25, 2)
  const sent = fetch.mock.calls[0][1]?.body as Buffer
  expect(Buffer.from(sent).includes('SYNTHETIC_PRIVATE_METADATA')).toBe(false)
})


test('arbitrary recordings, tampered fixtures and caller-supplied approval cannot leave the server', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
  const approved = [createHash('sha256').update(Uint8Array.of(5, 0)).digest('hex')]
  const input = { audio: Uint8Array.of(1, 0), mime: 'audio/pcm', approved: true, clearedPcmSha256: approved }
  vi.stubEnv('LOCAL_WHISPER_MODEL', '')
  try {
    for (const policy of [{}, { clearedPcmSha256: approved }]) {
      const adapter = createGradiumSpeechToText(config, { fetch, logger }, policy)
      await expect(adapter.transcribe(input)).rejects.toThrow('Local speech transcription is unavailable')
    }
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
  }
})

test('a local transcriber receives private PCM on stdin, without a network request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arbio-stt-'))
  const fetch = vi.fn<typeof globalThis.fetch>()
  try {
    const executable = join(dir, 'whisper-cli')
    await writeFile(executable, [
      '#!/usr/bin/env node',
      "const args = process.argv.slice(2); if (args.includes('-otxt') || args[args.indexOf('-of') + 1] !== 'speech' || args[args.indexOf('-f') + 1] !== '-' || !args.includes('-nt')) process.exit(1);",
      "const chunks = []; process.stdin.on('data', c => chunks.push(c));",
      "process.stdin.on('end', () => { const b = Buffer.concat(chunks); if (b.toString('ascii',0,4) !== 'RIFF' || b.readUInt32LE(24) !== 24000 || b.length !== 48) process.exit(1); console.log('Privater Test.'); });",
    ].join('\n'), { mode: 0o700 })
    const local = { executable, modelPath: join(dir, 'fixture.bin') }
    const adapter = createGradiumSpeechToText(config, { fetch, logger }, { local })
    const transcript = await adapter.transcribe({ audio: Uint8Array.of(1, 2, 3, 4), mime: 'audio/pcm' })
    expect(transcript.text).toBe('Privater Test.')
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('local guest recognition reads detected language from diagnostics and uses stdout only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arbio-stt-language-'))
  try {
    const executable = join(dir, 'whisper-cli')
    await writeFile(executable, [
      '#!/usr/bin/env node',
      "const a = process.argv.slice(2); if (a[a.indexOf('-l') + 1] !== 'auto' || a[a.indexOf('-of') + 1] !== 'speech' || ['-otxt', '-np'].some(f => a.includes(f))) process.exit(1);",
      "process.stdin.resume(); process.stdin.on('end', () => { console.error('whisper_full_with_state: auto-detected language: de (p = 0.992000)'); console.log('Privater Test.'); });",
    ].join('\n'), { mode: 0o700 })
    const result = await transcribeGuestLocally({ executable, modelPath: join(dir, 'fixture.bin') }, Buffer.alloc(4))
    expect(result).toEqual({ text: 'Privater Test.', detectedLanguage: { language: 'de', confidence: 0.992 } })
    expect(speechLanguage('en', result.detectedLanguage)).toBe('de')
    expect(speechLanguage('de', { language: 'fr', confidence: 0.98 })).toBe('fr')
    expect(speechLanguage('de', { language: 'fr', confidence: 0.3 })).toBe('de')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('drops recognized no-speech markers and keeps the surrounding words separate', () => {
  expect(spokenWords('[BLANK_AUDIO] (Musik) <|nospeech|> [noise] ...')).toBe('')
  expect(spokenWords('[MUSIC PLAYING] (dog barking) [Lachen] [INAUDIBLE]')).toBe('')
  expect(spokenWords('Help[noise]please.')).toBe('Help please.')
  expect(spokenWords('The sign reads [AUDIO].')).toBe('The sign reads [AUDIO].')
})

test('retries in the booking language after a weak contradictory language estimate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'arbio-stt-fallback-'))
  try {
    const executable = join(dir, 'whisper-cli')
    await writeFile(executable, [
      '#!/usr/bin/env node',
      "const a = process.argv.slice(2), lang = a[a.indexOf('-l') + 1]; process.stdin.resume();",
      "process.stdin.on('end', () => { if (lang === 'auto') { console.error('whisper_full_with_state: auto-detected language: nl (p = 0.41)'); console.log('Niet.'); } else if (lang === 'de') console.log('Bitte ruft mich an.'); else process.exit(1); });",
    ].join('\n'), { mode: 0o700 })
    const result = await transcribeGuestLocally({ executable, modelPath: join(dir, 'fixture.bin') }, Buffer.alloc(4), { languageHint: 'de-DE' })
    expect(result).toEqual({ text: 'Bitte ruft mich an.', detectedLanguage: { language: 'nl', confidence: 0.41 } })
    const failedRetry = await transcribeGuestLocally({ executable, modelPath: join(dir, 'fixture.bin') }, Buffer.alloc(4), { languageHint: 'en' })
    expect(failedRetry).toEqual({ text: 'Niet.', detectedLanguage: { language: 'nl', confidence: 0.41 } })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

const installedWhisperModel = process.env.LOCAL_WHISPER_MODEL?.trim()
test.skipIf(!installedWhisperModel || !publicEvaluationAudio)(
  'real whisper.cpp returns spoken words from stdin through the case adapter',
  async () => {
    const config = { modelPath: installedWhisperModel!, executable: process.env.LOCAL_WHISPER_BIN?.trim() }
    const adapter = createLocalSpeechToText(config, { logger })
    const result = await adapter.transcribe({ audio: heldOutDfa('NEU', 24_000), mime: 'audio/wav', languageHint: 'en', detectLanguage: true })
    expect(spokenWords(result.text)).toMatch(/forget|jacket/i)
    expect(result.detectedLanguage?.language).toBe('en')
  },
  90_000,
)
