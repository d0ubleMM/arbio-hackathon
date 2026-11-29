import { trustedClientIp } from './client-address'
import type { HttpBindings } from '@hono/node-server'
import { loginKeyForProxy } from '../pilot/login-proxy-key'
import { PILOT_DIRECT_COOKIE, noncanonicalPilotLogin, pilotLoginAttestation, pilotPublicHttps, pilotStaffCookieAllowed } from '../pilot/login-transport'
import type { Context, Hono } from 'hono'
import { repairImportMaxBytes } from '../../shared/repair-import'
import { getPath } from 'hono/utils/url'
import { fail, rateLimited } from './respond'
import type { AppEnv } from './types'

/*
 * Reverse proxy from the main server to Codex's pilot service (scripts/arbio-pilot.ts, src/server/pilot), so the
 * main web client can host the pilot's /workload dashboard and /t/:token technician links on one origin.
 *
 * Forwarded: the pilot back office (/api/pilot/*, including the integrated pilot guest API
 * /api/pilot/g/:token/cases/:caseId/* and the staff call API /api/pilot/cases/:caseId/call/*) and the technician
 * links (/api/t/*), the paths docs/PILOT-HANDOFF.md names. Not forwarded: /api/g/*, the main server's guest
 * namespace, so a main guest link never reaches the pilot (also not through a dot segment).
 *
 * Headers: an allowlist (PILOT_REQUEST_HEADERS). Authorization only on the pilot's bearer integrations.
 *
 * Cookies: the authenticated proxy hop uses the historical wire name "arbio_staff". The
 * main browser cookie is never sent to the pilot. In the browser the
 * pilot session lives under its own name, PILOT_BROWSER_COOKIE, limited to /api/pilot, and is renamed on the
 * way in and out; a pilot login therefore cannot overwrite the main back-office session either.
 *
 * Origin: the pilot accepts only its own Host and Origin. Host follows from PILOT_URL; an Origin header from this
 * server's own site is rewritten to the pilot origin, any other Origin passes unchanged and the pilot refuses it.
 */

/** The pilot's documented local address (PILOT_PORT default 8801, loopback bind). */
export const DEFAULT_PILOT_URL = 'http://127.0.0.1:8801'
/** The pilot's staff session cookie as the browser keeps it on this origin. */
export const PILOT_BROWSER_COOKIE = 'arbio_pilot_staff'
/** The pilot's staff session cookie as the pilot reads and sets it. */
const PILOT_COOKIE = 'arbio_staff'
const PILOT_COOKIE_PATH = '/api/pilot'
/** Default for all pilot requests except a technician's work-video upload. */
export const MAX_PILOT_BODY_BYTES = 20 * 1024 * 1024
const CAMERA_FRAME_BYTES = 1024 * 1024
const CAMERA_FRAME_PATH = /^\/api\/pilot\/g\/[^/]+\/cases\/[^/]+\/pilot\/realtime\/still\/?$/

const PREFIXES = ['/api/pilot/', '/api/t/']
const REPAIR_VIDEO_UPLOAD = /^\/api\/t\/[A-Za-z0-9_-]{43}\/video$/

export function isPilotApiPath(path: string): boolean {
  return path === '/api/pilot' || PREFIXES.some((prefix) => path.startsWith(prefix))
}

/**
 * Request headers the pilot needs. Everything else (addresses, the main cookies, auth headers) stays here. Keep in
 * step with the Vite dev proxy's list (web/src/app/pilotProxyRules.ts); the test compares them.
 */
export const PILOT_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'x-requested-with', 'x-arbio-read-router',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since',
  'user-agent',
  // Retries of guest messages, uploads and staff decisions (the pilot deduplicates by it).
  'idempotency-key',
  // The language of a spoken repair report.
  'content-language',
  // A voice turn of a call: which call, which turn, which question it answers.
  'x-call-id',
  'x-turn-id',
  'x-question-id',
] as const

const ENTRY_CONSENT_RECEIPT = /^\/api\/pilot\/integrations\/jobs\/[^/]+\/entry-consent$/

/**
 * Whether Authorization goes to the pilot: only its bearer integrations read it (src/server/pilot/app.ts), the
 * meeting import, the job webhook and the read-only entry consent receipt of a job. Stripped everywhere else.
 */
export function pilotAuthorizationAllowed(method: string, path: string): boolean {
  const verb = method.toUpperCase()
  if (path === '/api/pilot/integrations/meetings' || path === '/api/pilot/integrations/jobs') return verb === 'POST'
  return ENTRY_CONSENT_RECEIPT.test(path) && (verb === 'GET' || verb === 'HEAD')
}

/** Response headers that describe the hop, not the content, or that this proxy rewrites itself. */
const DROPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'set-cookie',
  'location',
])

function cookieValue(header: string | null, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return undefined
}

