import { Server } from 'node:http'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Logger, RateLimiter } from '@core/contracts'
import { clientAddress } from './client-address'
import { COST } from './guards'

/**
 * The one place where upgrade requests (WebSockets) enter the main server.
 *
 * An upgrade request never reaches the Hono app, so none of its middleware applies, and Node hands the raw
 * socket to every 'upgrade' listener without a timeout or an error handler of its own. Left to the listeners
 * of the socket owners alone, that meant: a request target that is not a path ended the process (a listener
 * threw while parsing it), a request to a path nobody owns stayed open for good, and nothing limited how many
 * sockets one client opens.
 *
 * guardUpgrades puts one listener on the real server and gives the socket owners a relay to listen on instead.
 * A request reaches the relay only if
 * - its target is, compared as a plain string, exactly one of the allowed paths (a query may follow),
 * - and the client address has budget left (the same key as the HTTP side uses).
 * Everything else is answered and closed. Whatever a relay listener throws is caught here.
 */

export interface UpgradeGuardOptions {
  /** The paths that have an owner, e.g. ['/live/ws', '/live/room-audio']. */
  paths: readonly string[]
  rateLimiter: RateLimiter
  logger: Logger
  /** Tokens one upgrade costs its client address. Default COST.upgrade. */
  cost?: number
}

const STATUS_TEXT = { 400: 'Bad Request', 404: 'Not Found', 429: 'Too Many Requests', 500: 'Internal Server Error' } as const

function refuse(socket: Duplex, status: keyof typeof STATUS_TEXT, extraHeaders: string[] = []): void {
  const head = [`HTTP/1.1 ${status} ${STATUS_TEXT[status]}`, 'Connection: close', 'Content-Length: 0', ...extraHeaders, '', ''].join('\r\n')
  try {
    // The answer is written, then both directions are closed: nothing of a refused request stays open.
    socket.end(head, () => socket.destroy())
  } catch {
    socket.destroy()
  }
}

/** The path of a request target, or undefined if the target is not a plain absolute path. */
function plainPath(target: string | undefined): string | undefined {
  if (target === undefined || !target.startsWith('/') || target.startsWith('//') || target.includes('\\')) return undefined
  const query = target.indexOf('?')
  return query === -1 ? target : target.slice(0, query)
}

function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers()
  for (const name of ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip']) {
    const value = req.headers[name]
    const first = Array.isArray(value) ? value[0] : value
    if (first !== undefined) {
      try {
        headers.set(name, first)
      } catch {
        // A value that is not a valid header value names no client.
      }
    }
  }
  return headers
}

/**
 * Guards the upgrade requests of `server`. Returns the relay: socket owners register their 'upgrade' listeners
 * on it (it is an http.Server that never listens, so that code written for a server accepts it unchanged).
 */
export function guardUpgrades(server: Server, options: UpgradeGuardOptions): Server {
  const { rateLimiter, logger } = options
  const paths = new Set(options.paths)
  const cost = options.cost ?? COST.upgrade
  const relay = new Server()

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Node removed its own handlers from the socket: without this one, a reset connection would be an
    // unhandled 'error' event, which ends the process.
    socket.on('error', () => undefined)
    try {
      const path = plainPath(req.url)
      if (path === undefined) {
        logger.warn('http.upgrade_refused', { reason: 'malformed_target' })
        return refuse(socket, 400)
      }
      if (!paths.has(path)) {
        logger.info('http.upgrade_refused', { reason: 'unknown_path' })
        return refuse(socket, 404)
      }
      const taken = rateLimiter.take(`upgrade:${clientAddress({ incoming: req }, headersOf(req))}`, cost)
      if (!taken.ok) {
        logger.warn('http.upgrade_refused', { reason: 'rate_limited' })
        return refuse(socket, 429, taken.retryAfterSeconds === undefined ? [] : [`Retry-After: ${Math.max(1, Math.ceil(taken.retryAfterSeconds))}`])
      }
      if (relay.listenerCount('upgrade') === 0) return refuse(socket, 404)
      relay.emit('upgrade', req, socket, head)
    } catch (error) {
      logger.error('http.upgrade_failed', { error: error instanceof Error ? error.name : 'unknown' })
      socket.destroy()
    }
  })
  return relay
}
