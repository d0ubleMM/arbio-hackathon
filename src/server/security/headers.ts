/**
 * Security headers for every response of the single-origin app.
 *
 * The policy allows only what the app itself ships: scripts, styles, pictures and media from its own
 * origin, no inline script and no inline style element (so web/index.html must not contain any), no
 * plugins, no framing. Camera and microphone are allowed for the app's own origin only.
 */

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

/** The WebSocket origin that belongs to the public address: https://host -> wss://host. */
function socketOrigin(base: URL | undefined): string | undefined {
  if (base === undefined || (base.protocol !== 'https:' && base.protocol !== 'http:')) return undefined
  return `${base.protocol === 'https:' ? 'wss:' : 'ws:'}//${base.host}`
}

function contentSecurityPolicy(base: URL | undefined): string {
  const socket = socketOrigin(base)
  // 'self' covers same-origin WebSockets in current browsers; older Safari needs the explicit origin.
  // blob: and data: are for reading back what the capture UI recorded; neither can reach the network.
  const connect = ["'self'", ...(socket === undefined ? [] : [socket]), 'blob:', 'data:']
  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "form-action 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src ${connect.join(' ')}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
  ]
  // Only behind TLS: on http://localhost this would turn every request into a failing https one.
  if (base?.protocol === 'https:') directives.push('upgrade-insecure-requests')
  return directives.join('; ')
}

/** Camera and microphone for this origin only; every other powerful feature is switched off. */
const PERMISSIONS_POLICY = [
  'camera=(self)',
  'microphone=(self)',
  'geolocation=()',
  'payment=()',
  'usb=()',
  'display-capture=()',
  'accelerometer=()',
  'gyroscope=()',
  'magnetometer=()',
  'midi=()',
].join(', ')

export function securityHeaders(options: { publicBaseUrl: string }): Record<string, string> {
  const base = parseUrl(options.publicBaseUrl)
  const headers: Record<string, string> = {
    'Content-Security-Policy': contentSecurityPolicy(base),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': PERMISSIONS_POLICY,
    'Cross-Origin-Opener-Policy': 'same-origin',
  }
  // Browsers ignore this header on plain HTTP, so it is only sent where it means something.
  if (base?.protocol === 'https:') headers['Strict-Transport-Security'] = `max-age=${ONE_YEAR_SECONDS}`
  return headers
}
