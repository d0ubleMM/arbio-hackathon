import type { ChannelMediaRef, Logger } from '@core/contracts'
import { VonageError } from './errors'
import { classifyStatus, networkError, type Fetch } from './http'

/**
 * Download of inbound media (photos, voice notes, videos of finished work).
 *
 * The URL comes out of a webhook body, so it is untrusted: a forged webhook could point this server at an
 * internal address. Nothing is fetched unless the URL is https on a host of the provider.
 *
 * From the docs (https://developer.vonage.com/en/messages/concepts/secure-inbound-media and the Messages
 * API reference): media lives at https://api.nexmo.com/v3/media/<id> or a regional host such as
 * https://api-us.nexmo.com/v3/media/<id>, stays for 48 hours and is readable with a plain GET; once
 * "Secure Inbound Media" is switched on for the application the GET needs "Authorization: Bearer <JWT>".
 */

/** The only hosts media is ever fetched from: subdomains of the provider's two domains. */
export const VONAGE_MEDIA_HOST_SUFFIXES = ['.nexmo.com', '.vonage.com'] as const

/** The application JWT is sent only to the documented media endpoint on an API host ("api", "api-us", ...). */
const API_HOST_LABEL = /^api(-[a-z0-9]{1,8}){0,3}$/
const MEDIA_PATH = /^\/v\d{1,2}\/media\/[^/]/

/** WhatsApp caps video and audio at 16 MB; the default leaves some room above that. */
export const DEFAULT_MAX_MEDIA_BYTES = 20 * 1024 * 1024
export const DEFAULT_MEDIA_TIMEOUT_MS = 30_000

const MAX_REDIRECTS = 3
const OPERATION = 'media.download'

export interface MediaDownloadOptions {
  maxBytes?: number
  timeoutMs?: number
}

export interface MediaDownloadDeps {
  fetch: Fetch
  logger: Logger
  /** Bearer header of the application, or undefined when no private key is available. */
  authorization: () => string | undefined
}

/** The parsed URL if media may be fetched from it, otherwise undefined. */
export function allowedMediaUrl(value: string): URL | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return undefined
  return providerLabel(url) === undefined ? undefined : url
}

/** The part of the host name in front of the provider domain, e.g. "api-us" for api-us.nexmo.com. */
function providerLabel(url: URL): string | undefined {
  const host = url.hostname.toLowerCase()
  const suffix = VONAGE_MEDIA_HOST_SUFFIXES.find((candidate) => host.endsWith(candidate))
  if (suffix === undefined || host.length === suffix.length) return undefined
  return host.slice(0, -suffix.length)
}

function isMediaEndpoint(url: URL): boolean {
  const label = providerLabel(url)
  return label !== undefined && API_HOST_LABEL.test(label) && MEDIA_PATH.test(url.pathname)
}

function rejected(code: string): VonageError {
  return new VonageError({ kind: 'media_rejected', retryable: false, operation: OPERATION, code })
}

export function createMediaDownloader(deps: MediaDownloadDeps, options: MediaDownloadOptions = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_MEDIA_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS

  async function get(url: URL, authorization: string | undefined, signal: AbortSignal): Promise<Response> {
    try {
      return await deps.fetch(url.href, {
        method: 'GET',
        headers: authorization === undefined ? {} : { Authorization: authorization },
        // Redirects are followed by hand so that every hop passes the allow-list.
        redirect: 'manual',
        signal,
      })
    } catch (error) {
      throw networkError(OPERATION, error)
    }
  }

  /**
   * Authenticated as documented where a key is available. Media that is not bound to our application
   * (the shared sandbox) may refuse a foreign token although it is public, hence the second try without.
   */
  async function open(url: URL, signal: AbortSignal): Promise<Response> {
    const authorization = isMediaEndpoint(url) ? deps.authorization() : undefined
    const first = await get(url, authorization, signal)
    if (authorization === undefined || (first.status !== 401 && first.status !== 403)) return first
    await discard(first)
    return get(url, undefined, signal)
  }

  async function openFollowingRedirects(start: URL, signal: AbortSignal): Promise<Response> {
    let url = start
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await open(url, signal)
      if (response.status < 300 || response.status >= 400) return response
      const next = redirectTarget(response, url)
      await discard(response)
      if (next === undefined) throw refuse('redirect_not_allowed')
      url = next
    }
    throw refuse('too_many_redirects')
  }

  function refuse(code: string): VonageError {
    deps.logger.warn('vonage media download refused', { reason: code })
    return rejected(code)
  }

  return async function downloadMedia(ref: ChannelMediaRef): Promise<{ bytes: Uint8Array; mime: string }> {
    const url = allowedMediaUrl(ref.url)
    if (url === undefined) throw refuse('url_not_allowed')
    const response = await openFollowingRedirects(url, AbortSignal.timeout(timeoutMs))
    if (response.status < 200 || response.status >= 300) {
      await discard(response)
      // Links die after 48 hours; a missing file will not come back.
      const gone = response.status === 404 || response.status === 410
      throw new VonageError({
        ...classifyStatus(response.status),
        operation: OPERATION,
        status: response.status,
        code: gone ? 'media_gone' : undefined,
      })
    }
    const bytes = await readLimited(response, maxBytes, refuse)
    return { bytes, mime: mimeOf(response, ref) }
  }
}

function redirectTarget(response: Response, from: URL): URL | undefined {
  const location = response.headers.get('location')
  if (location === null) return undefined
  try {
    return allowedMediaUrl(new URL(location, from).href)
  } catch {
    return undefined
  }
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Nothing to do: the body is not needed.
  }
}

async function readLimited(response: Response, maxBytes: number, refuse: (code: string) => VonageError): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discard(response)
    throw refuse('too_large')
  }
  if (response.body === null) return new Uint8Array(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  // The declared length is only a hint, so the limit is enforced on what actually arrives.
  for (;;) {
    const { done, value } = await readChunk(reader)
    if (done || value === undefined) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw refuse('too_large')
    }
    chunks.push(value)
  }
  return concat(chunks, total)
}

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>) {
  try {
    return await reader.read()
  } catch (error) {
    throw networkError(OPERATION, error)
  }
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

const MIME = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/

/** The served type without parameters ("audio/ogg; codecs=opus" -> "audio/ogg"). Content is checked again downstream. */
function mimeOf(response: Response, ref: ChannelMediaRef): string {
  const served = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (served !== undefined && MIME.test(served)) return served
  return ref.mime ?? 'application/octet-stream'
}
