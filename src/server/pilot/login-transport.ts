import { createHmac, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { TLSSocket } from 'node:tls'

const mac = (key: string, value: string) => createHmac('sha256', key).update(value).digest('base64url')

/** Only staff routes can consume or replace the browser's back-office session. */
export function pilotStaffCookieAllowed(path: string | undefined) {
  if (path === '/api/pilot/practice/turn' || path === '/api/pilot/practice/speech') return true
  return typeof path === 'string' && /^\/api\/pilot\/(?:me|login|logout|desk|cases|workload)(?:\/|$)/.test(path)
}

export function noncanonicalPilotLogin(path: string) {
  if (!path.includes('%')) return false
  try { return decodeURI(path) === '/api/pilot/login' } catch { return false }
}

export function pilotPublicHttps(publicOrigin: string | undefined, socket: unknown) {
  return (!!publicOrigin && URL.canParse(publicOrigin) && new URL(publicOrigin).protocol === 'https:') ||
    (socket instanceof TLSSocket && socket.encrypted === true)
}

/** Only a configured proxy can attest its socket peer. The address never traverses the second hop. */
export function pilotLoginAttestation(key: string | undefined, socketAddress: string | undefined, isPublicHttps: boolean) {
  if (!key || key.length < 32 || !socketAddress || !isIP(socketAddress)) return undefined
  const address = socketAddress.replace(/^::ffff:(?=\d+\.)/i, '')
  const body = [Date.now(), mac(key, 'address/' + address), isPublicHttps ? 'https' : 'http'].join('.')
  return body + '.' + mac(key, 'pilot-login/' + body)
}

export function verifyLoginAttestation(key: string | undefined, value: string | undefined) {
  if (!key || key.length < 32 || !value) return
  const match = /^(\d{13})\.([A-Za-z0-9_-]{43})\.(https|http)\.([A-Za-z0-9_-]{43})$/.exec(value)
  if (!match || Math.abs(Date.now() - Number(match[1])) > 60_000) return
  const signature = mac(key, 'pilot-login/' + value.slice(0, -44))
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(match[4]))) return
  return { bucket: 'proxy/' + match[2], secure: match[3] === 'https' }
}
/** Kept separate from the main browser's host-wide staff credential. */
export const PILOT_DIRECT_COOKIE = 'arbio_pilot_direct'
