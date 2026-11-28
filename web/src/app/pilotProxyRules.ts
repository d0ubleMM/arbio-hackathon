/*
 * What may travel from this origin to Codex's pilot service, shared by the Vite dev proxy (web/vite.config.ts).
 * The production proxy (src/server/http/pilot-proxy.ts) applies the same rules and its test checks that both
 * lists stay equal. Pure: no DOM, no Node, so the dev config can import it.
 *
 * Paths: the pilot back office and the integrated pilot guest API (/api/pilot/…, including
 * /api/pilot/g/:token/cases/:caseId/* and the staff call API /api/pilot/cases/:caseId/call/*) and the technician
 * links (/api/t/…). Never the main guest namespace /api/g/, so a main guest link never reaches the pilot.
 *
 * Authorization: only the pilot's bearer integrations read it (src/server/pilot/app.ts): the meeting import, the
 * job webhook and the read-only entry consent receipt of a job. Everywhere else it is stripped, so a header meant
 * for this server never reaches the pilot.
 */

export const PILOT_PROXY_PATHS = ['/api/pilot/', '/api/t/'] as const

export function isPilotApiPath(path: string): boolean {
  return path === '/api/pilot' || PILOT_PROXY_PATHS.some((prefix) => path.startsWith(prefix))
}

/** Request headers the pilot needs. Everything else (addresses, the main cookies, auth headers) stays here. */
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

/** Whether the Authorization header goes to the pilot for this request (its bearer integrations only). */
export function pilotAuthorizationAllowed(method: string, path: string): boolean {
  const verb = method.toUpperCase()
  if (path === '/api/pilot/integrations/meetings' || path === '/api/pilot/integrations/jobs') return verb === 'POST'
  return ENTRY_CONSENT_RECEIPT.test(path) && (verb === 'GET' || verb === 'HEAD')
}

/** The request headers to hand to the pilot, by lower-case name; Authorization only where the pilot reads it. */
export function pilotForwardedHeaderNames(method: string, path: string): readonly string[] {
  return pilotAuthorizationAllowed(method, path) ? [...PILOT_REQUEST_HEADERS, 'authorization'] : PILOT_REQUEST_HEADERS
}
