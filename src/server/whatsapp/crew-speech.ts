import type { HttpDeps, SpeechToText } from '@core/contracts'
import { createFfmpegTools } from '../engine/io/media-tools'
import { createWhatsAppMediaReader } from './media'
import type { CrewSpeech } from './crew'
import type { WhatsAppConfig } from './provider'

export function crewSpeechReader(
  deps: HttpDeps,
  config: WhatsAppConfig,
  stt: SpeechToText,
  request: typeof fetch = fetch,
): CrewSpeech {
  const read = createWhatsAppMediaReader(deps, config, request)
  const tools = createFfmpegTools()
  return async (message, authorized) => {
    if (!authorized() || message.message_type !== 'audio') return
    const file = await read(message, authorized, 3 * 1024 * 1024)
    if (file.status === 'retry') throw Error('Crew voice download unavailable')
    if (file.status !== 'ready' || !authorized()) return
    // Bound decoding as well as the transfer. Never act on the first half of a long recording.
    const audio = await tools.extractAudio({ bytes: file.bytes, mime: file.mime, maxSeconds: 61 })
    if (!audio.ok || audio.bytes.length > 60 * 32_000 + 4096 || !authorized()) return
    const result = await stt.transcribe({ audio: audio.bytes, mime: audio.mime, languageHint: 'de' })
    return authorized() ? result.text.trim() : undefined
  }
}
