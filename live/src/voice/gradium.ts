/**
 * Gradium voice: streaming speech to text and text to speech over WebSocket, server side only.
 *
 * Docs read 2026-11-28 (docs.gradium.ai: api-reference/endpoint/stt-websocket, tts-websocket,
 * guides/speech-to-text, guides/websocket-lifecycle, guides/limits):
 * - STT wss://api.gradium.ai/api/speech/asr, header x-api-key. First message
 *   {type:"setup", model_name:"default", input_format:"pcm_16000", json_config:{language}}; audio as
 *   {type:"audio", audio:<base64>} in ~80 ms chunks (2560 bytes at 16 kHz). Server: ready, text, end_text,
 *   step (vad: [{horizon_s, inactivity_prob}] every 80 ms), flushed, error. There is no end-of-turn message:
 *   the turn ends when inactivity_prob on a horizon passes a threshold, then {type:"flush"} and wait for "flushed".
 * - TTS wss://api.gradium.ai/api/speech/tts, header x-api-key. {type:"setup", model_name, voice_id,
 *   output_format:"pcm_24000"} -> ready -> {type:"text"} + {type:"end_of_stream"} -> audio chunks (base64) ->
 *   end_of_stream. No cancel message is documented; barge-in closes the socket.
 * Keys never leave the server. Audio is never logged.
 */
import WebSocket from 'ws'
import type { LiveConfig, Logger, VoiceIn, VoiceInHandlers, VoiceInSession, VoiceOut, VoiceOutStream } from '../types.ts'
import { ProviderError, errorInfo } from '../types.ts'

type GradiumConfig = NonNullable<LiveConfig['gradium']>

const STT_LANGS = new Set(['en', 'fr', 'de', 'es', 'pt'])
// Catalog voices from the TTS reference: Jule (de, feminine), Marlowe (en-us, feminine)
const DEFAULT_VOICE: Record<string, string> = { de: 'MxhgvuHuUER7qjmL', en: 'Bla6SbVMczYnOhfK' }
const CHUNK_BYTES = 2560 // 80 ms at 16 kHz PCM16

export function createGradiumVoiceIn(cfg: GradiumConfig, log: Logger): VoiceIn {
  return {
    name: 'gradium',
    open({ language }, h: VoiceInHandlers): VoiceInSession {
      const lang = STT_LANGS.has(language.slice(0, 2)) ? language.slice(0, 2) : 'any'
      let ws: WebSocket | null = null
      let ready = false
      let closed = false
      let retries = 0
      let pending = Buffer.alloc(0)
      const backlog: string[] = []
      let turnText = ''
      let inTurn = false
      let flushId = 0
      let awaiting: number | null = null
      let flushTimer: ReturnType<typeof setTimeout> | null = null

      const sendJson = (o: unknown) => {
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o))
      }

      const finalize = () => {
        if (flushTimer) clearTimeout(flushTimer)
        flushTimer = null
        awaiting = null
        const t = turnText.trim()
        turnText = ''
        inTurn = false
        if (t) h.onFinal(t)
      }

      const requestFlush = () => {
        if (awaiting !== null) return
        awaiting = ++flushId
        sendJson({ type: 'flush', flush_id: awaiting })
        flushTimer = setTimeout(finalize, 900)
      }

      const connect = () => {
        if (closed) return
        ready = false
        ws = new WebSocket(cfg.sttUrl, { headers: { 'x-api-key': cfg.apiKey } })
        ws.on('open', () => {
          retries = 0
          // delay_in_frames set explicitly (80 ms each): lower = faster turns, timestamps run ahead by delay x 80 ms.
          sendJson({ type: 'setup', model_name: 'default', input_format: 'pcm_16000', json_config: { language: lang, delay_in_frames: 10 } })
        })
        ws.on('message', (data) => {
          let m: any
          try {
            m = JSON.parse(data.toString())
          } catch {
            return
          }
          switch (m.type) {
            case 'ready':
              ready = true
              for (const a of backlog.splice(0)) sendJson({ type: 'audio', audio: a })
              break
            case 'text':
              if (typeof m.text !== 'string' || !m.text.trim()) break
              turnText = turnText ? `${turnText} ${m.text.trim()}` : m.text.trim()
              if (!inTurn) {
                inTurn = true
                h.onSpeechStart()
              }
              h.onPartial(turnText)
              break
            case 'step': {
              const p = m.vad?.[cfg.turnHorizonIndex]?.inactivity_prob
              if (inTurn && turnText && typeof p === 'number' && p > cfg.turnThreshold) requestFlush()
              break
            }
            case 'flushed':
              if (m.flush_id === awaiting) finalize()
              break
            case 'error':
              h.onError(new ProviderError(`gradium stt ${String((m as { code?: unknown }).code ?? 'error').replace(/[^a-z0-9_]/gi, '').slice(0, 40)}`))
              break
          }
        })
        ws.on('close', () => {
          ready = false
          if (closed) return
          if (++retries > 5) return h.onError(new ProviderError('gradium stt gave up reconnecting'))
          setTimeout(connect, 500 * retries)
        })
        ws.on('error', (err) => log.warn('gradium stt socket error', { error: errorInfo(err) }))
      }
      connect()

      return {
        push(pcm) {
          if (closed) return
          pending = Buffer.concat([pending, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)])
          while (pending.byteLength >= CHUNK_BYTES) {
            const chunk = pending.subarray(0, CHUNK_BYTES).toString('base64')
            pending = pending.subarray(CHUNK_BYTES)
            if (ready) sendJson({ type: 'audio', audio: chunk })
            else if (backlog.length < 40) backlog.push(chunk) // keep at most ~3 s while connecting
          }
        },
        endTurn() {
          if (closed) return
          if (pending.byteLength && ready) {
            sendJson({ type: 'audio', audio: pending.toString('base64') })
            pending = Buffer.alloc(0)
          }
          if (inTurn || turnText) requestFlush()
          else {
            // Text may still be on its way (the model runs ~0.8 s behind); flush and finalise whatever comes.
            awaiting = ++flushId
            sendJson({ type: 'flush', flush_id: awaiting })
            flushTimer = setTimeout(finalize, 1500)
          }
        },
        close() {
          closed = true
          if (flushTimer) clearTimeout(flushTimer)
          try {
            sendJson({ type: 'end_of_stream' })
            ws?.close()
          } catch {
            /* ignore */
          }
        },
      }
    },
  }
}

