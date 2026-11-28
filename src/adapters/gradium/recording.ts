import type { Logger } from '@core/contracts'
import {
  encodeWav,
  isUploadableOpus,
  isUploadableWav,
  parseOggOpus,
  parseRawPcmType,
  parseWav,
  sniffContainer,
  wavDurationSeconds,
  type RawPcmType,
} from './audio'
import { STT_UPLOAD_SAMPLE_RATE } from './constants'
import { GradiumError } from './errors'
import { convert, pcmArgs, type FfmpegRunner } from './ffmpeg'

/**
 * Brings a finished recording (voice note, narrated video, dictation) into a form a recogniser takes.
 * The declared type is only believed for headerless PCM, which has nothing to recognise it by;
 * everything else is identified by its first bytes.
 */

export interface RecordingLimits {
  maxInputBytes: number
  maxAudioSeconds: number
  ffmpegTimeoutMs: number
}

export interface RecordingTools {
  ffmpeg: FfmpegRunner
  logger: Logger
}

const PCM_BYTES_PER_SECOND = STT_UPLOAD_SAMPLE_RATE * 2

/** Rejects empty and oversized recordings before any work is done on them. */
export function checkRecording(audio: Uint8Array, limits: RecordingLimits): void {
  if (audio.byteLength === 0) throw new GradiumError('invalid_input', 'The recording is empty')
  if (audio.byteLength > limits.maxInputBytes) {
    throw new GradiumError('too_large', `The recording is larger than the limit of ${limits.maxInputBytes} bytes`)
  }
}

export function checkDuration(seconds: number | undefined, limits: RecordingLimits): void {
  if (seconds !== undefined && seconds > limits.maxAudioSeconds) {
    throw new GradiumError('too_large', `The recording is longer than the limit of ${limits.maxAudioSeconds} seconds`)
  }
}

function declaredRawPcm(audio: Uint8Array, mime: string): RawPcmType | undefined {
  const raw = parseRawPcmType(mime)
  if (raw === undefined || sniffContainer(audio) !== 'other') return undefined
  if (raw.channels !== 1) throw new GradiumError('invalid_input', 'Headerless PCM must be mono')
  return raw
}

function wholeSamples(pcm: Uint8Array): Uint8Array {
  return pcm.subarray(0, pcm.byteLength - (pcm.byteLength % 2))
}

interface DecodedAudio {
  pcm: Uint8Array
  hasAudioTrack: boolean
}

async function decodeWithFfmpeg(source: Uint8Array, tools: RecordingTools, limits: RecordingLimits): Promise<DecodedAudio> {
  const maxSeconds = limits.maxAudioSeconds
  // One second of slack: a recording that reaches it is over the limit and rejected by checkDuration.
  const conversion = await convert(tools.ffmpeg, source, (mode) => pcmArgs(mode, STT_UPLOAD_SAMPLE_RATE, maxSeconds + 1), {
    timeoutMs: limits.ffmpegTimeoutMs,
    maxOutputBytes: (maxSeconds + 2) * PCM_BYTES_PER_SECOND,
  })
  const pcm = wholeSamples(conversion.output)
  tools.logger.info('gradium.audio.converted', {
    route: conversion.mode,
    bytesIn: source.byteLength,
    seconds: Math.round(pcm.byteLength / PCM_BYTES_PER_SECOND),
    hasAudioTrack: conversion.hasAudioTrack,
    damaged: conversion.warnings,
  })
  return { pcm, hasAudioTrack: conversion.hasAudioTrack }
}

export interface DecodedRecording {
  /** 24 kHz mono 16-bit little-endian PCM. Empty if the recording has no audio. */
  pcm: Uint8Array
  durationSeconds: number
}

/** Decodes any recording on this machine. Nothing leaves it. */
export async function decodeRecording(
  audio: Uint8Array,
  mime: string,
  tools: RecordingTools,
  limits: RecordingLimits,
): Promise<DecodedRecording> {
  const raw = declaredRawPcm(audio, mime)
  const wav = raw === undefined ? parseWav(audio) : undefined
  let pcm: Uint8Array
  if (raw !== undefined && raw.sampleRate === STT_UPLOAD_SAMPLE_RATE) {
    pcm = wholeSamples(audio).slice()
  } else if (wav !== undefined && isUploadableWav(wav) && wav.bitsPerSample === 16 && wav.sampleRate === STT_UPLOAD_SAMPLE_RATE) {
    pcm = wholeSamples(audio.subarray(wav.dataOffset, wav.dataOffset + wav.dataLength)).slice()
  } else {
    const source = raw === undefined ? audio : encodeWav(audio, raw.sampleRate)
    pcm = (await decodeWithFfmpeg(source, tools, limits)).pcm
  }
  const durationSeconds = pcm.byteLength / PCM_BYTES_PER_SECOND
  checkDuration(durationSeconds, limits)
  return { pcm, durationSeconds }
}

export interface Upload {
  body: Uint8Array
  contentType: 'audio/wav' | 'audio/ogg'
  /** Undefined only for an Ogg file whose length cannot be read from its last page. */
  durationSeconds: number | undefined
  /** Whether ffmpeg had to convert the recording. */
  converted: boolean
}

/**
 * What goes to Gradium's file endpoint. It documents three inputs: WAV with integer PCM, raw PCM and
 * Ogg/Opus (https://docs.gradium.ai/api-reference/endpoint/stt-post). A mono WAV and a mono Ogg/Opus
 * voice note, which is what WhatsApp delivers, are sent unchanged. Everything else (video, AAC in MP4,
 * WebM from a browser, MP3, stereo or float WAV) is converted to 24 kHz mono WAV first.
 */
export async function prepareUpload(audio: Uint8Array, mime: string, tools: RecordingTools, limits: RecordingLimits): Promise<Upload> {
  const raw = declaredRawPcm(audio, mime)
  if (raw !== undefined) {
    const pcm = wholeSamples(audio)
    return { body: encodeWav(pcm, raw.sampleRate), contentType: 'audio/wav', durationSeconds: pcm.byteLength / 2 / raw.sampleRate, converted: false }
  }
  const container = sniffContainer(audio)
  const wav = container === 'wav' ? parseWav(audio) : undefined
  if (wav !== undefined && isUploadableWav(wav)) {
    return { body: audio, contentType: 'audio/wav', durationSeconds: wavDurationSeconds(wav), converted: false }
  }
  const opus = container === 'ogg' ? parseOggOpus(audio) : undefined
  if (opus !== undefined && isUploadableOpus(opus)) {
    // Exactly "audio/ogg": WhatsApp labels these files "audio/ogg; codecs=opus".
    return { body: audio, contentType: 'audio/ogg', durationSeconds: opus.durationSeconds, converted: false }
  }
  const { pcm } = await decodeWithFfmpeg(audio, tools, limits)
  return { body: encodeWav(pcm, STT_UPLOAD_SAMPLE_RATE), contentType: 'audio/wav', durationSeconds: pcm.byteLength / PCM_BYTES_PER_SECOND, converted: true }
}
