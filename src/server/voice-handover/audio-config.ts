import { toPcm24k } from '../../adapters/gradium/guest-audio'
import { canExecuteLocally, localSpeechReady, transcribeGuestLocally, transcribeLocally, type LocalSpeechResult, type LocalWhisperConfig } from '../../adapters/gradium/local-stt'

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
    const guest = turn?.role === 'guest'
    const pcm = guest ? turn.pcm : await toPcm24k(bytes, mime)
    if (!pcm || pcm.length > 24_000 * 2 * 35) throw new Error('Invalid call recording')
    return guest ? transcribeGuestLocally(local, pcm, { languageHint: language }) : transcribeLocally(local, pcm, language)
  }
}

export function callIce(env: NodeJS.ProcessEnv) {
  const urls = env.PILOT_TURN_URLS?.split(',').map(s => s.trim()).filter(Boolean)
  const secret = env.PILOT_TURN_SECRET?.trim()
  if (!secret || !urls?.length || urls.some(url => !/^turns?:[^\s@]+$/i.test(url))) return
  return { urls, secret }
}