/** The Cookie header for the pilot: its own session only, under the name the pilot reads. */
export function pilotCookieHeader(browserCookie: string | null | undefined): string | undefined {
  const value = cookieValue(browserCookie ?? null, PILOT_BROWSER_COOKIE)
  return value ? `${PILOT_COOKIE}=${value}` : undefined
}

/**
 * A Set-Cookie of the pilot as the browser keeps it here: its staff session renamed and limited to /api/pilot,
 * without a Domain. Any other cookie of the pilot is dropped; it must not overwrite cookies of this origin.
 */
export function browserSetCookie(pilotSetCookie: string, publicHttps = false): string | undefined {
  const [pair = '', ...attributes] = pilotSetCookie.split(';')
  const index = pair.indexOf('=')
  const name = pair.slice(0,index).trim(), value = pair.slice(index+1).trim()
  // The direct cookie may only clear the browser's proxy session on logout. A direct
  // migration on /me must never replace an integrated session from an intervening login.
  if (index <= 0 || !(name === PILOT_COOKIE || name === PILOT_DIRECT_COOKIE && value === '')) return undefined
  const kept = attributes.map((a) => a.trim()).filter((a) => a && !/^(path|domain)\s*(=|$)/i.test(a))
  if (publicHttps && !kept.some(a => a.toLowerCase() === 'secure')) kept.push('Secure')
  return [`${PILOT_BROWSER_COOKIE}=${value}`, `Path=${PILOT_COOKIE_PATH}`, ...kept].join('; ')
}

/** The Origin header for the pilot: this site's own origin becomes the pilot's, a foreign one stays as it is. */
export function pilotOriginHeader(origin: string | null | undefined, ownOrigins: readonly string[], pilotOrigin: string): string | undefined {
  if (!origin) return undefined
  return ownOrigins.includes(origin) ? pilotOrigin : origin
}

/** A pilot redirect to its own origin is answered with the same path on this origin. */
function browserLocation(location: string, pilotOrigin: string): string {
  try {
    const url = new URL(location, pilotOrigin)
    return url.origin === pilotOrigin ? `${url.pathname}${url.search}${url.hash}` : location
  } catch {
    return location
  }
}

function originOf(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    return new URL(value).origin
  } catch {
    return undefined
  }
}

class TooLarge extends Error {}

/** Let the pilot check the grant before the browser finishes sending its recording. */
function streamRepairUpload(source: ReadableStream<Uint8Array>, limit: number) {
  const reader = source.getReader()
  let size = 0
  let failure: 'too_large' | 'invalid_request' | undefined
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) return controller.close()
        size += value.byteLength
        if (size > limit) throw new TooLarge()
        controller.enqueue(value)
      } catch (error) {
        failure = error instanceof TooLarge ? 'too_large' : 'invalid_request'
        controller.error(error)
      }
    },
    cancel: reason => reader.cancel(reason),
  }, { highWaterMark: 0 })
  return {
    body, failure: () => failure,
    // Also stop reading when the pilot rejects the grant or returns a rate limit mid-upload.
    stop: () => { void reader.cancel().catch(() => {}) },
  }
}

async function readBody(request: Request, limit: number, signal?: AbortSignal): Promise<ArrayBuffer | undefined> {
  if (request.method === 'GET' || request.method === 'HEAD' || !request.body) return undefined
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (declared > limit) throw new TooLarge()
  const reader = request.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', cancel, {once:true})
  // A frame may arrive in many small pieces. Its maximum allocation is known before the first read.
  const frame = signal ? new Uint8Array(limit) : undefined
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        if (signal) cancel()
        else await reader.cancel()
        throw new TooLarge()
      }
      if (frame) frame.set(value, size - value.byteLength)
      else chunks.push(value)
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  if (frame) return size === limit ? frame.buffer : frame.buffer.slice(0, size)
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body.buffer
}

export interface PilotProxyOptions {
  /** The pilot service. Default: the PILOT_URL environment variable, else DEFAULT_PILOT_URL. */
  pilotUrl?: string
  /** This server's public base URL; requests from it count as same-site for the pilot. */
  publicBaseUrl?: string
  /** For tests. */
  fetch?: typeof fetch
  maxBodyBytes?: number
}

