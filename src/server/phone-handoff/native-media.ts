import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import { PcmFramer } from '../../adapters/gradium/audio'
import { attachRoomAudioWebSocket, type RoomAudioEndpoint } from '../../../live/src/room-socket.ts'

import { NATIVE_MEDIA_PATH } from './provider'
export { NATIVE_MEDIA_PATH }
const rate = 16_000
const frameMs = 20
const frameBytes = ((rate * frameMs) / 1000) * 2
const maxFrames = 30_000 / frameMs
const playbackAckMs = 2000

export interface NativeMedia {
  write(pcm16le: Uint8Array, rate: number): void
  /** Finish queued speech on a normal end; clear or close immediately cancels the wait. */
  flushPlayback?(stillAuthorized?: () => boolean): Promise<void>
  clear(): void
  onAudio(handler: (pcm16le: Uint8Array) => void): void
  onDigit(handler: (digit: string) => void): void
  onClose(handler: () => void): void
  close(): void
}

type Socket = Parameters<RoomAudioEndpoint['acceptAudioSocket']>[1]
type Activate = (media: NativeMedia) => void

function receive(socket: Socket, activate: Activate) {
  let ready = false
  let ended = false
  let audioHandler: ((audio: Uint8Array) => void) | undefined
  let digitHandler: ((digit: string) => void) | undefined
  const closeHandlers = new Set<() => void>()
  const frames: Uint8Array[] = []
  let framer: PcmFramer | undefined
  let sourceRate = 0
  let timer: NodeJS.Timeout | undefined
  let stalledSince: number | undefined
  let lastWrite = 0
  let nextFrameAt = 0
  let hasPlayback = false
  let drain:
    | {
        done: Promise<void>
        resolve(): void
        authorized?: () => boolean
        latestEnd: number
        deadline: number
        marker?: string
      }
    | undefined
  const hello = setTimeout(() => stop(1008), 3000).unref()

  function finishDrain() {
    hasPlayback = false
    const waiting = drain
    drain = undefined
    waiting?.resolve()
  }

  function drainDeadline(now: number, latestEnd: number) {
    // At most one partial frame remains in the framer. Include scheduled playback, then allow
    // a short response window for the provider. Late writes never extend the overall queue limit.
    return Math.min(latestEnd, now + (frames.length + 1) * frameMs + playbackAckMs)
  }

  function canDrain() {
    try {
      return !drain || (performance.now() < drain.deadline && (drain.authorized?.() ?? true))
    } catch {
      return false
    }
  }

  function resetPlayback() {
    finishDrain()
    clearTimeout(timer)
    timer = undefined
    frames.length = 0
    framer = undefined
    stalledSince = undefined
    nextFrameAt = 0
  }

  function stop(code?: number) {
    if (ended) return
    ended = true
    clearTimeout(hello)
    resetPlayback()
    audioHandler = undefined
    digitHandler = undefined
    if (code !== undefined && socket.readyState === socket.OPEN) socket.close(code)
    for (const notify of closeHandlers) {
      try {
        notify()
      } catch {
        /* Notify the other owners even if one has already shut down. */
      }
    }
    closeHandlers.clear()
  }

  function padTail() {
    const tail = framer?.drain()
    if (tail?.length) {
      const frame = new Uint8Array(frameBytes)
      frame.set(tail)
      frames.push(frame)
    }
  }

  function schedule() {
    if (timer) return
    const now = performance.now()
    nextFrameAt = Math.max(now + frameMs / 2, nextFrameAt + frameMs)
    timer = setTimeout(tick, Math.ceil(nextFrameAt - now)).unref()
  }

  function tick() {
    timer = undefined
    if (ended || socket.readyState !== socket.OPEN) return stop()
    const now = performance.now()
    if (!canDrain()) return media.clear()
    if (socket.bufferedAmount > 8 * frameBytes) {
      stalledSince ??= now
      if (now - stalledSince > 2000) return stop(1013)
      return schedule()
    }
    stalledSince = undefined
    if (!frames.length) {
      // Streaming writes may split a sample or a frame. Pad the final short frame after an idle gap.
      if (!drain && now - lastWrite < 2 * frameMs) return schedule()
      padTail()
    }
    const frame = frames.shift()
    if (!frame) {
      if (!drain) return
      // Vonage echoes this payload after the preceding audio has actually played to the caller.
      if (!drain.marker) {
        drain.marker = randomUUID()
        drain.deadline = Math.min(drain.latestEnd, now + playbackAckMs)
        socket.send(JSON.stringify({ action: 'notify', payload: { playback: drain.marker } }), (error) => {
          if (error) stop(1011)
        })
      }
      return schedule() // Consent and the overall deadline still apply while waiting for the peer.
    }
    socket.send(frame, { binary: true }, (error) => {
      if (error) stop(1011)
    })
    schedule()
  }

  const media: NativeMedia = {
    write(pcm, inputRate) {
      if (ended || !pcm.byteLength) return
      if (!Number.isInteger(inputRate) || inputRate < 8000 || inputRate > 96_000) return stop(1003)
      const samplesPerFrame = (inputRate * frameMs) / 1000
      if (frames.length + Math.ceil(pcm.byteLength / (samplesPerFrame * 2)) > maxFrames) return stop(1013)
      if (!framer || inputRate !== sourceRate) {
        padTail()
        framer = new PcmFramer(inputRate, rate, frameMs)
        sourceRate = inputRate
      }
      // Keep the shared framer's working buffer small even when the speech service returns a whole sentence.
      const chunkBytes = 2 * Math.ceil(samplesPerFrame)
      for (let i = 0; i < pcm.length; i += chunkBytes) {
        frames.push(...framer.push(pcm.subarray(i, i + chunkBytes)))
      }
      if (frames.length > maxFrames) return stop(1013)
      hasPlayback = true
      lastWrite = performance.now()
      if (drain) {
        drain.marker = undefined // A late write needs a new acknowledgement after that frame.
        drain.deadline = drainDeadline(lastWrite, drain.latestEnd)
      }
      schedule()
    },
    flushPlayback(stillAuthorized) {
      if (ended || !hasPlayback) return Promise.resolve()
      if (drain) return drain.done
      let resolve!: () => void
      const done = new Promise<void>((end) => {
        resolve = end
      })
      const now = performance.now()
      const latestEnd = now + maxFrames * frameMs + playbackAckMs
      drain = { done, resolve, authorized: stillAuthorized, latestEnd, deadline: drainDeadline(now, latestEnd) }
      if (!canDrain()) media.clear()
      else schedule()
      return done
    },
    clear() {
      if (ended) return
      resetPlayback()
      socket.send(JSON.stringify({ action: 'clear' }), (error) => {
        if (error) stop(1011)
      })
    },
    onAudio(handler) {
      if (!ended) audioHandler = handler
    },
    onDigit(handler) {
      if (!ended) digitHandler = handler
    },
    onClose(handler) {
      if (ended) handler()
      else closeHandlers.add(handler)
    },
    close() {
      stop(1000)
    },
  }

  let lastMessage = performance.now()
  let credits = 50 // A second of jitter. Audio is charged by duration and control traffic by message.
  socket.on('error', () => stop(1011))
  socket.on('close', () => stop())
  socket.on('message', (raw, binary) => {
    if (ended) return
    const bytes = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    const now = performance.now()
    credits = Math.min(50, credits + (now - lastMessage) / frameMs)
    lastMessage = now
    // Reserve room for occasional DTMF/clear acknowledgements in an otherwise real-time stream.
    credits -= binary ? Math.max(0.25, bytes.byteLength / frameBytes) : 0.25
    if (credits < 0) return stop(1008)
    try {
      if (binary) {
        if (!ready) return stop(1002)
        if (!bytes.length || bytes.length % 2 || bytes.length > 4 * frameBytes) return stop(1003)
        audioHandler?.(bytes)
        return
      }
      let notice: {
        event?: unknown
        digit?: unknown
        payload?: { playback?: unknown } | null
        'content-type'?: unknown
      } | null
      try {
        notice = JSON.parse(bytes.toString('utf8'))
      } catch {
        return stop(1002)
      }
      if (!notice || typeof notice.event !== 'string') return stop(1002)
      if (!ready) {
        if (notice.event !== 'websocket:connected' || notice['content-type'] !== 'audio/l16;rate=16000')
          return stop(1003)
        clearTimeout(hello)
        ready = true
        void Promise.resolve(activate(media)).catch(() => stop(1011))
      } else if (notice.event === 'websocket:connected') {
        stop(1002)
      } else if (notice.event === 'websocket:dtmf') {
        if (typeof notice.digit === 'string' && /^[0-9*#]$/.test(notice.digit)) digitHandler?.(notice.digit)
      } else if (
        notice.event === 'websocket:notify' &&
        drain?.marker &&
        notice.payload?.playback === drain.marker
      ) {
        if (canDrain()) finishDrain()
        else media.clear()
      } else if (notice.event === 'websocket:disconnected') {
        stop(1000)
      }
      // Other control notices include playback acknowledgements. Only PCM reaches onAudio.
    } catch {
      stop(1011)
    }
  })
}

/** Mount on the upgrade guard's relay. The owner atomically claims the single-use token in authorize. */
export function attachNativeMedia(server: Server, authorize: (bearerToken: string) => Activate | undefined) {
  const grants = new WeakMap<Parameters<RoomAudioEndpoint['verifyAudioUpgrade']>[0], Activate>()
  return attachRoomAudioWebSocket(
    server,
    {
      verifyAudioUpgrade(headers) {
        // Vonage custom authorization copies the complete configured value into the HTTP header verbatim.
        const match = /^Bearer ([A-Za-z0-9._~+/-]{1,512}={0,2})$/i.exec(headers.authorization ?? '')
        if (!match) return false
        const activate = authorize(match[1])
        if (!activate) return false
        grants.set(headers, activate)
        return true
      },
      acceptAudioSocket(headers, socket) {
        const activate = grants.get(headers)
        grants.delete(headers)
        if (activate) receive(socket, activate)
        else socket.close(1008)
      },
    },
    { path: NATIVE_MEDIA_PATH, maxPayloadBytes: 4096 },
  )
}
