import { callLifecycle } from '../voice-handover/coordinator'
import { createVoiceCallRoutes } from '../voice-handover/routes'
import { Hono } from 'hono'
import { streamGradiumReply } from '../../adapters/gradium/guest-speech'
import type { HttpDeps } from '../../core/contracts/modules'
import { asId, type CaseId } from '../../core/contracts/ids'
import type { Redactor } from '../../core/contracts/security'

type VoiceDeps = Pick<HttpDeps,
  'tokens' | 'engine' | 'core' | 'clock' | 'directory' | 'playbooks' | 'policyRules' |
  'config' | 'logger' | 'rateLimiter' | 'ids'>

type Reply = { id: string; from: string; text: string }
type ReplyDeps = Pick<HttpDeps, 'logger' | 'rateLimiter'> & {
  engine: Pick<HttpDeps['engine'], 'world' | 'eventsOfCase'>
  tokens: Pick<HttpDeps['tokens'], 'verifyGuestToken'>
  config: Pick<HttpDeps['config'], 'gradium'>
}

/** Only a message already delivered to this guest can be selected for synthesis. */
export function createGuestReplyRoutes(deps: ReplyDeps, redactor: Redactor, getView: (id: CaseId) => {
  handledBy: string; language: string; messages: readonly Reply[]
}, request?: typeof fetch) {
  const app = new Hono()
  app.get('/api/g/:token/cases/:caseId/messages/:messageId/speech', async c => {
    c.header('Cache-Control', 'no-store, private')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('Cross-Origin-Resource-Policy', 'same-origin')
    if (c.req.header('sec-fetch-site') === 'cross-site') return c.body(null, 403)
    const access = deps.tokens.verifyGuestToken(c.req.param('token'))
    if (!access) return c.body(null, 401)

    const world = deps.engine.world()
    const caseId = asId<CaseId>(c.req.param('caseId'))
    if (world.cases[caseId]?.reservationId !== access.reservationId) return c.body(null, 404)
    const view = getView(caseId)
    if (view.handledBy === 'team' || world.cases[caseId]?.status === 'handed_over' ||
        callLifecycle(deps.engine.eventsOfCase(caseId)).phase !== 'assistant') return c.body(null, 409)
    const message = view.messages.find(m => m.id === c.req.param('messageId') && m.from === 'assistant')
    if (!message?.text.trim()) return c.body(null, 404)

    const format = c.req.query('format') ?? 'opus'
    if (format !== 'opus' && format !== 'wav') return c.body(null, 400)
    if (!deps.config.gradium) return c.body(null, 503)
    const audioType = format === 'wav' ? 'audio/wav' : 'audio/ogg; codecs=opus'
    if (c.req.raw.method === 'HEAD') {
      c.header('Content-Type', audioType)
      c.header('Accept-Ranges', 'none')
      return c.body(null, 200)
    }
    const budget = deps.rateLimiter.take('speech:' + access.reservationId)
    if (!budget.ok) {
      if (budget.retryAfterSeconds) c.header('Retry-After', String(budget.retryAfterSeconds))
      return c.body(null, 429)
    }
    try {
      const redact = redactor.forReservation(access.reservationId)
      const safeText = redact(message.text)
      // Read a greeting naturally. Private details elsewhere stay in the authenticated text view.
      const greeting = safeText.replace(/\b(Hallo|Hi|Hey|Hello|Guten Tag)\s+(?:\[GUEST_NAME\][\s-]*)+(?=[,.!?]|$)/gi, '$1')
      const hasPrivateDetail = /\[(?:ADDRESS|CARD|CODE|EMAIL|GUEST_NAME|IBAN|NUMBER|PHONE|SECRET|TOKEN)\]/.test(greeting)
      let text = safeText
      if (hasPrivateDetail) {
        const privateReply = view.language.toLowerCase().startsWith('de')
          ? 'Diese Antwort enthält persönliche Angaben. Du kannst sie im Chat lesen.'
          : 'This reply contains private details. You can read it in the chat.'
        text = redact(privateReply)
      } else if (greeting !== safeText) {
        text = redact(greeting)
      }
      const audio = await streamGradiumReply(deps.config.gradium, { logger: deps.logger, fetch: request }, {
        text, language: view.language, format, signal: c.req.raw.signal,
      })
      c.header('Content-Type', audioType)
      c.header('Accept-Ranges', 'none')
      return c.body(audio)
    } catch {
      return c.body(null, 502)
    }
  })
  return app
}

export function createGuestVoiceRoutes(deps: VoiceDeps, redactor: Redactor, request?: typeof fetch) {
  const app = createGuestReplyRoutes(deps, redactor, id => deps.core.visibility.guestCase(deps.engine.world(), id, deps), request)
  app.route('/', createVoiceCallRoutes(deps, redactor, { speech: deps.config.gradium, logger: deps.logger, fetch: request }))
  return app
}
