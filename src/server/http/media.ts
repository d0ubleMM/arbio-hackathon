import type { Context } from 'hono'
import type { MediaId, MediaStore } from '@core/contracts'
import type { AppEnv } from './types'
import { fail } from './respond'

/**
 * Serves stored media bytes. Always as an attachment with the stored (validated) type, nosniff and a sandbox
 * policy, so a file can be shown in <img>/<video> but never runs as a page. Single byte ranges are supported
 * because Safari refuses to play video without them.
 */

const RANGE = /^bytes=(\d*)-(\d*)$/

function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | undefined {
  if (header === undefined) return undefined
  const match = RANGE.exec(header.trim())
  if (match === null || size === 0) return 'invalid'
  const [, rawStart = '', rawEnd = ''] = match
  if (rawStart === '' && rawEnd === '') return 'invalid'
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    return suffix === 0 ? 'invalid' : { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(rawStart)
  const end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1)
  return start > end || start >= size ? 'invalid' : { start, end }
}

function mediaHeaders(mime: string, cache: 'no-store' | 'short'): Record<string, string> {
  return {
    'Content-Type': mime,
    'Content-Disposition': 'attachment; filename="media"',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': cache === 'no-store' ? 'private, no-store' : 'private, max-age=300',
    'Accept-Ranges': 'bytes',
  }
}

export async function serveMedia(
  c: Context<AppEnv>,
  media: MediaStore,
  mediaId: MediaId,
  cache: 'no-store' | 'short' = 'no-store',
): Promise<Response> {
  const meta = await media.getMeta(mediaId)
  const bytes = meta === undefined ? undefined : await media.read(mediaId)
  if (meta === undefined || bytes === undefined) return fail(c, 'not_found')
  const headers = mediaHeaders(meta.mime, cache)
  const range = byteRange(c.req.header('range'), bytes.byteLength)
  if (range === 'invalid') {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${bytes.byteLength}` } })
  }
  if (range === undefined) {
    return new Response(c.req.method === 'HEAD' ? null : bytes, { status: 200, headers: { ...headers, 'Content-Length': String(bytes.byteLength) } })
  }
  const part = bytes.subarray(range.start, range.end + 1)
  return new Response(c.req.method === 'HEAD' ? null : part, {
    status: 206,
    headers: { ...headers, 'Content-Length': String(part.byteLength), 'Content-Range': `bytes ${range.start}-${range.end}/${bytes.byteLength}` },
  })
}
