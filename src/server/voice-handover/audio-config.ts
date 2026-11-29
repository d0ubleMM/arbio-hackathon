import type { AdapterDeps, AppConfig } from '@core/contracts'
import { toPcm24k } from '../../adapters/gradium/guest-audio'
import { canExecuteLocally, localSpeechReady, transcribeGuestLocally, transcribeLocally, type LocalSpeechResult, type LocalWhisperConfig } from '../../adapters/gradium/local-stt'
import { createGradiumSpeechToText } from '../../adapters/gradium/stt'

export class LocalCallSpeechUnavailable extends Error {}

export type CallTranscriber = (
  bytes: Uint8Array, mime: string, language: string,
  turn?: { role: 'guest' | 'staff'; pcm?: Buffer },
) => Promise<string | LocalSpeechResult>

/** Resolve once when mounting the route, before offering local dictation to either participant. */
export function localCallTranscriber(config?: LocalWhisperConfig): CallTranscriber | undefined {
  const modelPath = config?.modelPath ?? process.env.LOCAL_WHISPER_MODEL?.trim()
  const binary = config?.executable?.trim() || process.env.LOCAL_WHISPER_BIN?.trim() || 'whisper-cli'
  const local = modelPath ? { modelPath, executable: binary } : undefined
  if (!localSpeechReady(local) || !canExecuteLocally('ffmpeg')) return
  return async (bytes, mime, language, turn) => {
    const pcm = turn?.role === 'guest' ? turn.pcm : await toPcm24k(bytes, mime)
    if (!pcm || pcm.length > 24_000 * 2 * 35) throw new Error('Invalid call recording')
    try {
      return turn?.role === 'staff' ? await transcribeLocally(local, pcm, language)
        : await transcribeGuestLocally(local, pcm, { languageHint: language })
    } catch {
      throw new LocalCallSpeechUnavailable()
    }
  }
}

/** A cloud request requires explicit staff attribution. Guest and unattributed audio stay on-host. */
export function configuredCallTranscriber(
  config: Pick<AppConfig, 'gradium' | 'localWhisper'>,
  deps: AdapterDeps,
  options: { maxInputBytes?: number; maxAudioSeconds?: number } = {},
): CallTranscriber | undefined {
  const local = localCallTranscriber(config.localWhisper)
  if (config.gradium) {
    const stt = createGradiumSpeechToText(config.gradium, deps, {
      maxInputBytes: options.maxInputBytes ?? 8 * 1024 * 1024,
      maxAudioSeconds: options.maxAudioSeconds ?? 35,
    })
    return async (bytes, mime, language, turn) => {
      if (turn?.role === 'staff') return (await stt.transcribe({ audio: bytes, mime, languageHint: language })).text
      if (!local) throw new LocalCallSpeechUnavailable()
      return local(bytes, mime, language, turn)
    }
  }
  return local
}

export function callIce(env: NodeJS.ProcessEnv) {
  const urls = env.PILOT_TURN_URLS?.split(',').map(s => s.trim()).filter(Boolean)
  const secret = env.PILOT_TURN_SECRET?.trim()
  if (!secret || !urls?.length || urls.some(url => !/^turns?:[^\s@]+$/i.test(url))) return
  return { urls, secret }
}
