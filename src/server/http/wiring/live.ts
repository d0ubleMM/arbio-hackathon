import { Hono } from 'hono'
import type { HttpApp, Logger } from '@core/contracts'

/**
 * The live inspection (live/, the live inspection team's package) inside the main server:
 * - the page and every file it loads under /live/ (createLiveAssets), with the page's own CSP;
 * - the guest socket at /live/ws and, with a Vonage room, the provider's audio socket at /live/room-audio.
 * The package is imported only when the feature is on (see src/server/index.ts).
 */

export const LIVE_BASE = '/live'
export const LIVE_ROOM_AUDIO_PATH = '/live/room-audio'

/** What createLiveAssets(...).get returns: a file of the page, or null. */
export interface LiveAssets {
  get(path: string): Promise<{ body: Uint8Array; type: string } | null>
}

type Meta = Record<string, unknown>
export interface LiveLogger {
  debug(message: string, meta?: Meta): void
  info(message: string, meta?: Meta): void
  warn(message: string, meta?: Meta): void
  error(message: string, meta?: Meta): void
}

/** Keeps only plain values: the live engine's metadata is not trusted to be log-safe beyond that. */
function plain(meta: Meta | undefined): Record<string, string | number | boolean | undefined> {
  const out: Record<string, string | number | boolean | undefined> = {}
  for (const [key, value] of Object.entries(meta ?? {})) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[key] = value
  }
  return out
}

export function liveLogger(logger: Logger): LiveLogger {
  return {
    debug: () => undefined,
    info: (message, meta) => logger.info(`live: ${message}`, plain(meta)),
    warn: (message, meta) => logger.warn(`live: ${message}`, plain(meta)),
    error: (message, meta) => logger.error(`live: ${message}`, plain(meta)),
  }
}

/** Origins the live WebSocket accepts: the public address, and in demo mode the local ones. */
export function liveOrigins(publicBaseUrl: string, port: number, demoMode: boolean): string[] {
  const origins = new Set([new URL(publicBaseUrl).origin])
  if (demoMode) {
    for (const host of ['localhost', '127.0.0.1']) {
      origins.add(`http://${host}:${port}`)
      origins.add(`http://${host}:5173`)
    }
  }
  return [...origins]
}

function socketOrigin(publicBaseUrl: string): string | undefined {
  try {
    const url = new URL(publicBaseUrl)
    return `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`
  } catch {
    return undefined
  }
}

/**
 * The live page's policy (live/README.md, "Mounting into the main server"): 'wasm-unsafe-eval' and blob: for
 * the hand tracking; with a Vonage room also the provider's SDK, its media servers, mediastream: and the inline
 * styles the SDK injects. The rest of the app keeps the stricter policy of the security module.
 */
export function livePageCsp(publicBaseUrl: string, room: boolean, extraOrigins: readonly string[] = []): string {
  const sockets = new Set<string>()
  const primary = socketOrigin(publicBaseUrl)
  if (primary !== undefined) sockets.add(primary)
  for (const origin of extraOrigins) {
    const extra = socketOrigin(origin)
    if (extra !== undefined) sockets.add(extra)
  }
  const connect = ["'self'", ...sockets, 'blob:', ...(room ? ['https:', 'wss:'] : [])]
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    ["script-src 'self' 'wasm-unsafe-eval'", ...(room ? ['https://video.standard.vonage.com'] : [])].join(' '),
    room ? "style-src 'self' 'unsafe-inline'" : "style-src 'self'",
    ["img-src 'self' blob: data:", ...(room ? ['https:'] : [])].join(' '),
    ["media-src 'self' blob:", ...(room ? ['mediastream:'] : [])].join(' '),
    `connect-src ${connect.join(' ')}`,
    "worker-src 'self' blob:",
    "font-src 'self' data:",
  ].join('; ')
}

/**
 * GET /live answers 302 to /live/ (the page loads its files by relative path; the query with the session token
 * is kept). GET /live/<rest> serves assets.get(rest), 404 when it returns null.
 */
export function liveAssetsApp(assets: LiveAssets, csp: string): HttpApp {
  const app = new Hono()
  app.get(LIVE_BASE, (c) => c.redirect(`${LIVE_BASE}/${new URL(c.req.url).search}`, 302))
  app.get(`${LIVE_BASE}/*`, async (c) => {
    const rest = new URL(c.req.url).pathname.slice(LIVE_BASE.length + 1)
    let asset: Awaited<ReturnType<LiveAssets['get']>>
    try {
      asset = await assets.get(rest)
    } catch {
      asset = null
    }
    if (asset === null) return c.body(null, 404)
    return new Response(c.req.method === 'HEAD' ? null : asset.body, {
      status: 200,
      headers: {
        'Content-Type': asset.type,
        'Content-Security-Policy': csp,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        // The page's address carries the session token, so the page is never cached; its files may change.
        'Cache-Control': asset.type.startsWith('text/html') ? 'no-store' : 'no-cache',
      },
    })
  })
  return app
}
