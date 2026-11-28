import type { Context, Hono } from 'hono'
import type { HttpDeps, OkResponse, WebhookRequest } from '@core/contracts'
import type { AppEnv, RouteContext } from './types'
import { readLimited } from './body'
import { serveMedia } from './media'
import { fail } from './respond'
import { on } from './route'
import * as schema from './schemas'

/** Provider webhooks are small JSON documents; media arrives by link, not inline. */
const MAX_WEBHOOK_BYTES = 256 * 1024
/** At most one security.flagged event per webhook route in this interval, so forged requests cannot flood the log. */
const FLAG_INTERVAL_MS = 10_000

type Verified = { ok: true; body: unknown } | { ok: false; response: Response }

/** Why a webhook cannot be verified at all, whatever it carries. */
type Unverifiable = 'no_signature_secret' | 'no_provider'

/**
 * A webhook counts only if somebody can prove where it came from. Two configurations cannot, and are refused
 * here before the body is read or the channel is asked, so that an adapter that answers too generously changes
 * nothing:
 * - no provider block at all (the mock channel): no provider exists that could call, from outside or from this
 *   machine. The replayer and the dev route do not use the webhook; they hand their messages to the engine
 *   directly (engine.handleContractorMessages, /api/dev/contractor-reply behind the dev guard);
 * - a provider block without a signature secret: there is nothing to check a signature against.
 * With a provider and a secret, the channel's own check decides.
 */
function unverifiable(deps: HttpDeps): Unverifiable | undefined {
  const provider = deps.config.vonage
  if (provider === undefined) return 'no_provider'
  const secret = provider.signatureSecret
  return secret === undefined || secret.trim() === '' ? 'no_signature_secret' : undefined
}

/**
 * Refuses what cannot be verified, then reads the raw body, checks the provider's signature over exactly these
 * bytes, and only then parses JSON. A failed check is answered with 401 and recorded as security.flagged
 * (without any of the content).
 */
function createVerifier(deps: HttpDeps) {
  const lastFlagged = new Map<string, number>()

  async function flag(route: string): Promise<void> {
    // Real elapsed time, not deps.clock: the demo clock stands still between replayer steps.
    const now = performance.now()
    const last = lastFlagged.get(route)
    if (last !== undefined && now - last < FLAG_INTERVAL_MS) return
    lastFlagged.set(route, now)
    try {
      await deps.engine.submit([
        { actor: { kind: 'system', component: 'http' }, payload: { type: 'security.flagged', kind: 'webhook_signature_invalid', detail: route } },
      ])
    } catch {
      deps.logger.warn('http.flag_failed', { route })
    }
  }

  return async function verified(c: Context<AppEnv>, route: string): Promise<Verified> {
    const reason = unverifiable(deps)
    if (reason !== undefined) {
      deps.logger.warn('http.webhook_unverifiable', { route, reason })
      await flag(route)
      return { ok: false, response: fail(c, 'unauthorized') }
    }
    const raw = await readLimited(c.req.raw, MAX_WEBHOOK_BYTES)
    if (!raw.ok) return { ok: false, response: fail(c, raw.reason === 'too_large' ? 'too_large' : 'invalid_request') }
    const request: WebhookRequest = {
      method: c.req.method,
      url: c.req.url,
      headers: Object.fromEntries(c.req.raw.headers.entries()),
      rawBody: raw.bytes,
    }
    let valid = false
    try {
      valid = deps.contractorChannel.verifyWebhook(request)
    } catch {
      valid = false
    }
    if (!valid) {
      deps.logger.warn('http.webhook_signature_invalid', { route })
      await flag(route)
      return { ok: false, response: fail(c, 'unauthorized') }
    }
    try {
      return { ok: true, body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw.bytes)) }
    } catch {
      return { ok: false, response: fail(c, 'invalid_request') }
    }
  }
}

export function registerWebhookRoutes(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx
  const verified = createVerifier(deps)

  on(app, 'webhookVonageInbound', async (c) => {
    const check = await verified(c, 'vonage_inbound')
    if (!check.ok) return check.response
    let messages
    try {
      messages = deps.contractorChannel.parseInbound(check.body)
    } catch {
      return fail(c, 'invalid_request')
    }
    // Answer at once: the provider retries slow webhooks. The engine works the messages off in order.
    if (messages.length > 0) {
      void deps.engine.handleContractorMessages(messages).catch((error: unknown) => {
        deps.logger.error('http.contractor_messages_failed', { error: error instanceof Error ? error.name : 'unknown' })
      })
    }
    return c.json<OkResponse>({ ok: true })
  })

  on(app, 'webhookVonageStatus', async (c) => {
    const check = await verified(c, 'vonage_status')
    if (!check.ok) return check.response
    let statuses
    try {
      statuses = deps.contractorChannel.parseStatus(check.body)
    } catch {
      return fail(c, 'invalid_request')
    }
    for (const status of statuses) deps.logger.info('http.delivery_status', { status: status.status })
    return c.json<OkResponse>({ ok: true })
  })

  on(app, 'mediaSigned', async (c) => {
    const mediaId = schema.parseId(schema.ids.media, c.req.param('mediaId'))
    const query = c.req.query()
    const access = mediaId === undefined ? undefined : deps.tokens.verifyMediaAccess(mediaId, { exp: query.exp, aud: query.aud, sig: query.sig })
    if (mediaId === undefined || access === undefined) return fail(c, 'not_found')
    return serveMedia(c, deps.media, mediaId, 'short')
  })
}
