import { asId } from '@core/contracts'
import type { AdapterDeps, FactSpec, GeminiConfig, Logger, MediaId, MediaInput, RedactedText } from '@core/contracts'
import type { DecisionRequest, DecisionResult, GeminiApi, InputPart, InteractionRequest, InteractionResult } from './client'

/**
 * Fakes for the tests of this directory. Nothing here talks to a network. Not part of the adapter's
 * public surface and not imported by production code.
 */

/** Recognisable on purpose: tests search logs, errors and objects for it. */
export const TEST_API_KEY = 'test-key-DO-NOT-LEAK-7f3a'

export const TEST_CONFIG: GeminiConfig = { apiKey: TEST_API_KEY, modelFast: 'fast-model', modelStrong: 'strong-model' }

export interface LogLine {
  level: 'info' | 'warn' | 'error'
  message: string
  fields?: Record<string, string | number | boolean | undefined>
}

export function fakeLogger(): Logger & { lines: LogLine[] } {
  const lines: LogLine[] = []
  return {
    lines,
    info: (message, fields) => void lines.push({ level: 'info', message, fields }),
    warn: (message, fields) => void lines.push({ level: 'warn', message, fields }),
    error: (message, fields) => void lines.push({ level: 'error', message, fields }),
  }
}

export function fakeDeps(now = '2026-11-28T13:05:00.000Z'): AdapterDeps & { logger: ReturnType<typeof fakeLogger> } {
  return { logger: fakeLogger(), clock: { now: () => new Date(now) } }
}

/** What a fake answers: a value (the JSON the model "wrote"), a ready result, or a function that may throw or hang. */
type Reply<Request, Result> = Result | ((request: Request, signal: AbortSignal) => Result | Promise<Result>)

export interface FakeApi extends GeminiApi {
  interactions: InteractionRequest[]
  decisions: DecisionRequest[]
  uploads: { bytes: number; mimeType: string }[]
  deleted: string[]
}

export interface FakeApiScript {
  /** Replies to createInteraction in order; the last one repeats. */
  interactions?: Reply<InteractionRequest, InteractionResult>[]
  decisions?: Reply<DecisionRequest, DecisionResult>[]
  /** false: the client has no Files API, everything goes inline. */
  files?: boolean
}

function nextReply<T>(replies: T[] | undefined, index: number): T {
  const reply = replies?.[Math.min(index, (replies?.length ?? 1) - 1)]
  if (reply === undefined) throw new Error('fake api: no reply scripted')
  return reply
}

async function resolveReply<Request, Result>(reply: Reply<Request, Result>, request: Request, signal: AbortSignal): Promise<Result> {
  return typeof reply === 'function' ? (reply as (request: Request, signal: AbortSignal) => Result | Promise<Result>)(request, signal) : reply
}

export function fakeApi(script: FakeApiScript = {}): FakeApi {
  const api: FakeApi = {
    interactions: [],
    decisions: [],
    uploads: [],
    deleted: [],
    async createInteraction(request, { signal }) {
      api.interactions.push(request)
      return resolveReply(nextReply(script.interactions, api.interactions.length - 1), request, signal)
    },
    async createDecision(request, { signal }) {
      api.decisions.push(request)
      return resolveReply(nextReply(script.decisions, api.decisions.length - 1), request, signal)
    },
  }
  if (script.files !== false) {
    api.uploadFile = async (file) => {
      api.uploads.push({ bytes: file.bytes.byteLength, mimeType: file.mimeType })
      return { name: `files/f${api.uploads.length}`, uri: `https://files.example/f${api.uploads.length}` }
    }
    api.deleteFile = async (name) => void api.deleted.push(name)
  }
  return api
}

/** A completed answer whose text is the given value as JSON. */
export function answer(value: unknown): InteractionResult {
  return { status: 'completed', text: JSON.stringify(value) }
}

/** Never answers; rejects when the call is aborted, like a hanging connection. */
export function hang<Result>(): (request: unknown, signal: AbortSignal) => Promise<Result> {
  return (_request, signal) =>
    new Promise<Result>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
}

/** An error shaped like the SDK's: a status and the provider's error body as a JSON string. */
export function httpError(status: number, code = 'api_error', message = 'provider message that must not be logged'): Error {
  return Object.assign(new Error(`${status} ${message}`), { status, body: JSON.stringify({ error: { code, message } }) })
}

/** All text parts of a request, in order. */
export function textsOf(request: InteractionRequest): string[] {
  return request.input.filter((part): part is Extract<InputPart, { type: 'text' }> => part.type === 'text').map((part) => part.text)
}

export function redacted(text: string): RedactedText {
  return text as RedactedText
}

export function mediaId(value: string): MediaId {
  return asId<MediaId>(value)
}

/**
 * The smallest file the JPEG metadata stripper follows from start to end: a quantisation table, a frame
 * header, a scan with `scanBytes` bytes of picture data, the end marker. It carries no metadata, so the
 * stripper returns the same bytes. (Photos that cannot be followed are not sent at all.)
 */
export function minimalJpeg(scanBytes = 2): Uint8Array {
  const head = [0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x01, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]
  const bytes = new Uint8Array(head.length + scanBytes + 2)
  bytes.set(head)
  bytes.fill(0x12, head.length, head.length + scanBytes)
  bytes.set([0xff, 0xd9], head.length + scanBytes)
  return bytes
}

export function photo(id: string, extra: Partial<MediaInput> = {}): MediaInput {
  return { mediaId: mediaId(id), mime: 'image/jpeg', bytes: minimalJpeg(), ...extra }
}

export function video(id: string, extra: Partial<MediaInput> = {}): MediaInput {
  return { mediaId: mediaId(id), mime: 'video/mp4', bytes: new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), ...extra }
}

export function spec(key: string, type: FactSpec['type'], extra: Partial<FactSpec> = {}): FactSpec {
  return { key, type, description: `About ${key}.`, source: 'guest', requiredFor: [], ...extra }
}