export function createGradiumVoiceOut(cfg: GradiumConfig, log: Logger): VoiceOut {
  const sampleRate = 24000
  return {
    name: 'gradium',
    sampleRate,
    // output_format pcm_16000 (media room) and pcm_24000 (device), per the TTS reference
    supportedRates: [16000, 24000],
    speak(text, { language, sampleRate: rate }, onAudio): VoiceOutStream {
      const voiceId = cfg.voiceId || DEFAULT_VOICE[language.slice(0, 2)] || DEFAULT_VOICE.de!
      let settled = false
      let cancelled = false
      let resolve!: () => void
      let reject!: (e: Error) => void
      const done = new Promise<void>((res, rej) => {
        resolve = res
        reject = rej
      })
      const t0 = Date.now()
      let firstAudio = 0
      const ws = new WebSocket(cfg.ttsUrl, { headers: { 'x-api-key': cfg.apiKey } })
      const settle = (err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(guard)
        try {
          ws.close()
        } catch {
          /* ignore */
        }
        if (err && !cancelled) reject(err)
        else resolve()
      }
      const guard = setTimeout(() => settle(new ProviderError('gradium tts timeout')), 30_000)
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'setup', model_name: cfg.ttsModel, voice_id: voiceId, output_format: `pcm_${rate ?? sampleRate}` }))
      })
      ws.on('message', (data) => {
        let m: any
        try {
          m = JSON.parse(data.toString())
        } catch {
          return
        }
        if (cancelled) return
        switch (m.type) {
          case 'ready':
            ws.send(JSON.stringify({ type: 'text', text }))
            ws.send(JSON.stringify({ type: 'end_of_stream' }))
            break
          case 'audio': {
            if (typeof m.audio !== 'string') break
            const buf = Buffer.from(m.audio, 'base64')
            if (!firstAudio) {
              firstAudio = Date.now()
              log.info('gradium tts first audio', { ms: firstAudio - t0, chars: text.length })
            }
            if (buf.byteLength >= 2) onAudio(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength - (buf.byteLength % 2)))
            break
          }
          case 'end_of_stream':
            settle()
            break
          case 'error':
            settle(new ProviderError(`gradium tts ${String((m as { code?: unknown }).code ?? 'error').replace(/[^a-z0-9_]/gi, '').slice(0, 40)}`))
            break
        }
      })
      ws.on('close', () => settle())
      ws.on('error', (err) => settle(new ProviderError(`gradium tts socket ${errorInfo(err)}`)))
      return {
        done,
        cancel() {
          cancelled = true
          settle()
        },
      }
    },
  }
}
