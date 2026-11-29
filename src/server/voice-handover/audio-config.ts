import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join, sep } from 'node:path'
import type { AdapterDeps, AppConfig } from '@core/contracts'
import { toPcm24k } from '../../adapters/gradium/guest-audio'
import { transcribeLocally, type LocalWhisperConfig } from '../../adapters/gradium/local-stt'
import { createGradiumSpeechToText } from '../../adapters/gradium/stt'

function usableFile(path: string, mode: number) {
  try {
    accessSync(path, mode)
    return statSync(path).isFile()
  } catch { return false }
}

function executable(file: string) {
  const paths = file.includes(sep) ? [file] : (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(dir => join(dir, file))
  return paths.some(path => usableFile(path, constants.X_OK))
}

/** Resolve once when mounting the route, before offering local dictation to either participant. */
export function localCallTranscriber(config?: LocalWhisperConfig) {
  const modelPath = config?.modelPath ?? process.env.LOCAL_WHISPER_MODEL?.trim()
  const binary = config?.executable?.trim() || process.env.LOCAL_WHISPER_BIN?.trim() || 'whisper-cli'
  if (!modelPath || !usableFile(modelPath, constants.R_OK) || !executable(binary) || !executable('ffmpeg')) return
  return async (bytes: Uint8Array, mime: string, language: string) => {
    const pcm = await toPcm24k(bytes, mime)
    if (pcm.length > 24_000 * 2 * 35) throw new Error('Turn too long')
    return transcribeLocally({ modelPath, executable: binary }, pcm, language)
  }
}

/** Always prefers Gradium STT when GRADIUM_API_KEY is configured; falls back to local whisper.cpp otherwise. */
export function configuredCallTranscriber(
  config: Pick<AppConfig, 'gradium' | 'localWhisper'>,
  deps: AdapterDeps,
  options: { maxInputBytes?: number; maxAudioSeconds?: number } = {},
) {
  if (config.gradium) {
    const stt = createGradiumSpeechToText(config.gradium, deps, {
      maxInputBytes: options.maxInputBytes ?? 8 * 1024 * 1024,
      maxAudioSeconds: options.maxAudioSeconds ?? 35,
    })
    return async (bytes: Uint8Array, mime: string, language: string) =>
      (await stt.transcribe({ audio: bytes, mime, languageHint: language })).text
  }
  return localCallTranscriber(config.localWhisper)
}

export function callIce(env: NodeJS.ProcessEnv) {
  const urls = env.PILOT_TURN_URLS?.split(',').map(s => s.trim()).filter(Boolean)
  const secret = env.PILOT_TURN_SECRET?.trim()
  if (!secret || !urls?.length || urls.some(url => !/^turns?:[^\s@]+$/i.test(url))) return
  return { urls, secret }
}
