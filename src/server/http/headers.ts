import { securityHeaders } from '@server/security'
import type { AppOptions } from './types'

/** Scheme-only https:/wss: sources or a plain https/wss origin. Anything else (keywords, quotes, paths) is refused. */
const SOURCE = /^(?:https:|wss:|(?:https|wss):\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?)$/i

function checked(sources: readonly string[] | undefined): string[] {
  for (const source of sources ?? []) {
    if (!SOURCE.test(source)) throw new TypeError('CSP additions may only be https:/wss: schemes or origins.')
  }
  return [...new Set(sources ?? [])]
}

/** Appends sources to one directive of a policy string, e.g. connect-src. */
export function extendDirective(policy: string, directive: string, sources: readonly string[]): string {
  if (sources.length === 0) return policy
  return policy
    .split('; ')
    .map((part) => (part === directive || part.startsWith(`${directive} `) ? `${part} ${sources.join(' ')}` : part))
    .join('; ')
}

/**
 * The response headers of every request: the security module's set, with the composition root's CSP
 * additions (the video provider's SDK and its media servers when live sessions use a media room).
 */
export function responseHeaders(publicBaseUrl: string, csp: AppOptions['csp']): Record<string, string> {
  const headers = securityHeaders({ publicBaseUrl })
  const policy = headers['Content-Security-Policy']
  if (policy !== undefined) {
    const withScript = extendDirective(policy, 'script-src', checked(csp?.script))
    headers['Content-Security-Policy'] = extendDirective(withScript, 'connect-src', checked(csp?.connect))
  }
  return headers
}
