import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'

/**
 * The address a request comes from, as a rate-limit key.
 *
 * The socket address is used directly unless it is a loopback address: then the request came through a local
 * tunnel or proxy (cloudflared, the Vite dev proxy), and the first forwarded address names the real client.
 * Forwarded headers from any other peer are ignored, because a client can set them freely.
 *
 * An IPv6 client is keyed by its /64: one subscriber line holds a whole /64 (often more), so a key per full
 * address would give one client as many budgets as it cares to use addresses.
 */

const LOOPBACK = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/
const ADDRESS_SHAPE = /^[0-9A-Fa-f:.]{2,45}$/
const MAPPED_IPV4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i

/** Headers a tunnel or reverse proxy adds. A request that carries one of them did not start on this machine. */
const PROXY_HEADERS = ['cf-connecting-ip', 'cf-ray', 'cdn-loop', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded']

/** Host names that mean this machine, as they appear in a Host header or an Origin (IPv6 in brackets). */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const HOST_HEADER = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i

function socketAddress(env: unknown): string | undefined {
  if (typeof env !== 'object' || env === null || !('incoming' in env)) return undefined
  const incoming: unknown = env.incoming
  if (typeof incoming !== 'object' || incoming === null || !('socket' in incoming)) return undefined
  const socket: unknown = incoming.socket
  if (typeof socket !== 'object' || socket === null || !('remoteAddress' in socket)) return undefined
  const address: unknown = socket.remoteAddress
  return typeof address === 'string' && address !== '' ? address : undefined
}

function forwardedAddress(headers: Headers): string | undefined {
  const candidates = [headers.get('cf-connecting-ip'), headers.get('x-forwarded-for')?.split(',')[0], headers.get('x-real-ip')]
  for (const candidate of candidates) {
    const value = candidate?.trim()
    if (value !== undefined && ADDRESS_SHAPE.test(value)) return value
  }
  return undefined
}

/** The first four groups of an IPv6 address, written out: "2001:db8:0:1". undefined if it is not IPv6. */
function ipv6Prefix64(address: string): string | undefined {
  if (isIP(address) !== 6) return undefined
  const [head = '', tail] = address.split('::')
  const groups = (part: string): string[] => (part === '' ? [] : part.split(':'))
  const front = groups(head)
  // An embedded IPv4 tail ("::ffff:1.2.3.4") stands for two groups; it never reaches the first four of a
  // full-length address, so its value does not matter here.
  const back = tail === undefined ? [] : groups(tail).flatMap((group) => (group.includes('.') ? ['0', '0'] : [group]))
  const missing = tail === undefined ? 0 : Math.max(0, 8 - front.length - back.length)
  const all = [...front, ...Array.from({ length: missing }, () => '0'), ...back]
  return all.slice(0, 4).map((group) => (Number.parseInt(group, 16) || 0).toString(16)).join(':')
}

/**
 * The rate-limit key of an address: an IPv4 address as it is (also when it arrives IPv4-mapped), an IPv6
 * address as its /64, anything else unchanged.
 */
export function addressKey(address: string): string {
  const mapped = MAPPED_IPV4.exec(address)?.[1]
  if (mapped !== undefined && isIP(mapped) === 4) return mapped
  const prefix = ipv6Prefix64(address)
  return prefix === undefined ? address : `${prefix}::/64`
}

/** True if the Origin header names a page served from this machine (any port). */
function isLocalOrigin(origin: string): boolean {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && LOCAL_HOSTS.has(url.hostname.toLowerCase())
}

/**
 * True only for a request that reached the server directly on this machine:
 * - a loopback socket,
 * - none of the headers a tunnel or proxy adds (requests through cloudflared carry cf-connecting-ip, cf-ray,
 *   cdn-loop, x-forwarded-for and x-forwarded-proto),
 * - a Host header that names this machine. A page whose host name was re-bound to 127.0.0.1 and a forwarder
 *   that adds no headers (a raw TCP tunnel) both arrive with the outside name in Host,
 * - and, if the request carries an Origin, an origin on this machine.
 */
export function isDirectLocalRequest(env: unknown, headers: Headers): boolean {
  const peer = socketAddress(env)
  if (peer === undefined || !LOOPBACK.test(peer)) return false
  if (!PROXY_HEADERS.every((name) => headers.get(name) === null)) return false
  const host = headers.get('host')
  if (host === null || !HOST_HEADER.test(host.trim())) return false
  const origin = headers.get('origin')
  return origin === null || isLocalOrigin(origin.trim())
}

export function trustedClientIp(peer: string | undefined, headers: Headers): string | undefined {
  if (!peer || !LOOPBACK.test(peer)) return peer
  const forwarded = forwardedAddress(headers)
  return forwarded && isIP(forwarded) ? forwarded : peer
}

export function clientAddress(env: unknown, headers: Headers): string {
  const peer = socketAddress(env)
  // An in-process caller may carry an explicit forwarding identity for rate-limit testing.
  const address = peer ? trustedClientIp(peer, headers) : forwardedAddress(headers)
  return address === undefined ? 'unknown' : addressKey(address)
}

/** Use the same address and IPv6 prefix for the HTTP upgrade budget and pending hello slots. */
export function upgradeClientAddress(req: IncomingMessage): string {
  if (!req.socket.remoteAddress) return 'unknown'
  const headers = new Headers()
  for (const name of ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip']) {
    const field = req.headers[name]
    const first = Array.isArray(field) ? field[0] : field
    if (first !== undefined) {
      try {
        headers.set(name, first)
      } catch {
        // Invalid header values do not identify a client.
      }
    }
  }
  return addressKey(trustedClientIp(req.socket.remoteAddress, headers) ?? req.socket.remoteAddress)
}
