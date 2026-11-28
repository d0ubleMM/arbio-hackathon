import { encodeWav, parseOggOpus, parseRawPcmType, sniffContainer } from './audio'
import { FFMPEG_TIMEOUT_MS } from './constants'
import { GradiumError } from './errors'
import { convert, createFfmpegRunner, voiceNoteArgs, type FfmpegRunner } from './ffmpeg'

/**
 * Turns synthesised speech into a WhatsApp voice note: mono Opus in an Ogg container, which WhatsApp
 * shows with a play button and waveform instead of as a file attachment. The conversion runs locally with
 * ffmpeg (argument array, stdin to stdout, time limit); nothing is sent anywhere.
 */

export interface VoiceNote {
  audio: Uint8Array
  mime: 'audio/ogg'
  durationSeconds?: number
}

export interface VoiceNoteOptions {
  /** Used instead of the ffmpeg binary on PATH (tests). */
  ffmpeg?: FfmpegRunner
  timeoutMs?: number
  /** Opus bitrate; 24 kbit/s is plenty for one voice and keeps a minute under 200 KB. */
  bitrateKbps?: number
  /** Largest input accepted, in bytes. */
  maxInputBytes?: number
}

/** Ten minutes of 48 kHz 16-bit mono PCM, far above any spoken reply. */
const MAX_INPUT_BYTES = 64 * 1024 * 1024
/** An Opus voice note is much smaller than its PCM source; this only stops a runaway process. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024
const DEFAULT_BITRATE_KBPS = 24

function sourceBytes(input: Uint8Array | { audio: Uint8Array; mime?: string }): { bytes: Uint8Array; mime: string } {
  if (input instanceof Uint8Array) return { bytes: input, mime: '' }
  return { bytes: input.audio, mime: input.mime ?? '' }
}

/**
 * Accepts what TextToSpeech.synthesize returns ({ audio, mime }, WAV from this adapter) or bare bytes.
 * Headerless PCM is recognised by a declared type such as "audio/pcm;rate=24000" (24 kHz if no rate).
 * Input that already is mono Ogg/Opus is returned unchanged.
 */
export async function toVoiceNote(
  input: Uint8Array | { audio: Uint8Array; mime?: string },
  options: VoiceNoteOptions = {},
): Promise<VoiceNote> {
  const { bytes, mime } = sourceBytes(input)
  if (bytes.byteLength === 0) throw new GradiumError('invalid_input', 'There is no audio to turn into a voice note')
  const maxInput = options.maxInputBytes ?? MAX_INPUT_BYTES
  if (bytes.byteLength > maxInput) throw new GradiumError('too_large', `The audio is larger than the limit of ${maxInput} bytes`)

  const container = sniffContainer(bytes)
  const opus = container === 'ogg' ? parseOggOpus(bytes) : undefined
  if (opus !== undefined && opus.channels === 1 && opus.mappingFamily === 0) {
    return withDuration({ audio: bytes, mime: 'audio/ogg' }, opus.durationSeconds)
  }

  const raw = container === 'other' ? parseRawPcmType(mime) : undefined
  if (raw !== undefined && raw.channels !== 1) throw new GradiumError('invalid_input', 'Headerless PCM must be mono')
  const source = raw === undefined ? bytes : encodeWav(bytes, raw.sampleRate)

  const runner = options.ffmpeg ?? createFfmpegRunner()
  const bitrate = options.bitrateKbps ?? DEFAULT_BITRATE_KBPS
  if (!Number.isInteger(bitrate) || bitrate < 6 || bitrate > 128) throw new GradiumError('invalid_input', 'The Opus bitrate must be 6 to 128 kbit/s')
  const conversion = await convert(runner, source, (mode) => voiceNoteArgs(mode, bitrate), {
    timeoutMs: options.timeoutMs ?? FFMPEG_TIMEOUT_MS,
    maxOutputBytes: MAX_OUTPUT_BYTES,
  })
  if (!conversion.hasAudioTrack || conversion.output.byteLength === 0) {
    throw new GradiumError('unsupported_media', 'The audio could not be turned into a voice note')
  }
  const note = parseOggOpus(conversion.output)
  if (note === undefined) throw new GradiumError('ffmpeg_failed', 'ffmpeg did not produce an Ogg/Opus file')
  return withDuration({ audio: conversion.output, mime: 'audio/ogg' }, note.durationSeconds)
}

function withDuration(note: VoiceNote, durationSeconds: number | undefined): VoiceNote {
  if (durationSeconds !== undefined) note.durationSeconds = Math.round(durationSeconds * 1000) / 1000
  return note
}
