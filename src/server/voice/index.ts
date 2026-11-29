import { guestOwnsCase } from '../../core/guest-access'
import { createHash } from 'node:crypto'
import { createReplyCache } from './reply-cache'
import { takeSpeechBudget } from './speech-budget'
import { callLifecycle } from '../voice-handover/coordinator'
import { callIce, configuredCallTranscriber, localCallTranscriber } from '../voice-handover/audio-config'
import { createVoiceCallRoutes } from '../voice-handover/routes'
import { Hono, type Context } from 'hono'
import { streamGradiumReply } from '../../adapters/gradium/guest-speech'
import type { HttpDeps } from '../../core/contracts/modules'
import { asId, type CaseId, type ReservationId } from '../../core/contracts/ids'
import type { Redactor } from '../../core/contracts/security'

type VoiceDeps = Pick<HttpDeps,
  'tokens' | 'engine' | 'core' | 'clock' | 'directory' | 'playbooks' | 'policyRules' |
  'config' | 'logger' | 'rateLimiter' | 'ids' | 'guestWhatsApp'>

type Reply = { id: string; from: string; text: string }
type ReplyDeps = Pick<HttpDeps, 'logger' | 'rateLimiter'> & {
  directory?: Pick<HttpDeps['directory'],'getReservation'>
  engine: Pick<HttpDeps['engine'], 'world' | 'eventsOfCase'>
  tokens: Pick<HttpDeps['tokens'], 'verifyGuestToken'>
  config: Pick<HttpDeps['config'], 'gradium'>
}

/** Only a message already delivered to this guest can be selected for synthesis. */
export function createGuestReplyRoutes(deps: ReplyDeps, redactor: Redactor, getView: (id: CaseId) => {
  handledBy: string; handedToMain?: boolean; language: string; messages: readonly Reply[]
}, request?: typeof fetch) {
  const app = new Hono()
  const cache = createReplyCache()
  const path = '/api/g/:token/cases/:caseId/messages/:messageId/speech'
  async function reply(c: Context<{}, typeof path>): Promise<Response> {
    c.header('Cache-Control', 'no-store, private')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('Cross-Origin-Resource-Policy', 'same-origin')
    if (c.req.header('sec-fetch-site') === 'cross-site') return c.body(null, 403)
    const access = deps.tokens.verifyGuestToken(c.req.param('token'))
    if (!access) return c.body(null, 401)

    const caseId = asId<CaseId>(c.req.param('caseId'))
    function currentReply(reservationId: ReservationId) {
      const cs = deps.engine.world().cases[caseId]
      if (!cs || cs.reservationId !== reservationId || (deps.directory ? !guestOwnsCase(cs,deps.directory.getReservation(reservationId)) : cs.guestId !== undefined)) return 404
      const view = getView(caseId)
      const call = callLifecycle(deps.engine.eventsOfCase(caseId))
      if (view.handedToMain || view.handledBy === 'team' || cs.status === 'handed_over' || call.phase !== 'assistant') return 409
      const message = view.messages.find(m => m.id === c.req.param('messageId') && m.from === 'assistant')
      return message?.text.trim() ? {id:message.id, text:message.text, language:view.language, phaseRevision:call.phaseRevision} : 404
    }
    const selected = currentReply(access.reservationId)
    if (typeof selected === 'number') return c.body(null, selected)

    const format = c.req.query('format') ?? 'opus'
    if (format !== 'opus' && format !== 'wav') return c.body(null, 400)
    const speech = deps.config.gradium
    if (!speech) return c.body(null, 503)
    const audioType = format === 'wav' ? 'audio/wav' : 'audio/ogg; codecs=opus'
    if (c.req.raw.method === 'HEAD') {
      c.header('Content-Type', audioType)
      c.header('Accept-Ranges', 'none')
      return c.body(null, 200)
    }
    try {
      const redact = redactor.forReservation(access.reservationId)
      const safeText = redact(selected.text)
      // Read a greeting naturally. Private details elsewhere stay in the authenticated text view.
      const greeting = safeText.replace(/\b(Hallo|Hi|Hey|Hello|Guten Tag)\s+(?:\[GUEST_NAME\][\s-]*)+(?=[,.!?]|$)/gi, '$1')
      const hasPrivateDetail = /\[(?:ADDRESS|CARD|CODE|EMAIL|GUEST_NAME|IBAN|NUMBER|PHONE|SECRET|TOKEN)\]/.test(greeting)
      let text = safeText
      if (hasPrivateDetail) {
        const privateReply = selected.language.toLowerCase().startsWith('de')
          ? 'Diese Antwort enthält persönliche Angaben. Du kannst sie im Chat lesen.'
          : 'This reply contains private details. You can read it in the chat.'
        text = redact(privateReply)
      } else if (greeting !== safeText) {
        text = redact(greeting)
      }
      const key = createHash('sha256').update(JSON.stringify([
        access.reservationId, caseId, selected.id, text, selected.language, speech.voiceId, format,
      ])).digest('base64url')
      c.header('Content-Type', audioType)
      c.header('Accept-Ranges', 'none')
      const clip = cache.get(key)
      if (clip) return c.body(clip)
      const rendering = cache.waiting(key)
      if (rendering) {
        const result = await rendering
        if (c.req.raw.signal.aborted) return c.body(null, 408)
        if (result === 'failed') return c.body(null, 502)
        // Recheck the guest grant, handover and current redacted reply after waiting. Oversized
        // clips stream to their original listener and take a new render budget on subsequent plays.
        return reply(c)
      }
      if (cache.full()) {
        c.header('Retry-After', '1')
        return c.body(null, 429)
      }
      const budget = takeSpeechBudget(deps.rateLimiter, 'guest', access.reservationId)
      if (!budget.ok) {
        if (budget.retryAfterSeconds) c.header('Retry-After', String(budget.retryAfterSeconds))
        return c.body(null, 429)
      }
      const audio = await cache.stream(key, c.req.raw.signal, () => streamGradiumReply(speech, { logger: deps.logger, fetch: request }, {
        text, language: selected.language, format, signal: c.req.raw.signal,
      }))
      const grant = deps.tokens.verifyGuestToken(c.req.param('token'))
      const latest = grant?.reservationId === access.reservationId ? currentReply(grant.reservationId) : 401
      if (typeof latest === 'number' || latest.text !== selected.text || latest.language !== selected.language ||
          latest.phaseRevision !== selected.phaseRevision) {
        void audio.cancel().catch(() => {})
        return c.body(null, typeof latest === 'number' ? latest : 409)
      }
      return c.body(audio)
    } catch {
      return c.body(null, 502)
    }
  }
  app.get(path, reply)
  return app
}

export function createGuestVoiceRoutes(deps: VoiceDeps, redactor: Redactor, request?: typeof fetch, separateCall?: (id: CaseId) => boolean) {
  const app = createGuestReplyRoutes(deps, redactor, id => deps.core.visibility.guestCase(deps.engine.world(), id, deps), request)
  // This guest route has no team-room transcript consent. Keep its microphone input on the host.
  app.route('/', createVoiceCallRoutes(deps, redactor, { separateCall, speech: deps.config.gradium, logger: deps.logger, fetch: request,
    transcribe: localCallTranscriber(deps.config.localWhisper) ?? null,
    staffTranscribe: deps.config.gradium ? configuredCallTranscriber(deps.config, { logger: deps.logger, clock: deps.clock, fetch: request }) : undefined,
    ice: callIce(process.env), httpsAudioFallback: true }))
  return app
}
