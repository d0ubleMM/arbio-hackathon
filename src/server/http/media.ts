import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import { MAX_TRANSCODE_INPUT_BYTES } from '../../adapters/gemini/transcode'
import type { MediaId, MediaStore } from '@core/contracts'
import type { AppEnv } from './types'
import { fail, rateLimited } from './respond'
import { isVerifiedPhotoDigest, prepareStoredPhoto } from '../engine/io/photo-metadata'
import { PhotoPreparationBusy } from '../engine/io/photo-capacity'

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

async function verifiedPhoto(media: MediaStore, id: MediaId, digest: string) {
  const bytes = await media.read(id)
  return bytes && createHash('sha256').update(bytes).digest('hex') === digest ? bytes : undefined
}

// Reserve the read before loading any bytes. A cold case gallery can wait for two
// bounded workers without keeping dozens of full-resolution photos in memory.
let activePhotoReads = 0
const waitingPhotoReads: Array<() => void> = []
async function withLegacyPhotoSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activePhotoReads < 2) activePhotoReads++
  else {
    if (waitingPhotoReads.length >= 16) throw new PhotoPreparationBusy()
    await new Promise<void>(resolve => waitingPhotoReads.push(resolve))
  }
  try { return await work() }
  finally {
    const next = waitingPhotoReads.shift()
    if (next) next()
    else activePhotoReads--
  }
}

export async function serveMedia(
  c: Context<AppEnv>,
  media: MediaStore,
  mediaId: MediaId,
  cache: 'no-store' | 'short' = 'no-store',
): Promise<Response> {
  const meta = await media.getMeta(mediaId)
  if (!meta) return fail(c, 'not_found')
  // Historical receipts bind the original bytes. Only the sanitized representation is served.
  let derivative: Awaited<ReturnType<typeof prepareStoredPhoto>>
  if (meta.kind === 'photo' && !isVerifiedPhotoDigest(meta.mime, meta.sha256)) {
    if (meta.bytes > MAX_TRANSCODE_INPUT_BYTES) return fail(c, 'unavailable')
    try {
      const photo = await withLegacyPhotoSlot(async () => {
        if (c.req.raw.signal.aborted) return
        const original = media.readRange ? await media.readRange(mediaId, 0, meta.bytes, meta.sha256) : await verifiedPhoto(media, mediaId, meta.sha256)
        if (!original) return
        return { derivative: await prepareStoredPhoto(original, meta.mime) }
      })
      if (!photo) return fail(c, 'not_found')
      derivative = photo.derivative
      if (!derivative) return fail(c, 'unavailable')
    } catch (error) {
      if (error instanceof PhotoPreparationBusy) return rateLimited(c, 5)
      throw error
    }
  }
  const size = derivative?.bytes.length ?? meta.bytes
  const headers = mediaHeaders(derivative?.mime ?? meta.mime, cache)
  const range = byteRange(c.req.header('range'), size)
  const bodyWanted = c.req.raw.method !== 'HEAD' && range !== 'invalid'
  const start = bodyWanted && range ? range.start : 0
  const end = bodyWanted ? (range ? range.end + 1 : size) : 0
  let bytes
  if (derivative) bytes = derivative.bytes.subarray(start, end)
  else if (media.readRange) bytes = await media.readRange(mediaId, start, end, bodyWanted && meta.kind === 'photo' ? meta.sha256 : undefined)
  else {
    const original = meta.kind === 'photo' ? await verifiedPhoto(media, mediaId, meta.sha256) : await media.read(mediaId)
    bytes = original?.subarray(start, end)
  }
  if (!bytes) return fail(c, 'not_found')
  if (range === 'invalid') return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } })
  if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`
  headers['Content-Length'] = String(range ? range.end - range.start + 1 : size)
  return new Response(bodyWanted ? bytes : null, { status: range ? 206 : 200, headers })
}
