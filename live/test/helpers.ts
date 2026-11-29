import type {
  BrainFactory,
  LiveClientMessage,
  LiveConfig,
  LiveInspectionResult,
  LiveProgressEvent,
  LiveServerMessage,
  LiveSessionSink,
  LiveSocket,
  LiveMediaRoom,
  Logger,
  VoiceIn,
  VoiceOut,
} from '../src/types.ts'
import type { OpenConversation } from '../src/brain/conversation.ts'
import { defaultConfig } from '../src/config.ts'
import { LiveInspectionManager } from '../src/service.ts'
import { createMockBrain } from '../src/brain/mock.ts'
import { createMockVoiceIn, createMockVoiceOut } from '../src/voice/mock.ts'

/** A tiny valid JPEG header followed by filler; enough for the still check (FF D8 FF). */
export const TINY_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]).toString('base64')

export function testConfig(over: Partial<LiveConfig> = {}): LiveConfig {
  return defaultConfig({
    tickMs: 15,
    observeEveryMs: 15,
    watchWindowMs: 60_000,
    captureTimeoutMs: 400,
    helloTimeoutMs: 300,
    resumeGraceSeconds: 0.25,
    brainTimeoutMs: 1_000,
    mockMsPerChar: 0,
    ...over,
  })
}

export interface LogLine {
  level: string
  msg: string
  meta?: Record<string, unknown>
}

export function memoryLogger(): Logger & { lines: LogLine[] } {
  const lines: LogLine[] = []
  const add = (level: string) => (msg: string, meta?: Record<string, unknown>) => void lines.push({ level, msg, meta })
  return { lines, debug: add('debug'), info: add('info'), warn: add('warn'), error: add('error') }
}

export function memorySink(): LiveSessionSink & { results: LiveInspectionResult[]; events: LiveProgressEvent[]; media: { mime: string; kind: string; bytes: number }[]; done: Promise<LiveInspectionResult> } {
  const results: LiveInspectionResult[] = []
  const events: LiveProgressEvent[] = []
  const media: { mime: string; kind: string; bytes: number }[] = []
  let resolve!: (r: LiveInspectionResult) => void
  const done = new Promise<LiveInspectionResult>((r) => (resolve = r))
  return {
    results,
    events,
    media,
    done,
    async storeMedia({ bytes, mime, kind }) {
      media.push({ mime, kind, bytes: bytes.byteLength })
      return { mediaRef: `mem:${media.length}` }
    },
    async loadMedia() {
      return undefined
    },
    progress(e) {
      events.push(e)
    },
    async completed(r) {
      results.push(r)
      resolve(r)
    },
  }
}

export class FakeSocket implements LiveSocket {
  sent: (LiveServerMessage | Uint8Array)[] = []
  closedWith: number | null = null
  private handler: ((m: LiveClientMessage | Uint8Array) => void) | null = null
  private closeHandlers: (() => void)[] = []
  private waiters: { pred: (m: LiveServerMessage) => boolean; resolve: (m: LiveServerMessage) => void }[] = []
  onServer: ((m: LiveServerMessage) => void) | null = null

  send(message: LiveServerMessage | Uint8Array): void {
    this.sent.push(message)
    if (message instanceof Uint8Array) return
    this.onServer?.(message)
    for (const w of [...this.waiters]) {
      if (w.pred(message)) {
        this.waiters.splice(this.waiters.indexOf(w), 1)
        w.resolve(message)
      }
    }
  }
  onMessage(h: (m: LiveClientMessage | Uint8Array) => void): void {
    this.handler = h
  }
  onClose(h: () => void): void {
    this.closeHandlers.push(h)
  }
  close(code?: number): void {
    if (this.closedWith !== null) return
    this.closedWith = code ?? 1000
    for (const h of this.closeHandlers) h()
  }
  /** Guest -> server */
  deliver(m: LiveClientMessage | Uint8Array): void {
    this.handler?.(m)
  }
  json(): LiveServerMessage[] {
    return this.sent.filter((m): m is LiveServerMessage => !(m instanceof Uint8Array))
  }
  waitFor<T extends LiveServerMessage['type']>(type: T, pred: (m: Extract<LiveServerMessage, { type: T }>) => boolean = () => true, ms = 3000): Promise<Extract<LiveServerMessage, { type: T }>> {
    const hit = this.json().find((m) => m.type === type && pred(m as Extract<LiveServerMessage, { type: T }>))
    if (hit) return Promise.resolve(hit as Extract<LiveServerMessage, { type: T }>)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const last = this.json().slice(-6).map((m) => m.type + (m.type === 'caption' ? `:${m.text.slice(0, 30)}` : '')).join(' | ')
        reject(new Error(`timeout waiting for ${type}; last sent: ${last}`))
      }, ms)
      this.waiters.push({
        pred: (m) => m.type === type && pred(m as Extract<LiveServerMessage, { type: T }>),
        resolve: (m) => {
          clearTimeout(timer)
          resolve(m as Extract<LiveServerMessage, { type: T }>)
        },
      })
    })
  }
  asContract(): LiveSocket {
    return this
  }
}

export function makeManager(opts: { config?: LiveConfig; openConversation?: OpenConversation; brainFactory?: BrainFactory; room?: LiveMediaRoom; voiceIn?: VoiceIn; voiceOut?: VoiceOut } = {}) {
  const config = opts.config ?? testConfig()
  const sink = memorySink()
  const logger = memoryLogger()
  const manager = new LiveInspectionManager({
    config,
    sink,
    logger,
    parts: {
      openConversation: opts.openConversation,
      brainFactory: opts.brainFactory ?? ((b) => createMockBrain(b)),
      voiceIn: opts.voiceIn ?? createMockVoiceIn(),
      voiceOut: opts.voiceOut ?? createMockVoiceOut({ msPerChar: 0 }),
      ...(opts.room ? { room: opts.room } : {}),
    },
  })
  return { manager, sink, logger, config }
}

export function hello(token: string, recording = true): LiveClientMessage {
  return { type: 'hello', sessionToken: token, consent: { recording }, capabilities: { camera: true, microphone: true } }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
