/**
 * Mounts the live WebSocket endpoint on a Node HTTP(S) server.
 * - Origin allow-list (exact origins or wildcard hosts such as https://*.trycloudflare.com)
 * - Size limit per message (ws maxPayload), JSON parse guarded
 * - The first message must be "hello" with the session token; until then nothing reaches a session
 * - Keepalive pings to notice dead connections (the session then waits for a resume)
 */
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket, type RawData } from 'ws'
import type { LiveClientMessage, LiveInspectionService, LiveSocket, Logger } from './types.ts'
import { errorInfo } from './types.ts'
import { upgradeClientAddress } from '../../src/server/http/client-address.ts'

export interface AttachOptions {
  path?: string
  allowedOrigins: string[]
  /** Largest single WebSocket message in bytes (clips are base64 JSON). */
  maxPayloadBytes?: number
  helloTimeoutMs?: number
  /** Sockets that have not sent a valid hello yet: at most this many in total and per client address. */
  maxUnattached?: number
  maxUnattachedPerAddress?: number
  logger?: Logger
}

/** The unauthenticated receiver permits at most this many bytes per message, across all fragments. */
const MAX_PRE_HELLO_BYTES = 2048
const MAX_GUEST_OUTPUT_BYTES = 1024 * 1024

/** ws 8.23.1 fixes this limit on its Receiver at construction and has no public per-connection setter.
 * Keep the constructor limit small. A changed ws layout must close the connection before media can arrive. */
function allowAuthenticatedMedia(ws: WebSocket, initial: number, limit: number): boolean {
  if (initial === limit) return true
  const receiver: unknown = Object.getOwnPropertyDescriptor(ws, '_receiver')?.value
  if (!receiver || typeof receiver !== 'object') return false
  const setting = Object.getOwnPropertyDescriptor(receiver, '_maxPayload')
  return setting?.writable === true && setting.value === initial && Reflect.defineProperty(receiver, '_maxPayload', { value: limit })
}

/**
 * The path of a request target without parsing it as a URL: `new URL` throws on targets like `//a:b/x` or
 * `http://[/x`, and an exception in an upgrade listener ends the process.
 */
