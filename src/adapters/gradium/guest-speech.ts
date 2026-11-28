import { createHash } from 'node:crypto'
import type { GradiumConfig } from '../../core/contracts/config'
import type { RedactedText } from '../../core/contracts/security'
import type { AdapterDeps } from '../../core/contracts/modules'
import type { SpeechToText, TextToSpeech } from '../../core/contracts/ports'
import { toPcm24k } from './guest-audio'
import { transcribeLocally, type LocalWhisperConfig } from './local-stt'

// Gradium streams audio generated from a complete reply over POST. Select the EU service endpoint.
const baseUrl = 'https://eu.api.gradium.ai/api/speech/'
const maxAudioBytes = 32 * 1024 * 1024
const ref = { provider: 'gradium', model: 'default' }
const languages = new Set(['de', 'en', 'fr', 'es', 'pt'])
const voices: Record<string, string> = {
  de: 'p6Uutkyi3j2iNAUu', // Annika
  en: 'EfuzJVuTmw_mA7PC', // Taylor
}

type SpeechInput = Parameters<TextToSpeech['synthesize']>[0]

/** Own the upstream body until it reaches EOF, is cancelled by its consumer, or hits its limit. */
async function requestBody(config: GradiumConfig, deps: AdapterDeps, url: URL, options: {
  mime: string; body: string | Buffer<ArrayBuffer>; maxBytes: number; accepts: string[]; signal?: AbortSignal
}): Promise<ReadableStream<Uint8Array>> {
  const abort = new AbortController()
  const signals = [abort.signal, AbortSignal.timeout(90_000)]
  if (options.signal) signals.push(options.signal)
  const signal = AbortSignal.any(signals)
  let response: Response
  try {
    response = await (deps.fetch ?? fetch)(url, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'x-api-key': config.apiKey, 'content-type': options.mime }, body: options.body,
    })
  } catch {
    throw new Error('Speech provider connection failed')
  }
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
  if (!response.ok || !response.body || !type || !options.accepts.includes(type)) {
    abort.abort()
    await response.body?.cancel().catch(() => {})
    throw new Error('Speech provider rejected the request')
  }
  const reader = response.body.getReader()
  let received = 0
  let onAbort: () => void
  const cleanup = () => signal.removeEventListener('abort', onAbort)
  return new ReadableStream({
    start(controller) {
      onAbort = () => {
        cleanup()
        controller.error(new Error('Speech request interrupted'))
        void reader.cancel().catch(() => {})
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    },
    async pull(controller) {
      try {
        const { value, done } = await reader.read()
        if (signal.aborted) return
        if (done) {
          cleanup()
          if (!received) throw new Error()
          controller.close()
          return
        }
        received += value.byteLength
        if (received > options.maxBytes) throw new Error()
        controller.enqueue(value)
      } catch {
        cleanup()
        abort.abort()
        await reader.cancel().catch(() => {})
        controller.error(new Error('Invalid speech provider response'))
      }
    },
    async cancel() {
      cleanup()
      abort.abort()
      await reader.cancel().catch(() => {})
    },
  })
}

// The normal guest route supplies reservation-redacted text to streamGradiumReply. Other consumers
// of the shared TextToSpeech port must redact text for the recipient before crossing this boundary.
function render(config: GradiumConfig, deps: AdapterDeps, input: SpeechInput, format: 'opus' | 'wav' | 'pcm_24000', signal?: AbortSignal) {
  const lang = input.language.toLowerCase().split('-')[0]
  const voice = input.voiceId ?? config.voiceId ?? voices[lang]
  if (!languages.has(lang) || !voice) throw new Error('Speech language is unavailable')
  if (!input.text.trim()) throw new Error('Empty speech text')
  const formats = { opus: ['audio/ogg', 'audio/opus'], wav: ['audio/wav', 'audio/wave', 'audio/x-wav'], pcm_24000: ['audio/pcm', 'application/octet-stream'] }
  return requestBody(config, deps, new URL('tts', baseUrl), {
    mime: 'application/json', maxBytes: maxAudioBytes, accepts: formats[format], signal,
    body: JSON.stringify({
      model_name: ref.model, text: input.text, voice_id: voice, output_format: format,
      only_audio: true, json_config: JSON.stringify({ rewrite_rules: lang }),
    }),
  })
}

