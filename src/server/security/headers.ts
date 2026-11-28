/**
 * Security headers for every response of the single-origin app.
 *
 * The policy allows only what the app itself ships: scripts, styles, pictures and media from its own
 * origin, no inline script and no inline style element (so web/index.html must not contain any), no
 * plugins, no framing. Camera and microphone are allowed for the app's own origin only, and the page may open
 * WebSockets to its own origin only.
 *
 * allow opens single directives for named outside origins, e.g. for a video provider's SDK when live sessions
 * use a media room (src/adapters/vonage-video/browser loads one). Nothing is opened unless the composition
 * root asks for it.
 */

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60

/** Directives that allow may extend. */
export interface ExtraSources {
  script?: readonly string[]
  connect?: readonly string[]
  media?: readonly string[]
  img?: readonly string[]
}

export interface SecurityHeaderOptions {
  publicBaseUrl: string
  allow?: ExtraSources
}

/** An https: or wss: origin, optionally with a wildcard first label and a port; no path, no quotes, no keywords. */
const ORIGIN_SOURCE = /^(?:https|wss):\/\/(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?$/i

function checkedSources(directive: keyof ExtraSources, sources: readonly string[] | undefined): string[] {
  for (const source of sources ?? []) {
    if (typeof source !== 'string' || !ORIGIN_SOURCE.test(source)) {
      throw new TypeError(`securityHeaders: ${directive} may only list https: or wss: origins.`)
    }
  }
  return [...new Set(sources ?? [])]
}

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

function contentSecurityPolicy(base: URL | undefined, allow: ExtraSources): string {
  const socket = socketOrigin(base)
  const extra = (directive: keyof ExtraSources): string[] => checkedSources(directive, allow[directive])
  // 'self' covers same-origin WebSockets in current browsers; older Safari needs the explicit origin.
  // blob: and data: are for reading back what the capture UI recorded; neither can reach the network.
  const connect = ["'self'", ...(socket === undefined ? [] : [socket]), 'blob:', 'data:', ...extra('connect')]
  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "form-action 'self'",
    ["script-src 'self'", ...extra('script')].join(' '),
    "style-src 'self'",
    ["img-src 'self' data: blob:", ...extra('img')].join(' '),
    ["media-src 'self' blob:", ...extra('media')].join(' '),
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

export function securityHeaders(options: SecurityHeaderOptions): Record<string, string> {
  const base = parseUrl(options.publicBaseUrl)
  const headers: Record<string, string> = {
    'Content-Security-Policy': contentSecurityPolicy(base, options.allow ?? {}),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Permissions-Policy': PERMISSIONS_POLICY,
    'Cross-Origin-Opener-Policy': 'same-origin',
    // Other sites cannot embed our responses (media, JSON). Providers fetch signed media server-side, which
    // this header does not affect.
    'Cross-Origin-Resource-Policy': 'same-origin',
  }
  // Browsers ignore this header on plain HTTP, so it is only sent where it means something.
  if (base?.protocol === 'https:') headers['Strict-Transport-Security'] = `max-age=${ONE_YEAR_SECONDS}`
  return headers
}
