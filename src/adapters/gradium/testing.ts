import type { AdapterDeps, Logger } from '@core/contracts'
import { encodeWav } from './audio'
import type { WebSocketConstructorLike, WebSocketLike } from './options'

/** Fakes shared by this adapter's tests. Nothing here touches the network. */

export interface LogLine {
  level: 'info' | 'warn' | 'error'
  message: string
  fields: Record<string, string | number | boolean | undefined> | undefined
}

export function recordingLogger(): Logger & { lines: LogLine[] } {
  const lines: LogLine[] = []
  return {
    lines,
    info: (message, fields) => lines.push({ level: 'info', message, fields }),
    warn: (message, fields) => lines.push({ level: 'warn', message, fields }),
    error: (message, fields) => lines.push({ level: 'error', message, fields }),
  }
}

export function fakeDeps(logger: Logger = recordingLogger()): AdapterDeps {
  return { logger, clock: { now: () => new Date('2026-11-28T10:00:00Z') } }
}

export interface RecordedRequest {
  url: URL
  method: string
  headers: Record<string, string>
  body: Uint8Array | string | undefined
  redirect: string | undefined
}

/** A fetch that records each request and answers from a list of scripted responses, in order. */
export function scriptedFetch(responses: (() => Response)[]): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = []
  let next = 0
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value
    })
    const body = init?.body
    requests.push({
      url: new URL(input instanceof Request ? input.url : input.toString()),
      method: init?.method ?? 'GET',
      headers,
      body: typeof body === 'string' || body instanceof Uint8Array ? body : undefined,
      redirect: init?.redirect,
    })
    const make = responses[next]
    next += 1
    if (make === undefined) throw new Error('No scripted response left')
    return make()
  }
  return { fetch: fake, requests }
}

export function ndjson(lines: unknown[], init: ResponseInit = {}): Response {
  const body = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' }, ...init })
}

/** Mono 16-bit PCM with a quiet sine tone. */
export function tonePcm(sampleRate: number, seconds: number, frequency = 440): Uint8Array {
  const samples = Math.round(sampleRate * seconds)
  const bytes = new Uint8Array(samples * 2)
  const view = new DataView(bytes.buffer)
  for (let index = 0; index < samples; index += 1) {
    view.setInt16(index * 2, Math.round(Math.sin((2 * Math.PI * frequency * index) / sampleRate) * 8000), true)
  }
  return bytes
}

export function toneWav(sampleRate: number, seconds: number, channels = 1): Uint8Array {
  const mono = tonePcm(sampleRate, seconds)
  if (channels === 1) return encodeWav(mono, sampleRate)
  // Interleave the same samples into every channel.
  const interleaved = new Uint8Array(mono.byteLength * channels)
  for (let sample = 0; sample < mono.byteLength / 2; sample += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      interleaved[(sample * channels + channel) * 2] = mono[sample * 2] ?? 0
      interleaved[(sample * channels + channel) * 2 + 1] = mono[sample * 2 + 1] ?? 0
    }
  }
  return encodeWav(interleaved, sampleRate, channels)
}

/** A minimal Ogg page holding an OpusHead packet (RFC 7845), enough for the container checks. */
export function fakeOggOpus(channels = 1, granule = 48_000n * 3n + 312n): Uint8Array {
  const head = new Uint8Array(19)
  head.set(new TextEncoder().encode('OpusHead'), 0)
  head[8] = 1
  head[9] = channels
  new DataView(head.buffer).setUint16(10, 312, true)
  new DataView(head.buffer).setUint32(12, 48_000, true)
  const page = (granulePosition: bigint, payload: Uint8Array): Uint8Array => {
    const bytes = new Uint8Array(27 + 1 + payload.byteLength)
    bytes.set(new TextEncoder().encode('OggS'), 0)
    new DataView(bytes.buffer).setBigUint64(6, granulePosition, true)
    bytes[26] = 1
    bytes[27] = payload.byteLength
    bytes.set(payload, 28)
    return bytes
  }
  const first = page(0n, head)
  const last = page(granule, new Uint8Array(10))
  const joined = new Uint8Array(first.byteLength + last.byteLength)
  joined.set(first, 0)
  joined.set(last, first.byteLength)
  return joined
}

export class FakeSocket implements WebSocketLike {
  readyState = 0
  bufferedAmount = 0
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null
  readonly sent: string[] = []
  closeCalls = 0

  constructor(
    readonly url: string,
    readonly init: { headers: Record<string, string> },
  ) {}

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('not open')
    this.sent.push(data)
  }

  close(): void {
    this.closeCalls += 1
    this.readyState = 3
  }

  // ---- driven by the test ----

  open(): void {
    this.readyState = 1
    this.onopen?.({})
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) })
  }

  fail(): void {
    this.onerror?.({})
  }

  serverClose(code: number, reason = ''): void {
    this.readyState = 3
    this.onclose?.({ code, reason })
  }

  messages(): { type?: unknown; [key: string]: unknown }[] {
    return this.sent.map((text) => JSON.parse(text) as { type?: unknown })
  }
}

export function fakeSocketClass(): { WebSocket: WebSocketConstructorLike; sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = []
  class Recorded extends FakeSocket {
    constructor(url: string, init: { headers: Record<string, string> }) {
      super(url, init)
      sockets.push(this)
    }
  }
  return { WebSocket: Recorded, sockets }
}
