import type { Context } from 'hono'
import type { z } from 'zod'
import type { AppEnv } from './types'
import { fail } from './respond'

/** JSON bodies are small: views and answers, never files. */
export const MAX_JSON_BYTES = 64 * 1024

export type BodyResult = { ok: true; bytes: Uint8Array } | { ok: false; reason: 'too_large' | 'unreadable' }

/**
 * Reads the raw body and stops as soon as it grows past maxBytes, so an oversized upload is never held in
 * memory. A declared Content-Length above the limit is refused before reading.
 */
export async function readLimited(request: Request, maxBytes: number, signal?: AbortSignal): Promise<BodyResult> {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, reason: 'too_large' }
  if (request.body === null) return { ok: true, bytes: new Uint8Array(0) }
  const reader = request.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    for (;;) {
      const { done, value } = await reader.read()
      if (signal?.aborted) return { ok: false, reason: 'unreadable' }
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        if (signal) cancel()
        else await reader.cancel().catch(() => undefined)
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(value)
    }
  } catch {
    return { ok: false, reason: 'unreadable' }
  } finally {
    signal?.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  return { ok: true, bytes: concat(chunks, size) }
}

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export function mediaType(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

/**
 * Parses and validates a JSON body. Returns the data or the error response to send. An empty body counts as
 * {} so that routes without a request type accept a bare POST. Validation errors are never echoed.
 */
export async function readJson<S extends z.ZodType>(
  c: Context<AppEnv>,
  schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; response: Response }> {
  const body = await readLimited(c.req.raw, MAX_JSON_BYTES)
  if (!body.ok) return { ok: false, response: fail(c, body.reason === 'too_large' ? 'too_large' : 'invalid_request') }
  let raw: unknown = {}
  if (body.bytes.byteLength > 0) {
    if (mediaType(c.req.header('content-type')) !== 'application/json') return { ok: false, response: fail(c, 'invalid_request', 415) }
    try {
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.bytes))
    } catch {
      return { ok: false, response: fail(c, 'invalid_request') }
    }
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) return { ok: false, response: fail(c, 'invalid_request') }
  return { ok: true, data: parsed.data }
}