export function requestPath(target: string | undefined): string {
  if (typeof target !== 'string') return ''
  const cut = target.search(/[?#]/)
  return cut === -1 ? target : target.slice(0, cut)
}

/** Ends a raw upgrade socket with a status line. Never throws. */
export function refuseUpgrade(socket: Duplex, status: string): void {
  try {
    if (socket.writable) socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {
    // the peer is gone
  }
  socket.destroy()
}

export function originAllowed(origin: string | undefined, allowed: string[]): boolean {
  if (!origin) return false
  let o: URL
  try {
    o = new URL(origin)
  } catch {
    return false
  }
  for (const pattern of allowed) {
    if (pattern === origin) return true
    const m = /^(https?):\/\/\*\.([^/:]+)(?::(\d+))?$/.exec(pattern)
    if (m && o.protocol === `${m[1]}:` && o.hostname.endsWith(`.${m[2]}`) && (m[3] ? o.port === m[3] : true)) return true
  }
  return false
}

export function attachLiveWebSocket(server: Server, service: LiveInspectionService, opts: AttachOptions): WebSocketServer {
  const path = opts.path ?? '/live/ws'
  const log = opts.logger
  const mediaLimit = opts.maxPayloadBytes ?? 18 * 1024 * 1024
  if (!Number.isSafeInteger(mediaLimit) || mediaLimit < 1 || mediaLimit > 0x7fffffff) {
    throw new RangeError('Invalid live WebSocket media limit')
  }
  const helloLimit = Math.min(MAX_PRE_HELLO_BYTES, mediaLimit)
  const wss = new WebSocketServer({ noServer: true, maxPayload: helloLimit, perMessageDeflate: false })

  const maxUnattached = opts.maxUnattached ?? 200
  const maxPerAddress = opts.maxUnattachedPerAddress ?? 20
  const unattached = new Map<string, number>()
  let unattachedTotal = 0

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      if (requestPath(req.url) !== path) return // someone else's upgrade
      if (!originAllowed(req.headers.origin, opts.allowedOrigins)) {
        log?.warn('websocket origin rejected', { origin: String(req.headers.origin ?? '').slice(0, 100) })
        return refuseUpgrade(socket, '403 Forbidden')
      }
      const addr = upgradeClientAddress(req)
      if (unattachedTotal >= maxUnattached || (unattached.get(addr) ?? 0) >= maxPerAddress) {
        log?.warn('websocket refused: too many sockets without hello')
        return refuseUpgrade(socket, '429 Too Many Requests')
      }
      wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, addr))
    } catch (err) {
      log?.warn('websocket upgrade failed', { error: err instanceof Error ? err.name : 'error' })
      refuseUpgrade(socket, '400 Bad Request')
    }
  })

  function onConnection(ws: WebSocket, addr: string): void {
    unattachedTotal++
    unattached.set(addr, (unattached.get(addr) ?? 0) + 1)
    let counted = true
    const uncount = () => {
      if (!counted) return
      counted = false
      unattachedTotal--
      const n = (unattached.get(addr) ?? 1) - 1
      if (n > 0) unattached.set(addr, n)
      else unattached.delete(addr)
    }
    let handler: ((m: LiveClientMessage | Uint8Array) => void) | null = null
    const closeHandlers: (() => void)[] = []
    let pendingHello: Extract<LiveClientMessage, { type: 'hello' }> | undefined
    let attached = false
    let alive = true

    const live: LiveSocket = {
      send(message) {
        if (ws.readyState !== ws.OPEN) return
        const data = message instanceof Uint8Array ? message : JSON.stringify(message)
        const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
        if (ws.bufferedAmount + bytes + 10 > MAX_GUEST_OUTPUT_BYTES) {
          ws.terminate()
          return
        }
        ws.send(data, { binary: typeof data !== 'string' })
      },
      onMessage(h) {
        handler = h
        if (pendingHello) {
          const hello = pendingHello
          pendingHello = undefined
          h(hello)
        }
      },
      onClose(h) {
        closeHandlers.push(h)
      },
      close(code) {
        try {
          ws.close(code ?? 1000)
        } catch {
          ws.terminate()
        }
      },
    }

    const helloTimer = setTimeout(() => {
      if (!attached) ws.close(4408)
    }, opts.helloTimeoutMs ?? 10_000)

    const ping = setInterval(() => {
      if (!alive) return ws.terminate()
      alive = false
      ws.ping()
    }, 20_000)
    ws.on('pong', () => (alive = true))

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (ws.readyState !== ws.OPEN) return
      alive = true
      // The receiver already bounds this message. Only JSON text can carry the initial hello.
      if (!attached && isBinary) {
        ws.close(4400)
        return
      }
      let msg: LiveClientMessage | Uint8Array
      if (isBinary) {
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
        msg = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      } else {
        try {
          msg = JSON.parse(data.toString()) as LiveClientMessage
        } catch {
          live.send({ type: 'error', code: 'bad_json', message: 'Invalid JSON' })
          if (!attached) ws.close(4400)
          return
        }
      }
      if (!attached) {
        // Nothing reaches a session before a hello with a token.
        if (msg instanceof Uint8Array || typeof msg !== 'object' || msg === null || msg.type !== 'hello' || typeof msg.sessionToken !== 'string') {
          live.send({ type: 'error', code: 'hello_required', message: 'First message must be hello' })
          ws.close(4400)
          return
        }
        try {
          if (service.attach(msg.sessionToken, live) !== true || ws.readyState !== ws.OPEN) {
            if (ws.readyState === ws.OPEN) ws.close(4401)
            setTimeout(() => ws.terminate(), 50).unref()
            return
          }
          if (!allowAuthenticatedMedia(ws, helloLimit, mediaLimit)) throw new Error('Unsupported receiver')
        } catch {
          log?.warn('websocket attachment unavailable')
          ws.terminate()
          return
        }
        attached = true
        uncount()
        clearTimeout(helloTimer)
        if (handler) handler(msg)
        else pendingHello = msg
        return
      }
      if (handler) handler(msg)
      else ws.close(1011)
    })

    ws.on('close', () => {
      uncount()
      clearTimeout(helloTimer)
      clearInterval(ping)
      for (const h of closeHandlers) h()
    })
    ws.on('error', (err) => log?.warn('websocket error', { error: errorInfo(err) }))
  }

  return wss
}
