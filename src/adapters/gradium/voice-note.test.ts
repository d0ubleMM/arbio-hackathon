import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { parseOggOpus, sniffContainer } from './audio'
import { createFfmpegRunner, type FfmpegRunner } from './ffmpeg'
import { createLocalSpeechToText, type LocalTranscriber } from './offline-stt'
import { fakeDeps, fakeOggOpus, tonePcm, toneWav } from './testing'
import { toVoiceNote } from './voice-note'

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0
const hasOpus = hasFfmpeg && /libopus/.test(spawnSync('ffmpeg', ['-hide_banner', '-encoders']).stdout.toString())

describe('toVoiceNote', () => {
  it.skipIf(!hasOpus)('turns synthesised WAV into mono Ogg/Opus with the real ffmpeg', async () => {
    const note = await toVoiceNote({ audio: toneWav(24000, 1), mime: 'audio/wav' })
    expect(note.mime).toBe('audio/ogg')
    expect(sniffContainer(note.audio)).toBe('ogg')
    const info = parseOggOpus(note.audio)
    expect(info).toMatchObject({ channels: 1, mappingFamily: 0 })
    expect(note.durationSeconds).toBeGreaterThan(0.9)
    expect(note.durationSeconds).toBeLessThan(1.1)
    expect(note.audio.byteLength).toBeLessThan(toneWav(24000, 1).byteLength / 4)
  })

  it.skipIf(!hasOpus)('accepts headerless PCM with a declared rate', async () => {
    const note = await toVoiceNote({ audio: tonePcm(16000, 0.5), mime: 'audio/pcm;rate=16000' })
    expect(note.durationSeconds).toBeGreaterThan(0.4)
    expect(note.durationSeconds).toBeLessThan(0.6)
  })

  it('returns a mono Ogg/Opus input unchanged without running ffmpeg', async () => {
    const input = fakeOggOpus()
    const ffmpeg: FfmpegRunner = () => Promise.reject(new Error('must not run'))
    const note = await toVoiceNote(input, { ffmpeg })
    expect(note.audio).toBe(input)
    expect(note.durationSeconds).toBe(3)
  })

  it('runs ffmpeg with an argument array, stdin to stdout, the 60 s limit and libopus', async () => {
    const calls: { args: readonly string[]; timeoutMs: number }[] = []
    const ffmpeg: FfmpegRunner = (args, _input, limits) => {
      calls.push({ args, timeoutMs: limits.timeoutMs })
      return Promise.resolve({ exitCode: 0, stdout: fakeOggOpus(), stderr: '', timedOut: false, overflow: false })
    }
    await toVoiceNote(toneWav(24000, 0.1), { ffmpeg })
    expect(calls[0]?.timeoutMs).toBe(60_000)
    const args = calls[0]?.args ?? []
    expect(args[args.indexOf('-i') + 1]).toBe('pipe:0')
    expect(args[args.indexOf('-c:a') + 1]).toBe('libopus')
    expect(args[args.indexOf('-f', args.indexOf('-c:a')) + 1]).toBe('ogg')
    expect(args.at(-1)).toBe('pipe:1')
  })

  it('maps an ffmpeg time-out and refuses empty or oversized input', async () => {
    const ffmpeg: FfmpegRunner = () => Promise.resolve({ exitCode: null, stdout: new Uint8Array(0), stderr: '', timedOut: true, overflow: false })
    await expect(toVoiceNote(toneWav(24000, 0.1), { ffmpeg })).rejects.toMatchObject({ kind: 'ffmpeg_timeout' })
    await expect(toVoiceNote(new Uint8Array(0), { ffmpeg })).rejects.toMatchObject({ kind: 'invalid_input' })
    await expect(toVoiceNote(new Uint8Array(100), { ffmpeg, maxInputBytes: 10 })).rejects.toMatchObject({ kind: 'too_large' })
  })

  it('reports a missing ffmpeg binary', async () => {
    const ffmpeg = createFfmpegRunner({ binary: '/nonexistent/ffmpeg-binary' })
    await expect(toVoiceNote(toneWav(24000, 0.1), { ffmpeg })).rejects.toMatchObject({ kind: 'ffmpeg_missing' })
  })
})

describe('createLocalSpeechToText', () => {
  it('hands 24 kHz mono PCM and the language to the local transcriber and cleans its output', async () => {
    const calls: { pcmBytes: number; language: string | undefined }[] = []
    const transcribe: LocalTranscriber = (_config, pcm, language) => {
      calls.push({ pcmBytes: pcm.byteLength, language })
      return Promise.resolve('  Die Dusche\u0007 ist\n kaputt.  ')
    }
    const ffmpeg: FfmpegRunner = () => Promise.reject(new Error('a 24 kHz WAV needs no ffmpeg'))
    const stt = createLocalSpeechToText({ modelPath: '/models/ggml-base.bin' }, fakeDeps(), { transcribe, ffmpeg })
    const transcript = await stt.transcribe({ audio: toneWav(24000, 0.5), mime: 'audio/wav', languageHint: 'de-AT' })
    expect(stt.ref).toEqual({ provider: 'whisper.cpp', model: 'local' })
    expect(calls).toEqual([{ pcmBytes: 24000, language: 'de' }])
    expect(transcript).toEqual({ text: 'Die Dusche ist kaputt.', language: 'de', durationSeconds: 0.5 })
    expect(stt.openStream).toBeUndefined()
  })

  it.skipIf(!hasOpus)('decodes an Ogg/Opus voice note with the real ffmpeg first', async () => {
    const note = await toVoiceNote(toneWav(24000, 0.6))
    let received = 0
    const transcribe: LocalTranscriber = (_config, pcm) => {
      received = pcm.byteLength
      return Promise.resolve('Hallo')
    }
    const stt = createLocalSpeechToText({ modelPath: '/models/x.bin' }, fakeDeps(), { transcribe })
    const transcript = await stt.transcribe({ audio: note.audio, mime: 'audio/ogg' })
    expect(transcript.text).toBe('Hallo')
    expect(received).toBeGreaterThan(24000 * 2 * 0.5)
  })

  it('wraps a failing transcriber in a typed error', async () => {
    const transcribe: LocalTranscriber = () => Promise.reject(new Error('Local speech transcription failed'))
    const stt = createLocalSpeechToText({ modelPath: '/models/x.bin' }, fakeDeps(), { transcribe })
    await expect(stt.transcribe({ audio: toneWav(24000, 0.2), mime: 'audio/wav' })).rejects.toMatchObject({ kind: 'server' })
    await expect(stt.transcribe({ audio: new Uint8Array(0), mime: 'audio/wav' })).rejects.toMatchObject({ kind: 'invalid_input' })
  })

  it('refuses an empty model path at creation', () => {
    expect(() => createLocalSpeechToText({ modelPath: ' ' }, fakeDeps())).toThrow(/model path/)
  })
})