/** Registers the proxy. Call it before the guest routes and the web client fallback. */
export function registerPilotProxy(app: Hono<AppEnv>, options: PilotProxyOptions = {}): void {
  const pilotOrigin = originOf(options.pilotUrl ?? process.env.PILOT_URL ?? DEFAULT_PILOT_URL)
  const publicOrigin = originOf(options.publicBaseUrl)
  const send = options.fetch ?? fetch
  const limit = options.maxBodyBytes ?? MAX_PILOT_BODY_BYTES
  let pendingFrames = 0

  const forward = async (c: Context<AppEnv>, bodyLimit: number, bodySignal?: AbortSignal): Promise<Response> => {
    c.set('route', 'mount')
    if (pilotOrigin === undefined) return fail(c, 'unavailable')
    const incoming = new URL(c.req.url)
    // The route matched; the normalised path must still be the pilot's (never /api/g/ through "..").
    if (!isPilotApiPath(incoming.pathname) || noncanonicalPilotLogin(incoming.pathname)) return fail(c, 'not_found')
    const target = new URL(`${incoming.pathname}${incoming.search}`, pilotOrigin)

    const socket = (c.env as Partial<HttpBindings> | undefined)?.incoming?.socket
    const publicHttps = pilotPublicHttps(publicOrigin, socket)
    const headers = new Headers()
    for (const name of PILOT_REQUEST_HEADERS) {
      const value = c.req.raw.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
    const authorization = c.req.raw.headers.get('authorization')
    if (authorization !== null && pilotAuthorizationAllowed(c.req.method, incoming.pathname)) headers.set('authorization', authorization)
    if (c.req.method === 'POST' && incoming.pathname === '/api/pilot/login') {
      const attestation = pilotLoginAttestation(loginKeyForProxy(pilotOrigin), trustedClientIp(socket?.remoteAddress, c.req.raw.headers), publicHttps)
      headers.set('x-arbio-login-peer', attestation ?? 'unavailable')
    }
    const staffPath = pilotStaffCookieAllowed(incoming.pathname)
    const cookie = staffPath ? pilotCookieHeader(c.req.raw.headers.get('cookie')) : undefined
    if (cookie) headers.set('cookie', cookie)
    const ownOrigins = [incoming.origin, ...(publicOrigin ? [publicOrigin] : [])]
    const origin = pilotOriginHeader(c.req.raw.headers.get('origin'), ownOrigins, pilotOrigin)
    if (origin) headers.set('origin', origin)

    const init: RequestInit = { method: c.req.method, headers, redirect: 'manual', signal: c.req.raw.signal }
    let upload: ReturnType<typeof streamRepairUpload> | undefined
    try {
      if (c.req.method === 'POST' && REPAIR_VIDEO_UPLOAD.test(incoming.pathname)) {
        const cap = Math.min(options.maxBodyBytes ?? repairImportMaxBytes, repairImportMaxBytes)
        if (Number(c.req.header('content-length') ?? '0') > cap) return fail(c, 'too_large')
        if (c.req.raw.body) {
          upload = streamRepairUpload(c.req.raw.body, cap)
          init.body = upload.body
          init.duplex = 'half'
          // A technician token is the only credential. Deliver a 401 without fetch attempting to replay the stream.
          init.credentials = 'omit'
        }
      } else init.body = await readBody(c.req.raw, bodyLimit, bodySignal)
    } catch (error) {
      if (error instanceof TooLarge) return fail(c, 'too_large')
      if (bodySignal?.aborted) return fail(c, 'invalid_request', 408)
      return fail(c, 'invalid_request')
    }

    let upstream: Response
    try {
      // Start a separate processing window after the phone finishes uploading.
      if (bodySignal) init.signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(45_000)])
      upstream = await send(target, init)
    } catch {
      return fail(c, upload?.failure() ?? 'unavailable')
    } finally {
      upload?.stop()
    }

    const out = new Headers()
    upstream.headers.forEach((value, name) => {
      if (!DROPPED_RESPONSE_HEADERS.has(name)) out.set(name, value)
    })
    // fetch has already decoded a compressed body, so its encoding and length no longer apply.
    if (upstream.headers.has('content-encoding')) {
      out.delete('content-encoding')
      out.delete('content-length')
    }
    for (const value of staffPath ? upstream.headers.getSetCookie() : []) {
      const rewritten = browserSetCookie(value, publicHttps)
      if (rewritten) out.append('set-cookie', rewritten)
    }
    const location = upstream.headers.get('location')
    if (location) out.set('location', browserLocation(location, pilotOrigin))
    const empty = c.req.method === 'HEAD' || upstream.status === 204 || upstream.status === 304
    return new Response(empty ? null : upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out })
  }

  const handle = async (c: Context<AppEnv>): Promise<Response> => {
    // Match the same decoded path as the Pilot router, regardless of how the browser encoded a segment.
    if (c.req.method !== 'POST' || !CAMERA_FRAME_PATH.test(getPath(c.req.raw))) return forward(c, limit)
    if (pendingFrames >= 4) return rateLimited(c, 2)
    pendingFrames++
    try {
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(45_000)])
      return await forward(c, Math.min(limit, CAMERA_FRAME_BYTES), signal)
    } finally { pendingFrames-- }
  }
  app.all('/api/pilot', handle)
  for (const prefix of PREFIXES) app.all(`${prefix}*`, handle)
}