export async function streamGradiumReply(config: GradiumConfig, deps: AdapterDeps, input: {
  text: RedactedText; language: string; signal?: AbortSignal; format?: 'opus' | 'wav'
}): Promise<ReadableStream<Uint8Array>> {
  return render(config, deps, input, input.format ?? 'opus', input.signal)
}

export function createGradiumTextToSpeech(config: GradiumConfig, deps: AdapterDeps): TextToSpeech {
  return {
    ref,
    async synthesize(input) {
      const body = await render(config, deps, input, 'wav')
      return { audio: await new Response(body).bytes(), mime: 'audio/wav' }
    },
    async stream(input, onChunk) {
      const pcm = await render(config, deps, input, 'pcm_24000')
      let leftover: Uint8Array | undefined
      for await (const chunk of pcm) {
        const joined = leftover ? Buffer.concat([leftover, chunk]) : chunk
        const aligned = joined.byteLength - (joined.byteLength % 2)
        if (aligned) onChunk(joined.subarray(0, aligned), 24_000)
        leftover = aligned === joined.byteLength ? undefined : joined.slice(aligned)
      }
      if (leftover) throw new Error('Incomplete speech audio sample')
    },
  }
}

/** Server-owned hashes of previously cleared, normalized PCM16 mono 24 kHz audio (e.g. a demo fixture). */
export interface TranscriptionPolicy {
  clearedPcmSha256?: readonly string[]
  local?: LocalWhisperConfig
}

export function createGradiumSpeechToText(
  config: GradiumConfig, deps: AdapterDeps, policy: TranscriptionPolicy = {},
): SpeechToText {
  const cleared = new Set(policy.clearedPcmSha256 ?? [])
  const local = policy.local ?? (process.env.LOCAL_WHISPER_MODEL ? {
    modelPath: process.env.LOCAL_WHISPER_MODEL, executable: process.env.LOCAL_WHISPER_BIN || undefined,
  } : undefined)
  const localRef = { provider: 'local', model: 'whisper.cpp' }
  return {
    ref: cleared.size && local ? { provider: 'routed', model: 'whisper.cpp/gradium' } : cleared.size ? ref : localRef,
    async transcribe({ audio, mime, languageHint }) {
      if (!cleared.size && !local) throw new Error('Local speech transcription is unavailable')
      const pcm = await toPcm24k(audio, mime)
      const approved = cleared.size > 0 && cleared.has(createHash('sha256').update(pcm).digest('hex'))
      if (!approved) {
        if (!local) throw new Error('Local speech transcription is unavailable')
        const text = await transcribeLocally(local, pcm, languageHint)
        return { text, durationSeconds: pcm.byteLength / 48_000 }
      }
      const lang = languageHint?.toLowerCase().split('-')[0]
      const language = lang && languages.has(lang) ? lang : 'any'
      const url = new URL('asr', baseUrl)
      url.searchParams.set('model', ref.model)
      url.searchParams.set('json_config', JSON.stringify({ language }))
      const body = await requestBody(config, deps, url, {
        mime: 'audio/pcm', body: Buffer.from(pcm), maxBytes: 2 * 1024 * 1024,
        accepts: ['application/x-ndjson', 'application/json', 'application/jsonl'],
      })
      const lines = (await new Response(body).text()).split('\n').filter(line => line.trim())
      const parts: string[] = []
      for (const line of lines) {
        try {
          const event = JSON.parse(line)
          if (typeof event?.type !== 'string' || event.type === 'error') throw new Error()
          if (event.type === 'text') {
            if (typeof event.text !== 'string') throw new Error()
            parts.push(event.text.trim())
          }
        } catch {
          throw new Error('Speech provider returned an invalid transcript')
        }
      }
      return { text: parts.filter(Boolean).join(' '), durationSeconds: pcm.byteLength / 48_000 }
    },
  }
}
