/**
 * The address a request comes from, as a rate-limit key.
 *
 * The socket address is used directly unless it is a loopback address: then the request came through a local
 * tunnel or proxy (cloudflared, the Vite dev proxy), and the first forwarded address names the real client.
 * Forwarded headers from any other peer are ignored, because a client can set them freely.
 */

const LOOPBACK = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/
const ADDRESS_SHAPE = /^[0-9A-Fa-f:.]{2,45}$/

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

/**
 * True only for a request that reached the server directly on this machine: a loopback socket and none of the
 * headers a tunnel or proxy adds. Requests through cloudflared carry cf-connecting-ip and x-forwarded-for.
 */
export function isDirectLocalRequest(env: unknown, headers: Headers): boolean {
  const peer = socketAddress(env)
  if (peer === undefined || !LOOPBACK.test(peer)) return false
  return ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded'].every((name) => headers.get(name) === null)
}

export function clientAddress(env: unknown, headers: Headers): string {
  const peer = socketAddress(env)
  if (peer !== undefined && !LOOPBACK.test(peer)) return peer
  return forwardedAddress(headers) ?? peer ?? 'unknown'
}
