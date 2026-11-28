import { guestOwnsCase } from '../../core/guest-access'
import type { Actor } from '../../core/contracts/events'
import { createHmac } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { asId, type CaseId, type QuestionId, type StaffId } from '../../core/contracts/ids'
import type { HttpDeps } from '../../core/contracts/modules'
import type { GradiumConfig } from '../../core/contracts/config'
import { streamGradiumReply } from '../../adapters/gradium/guest-speech'
import { latestReview } from './proposal'
import type { Logger, Redactor } from '../../core/contracts/security'
import { toPcm24k } from '../../adapters/gradium/guest-audio'
import { takeSpeechBudget } from '../voice/speech-budget'
import { transcribeLocally } from '../../adapters/gradium/local-stt'
import { CallConflict, callLifecycle, createVoiceHandover } from './coordinator'
import { createCallRooms } from './room'
import { recordGroups } from './desk-records'

type CallDeps = Pick<HttpDeps, 'ids' | 'clock' | 'rateLimiter'> & {
  engine: Pick<HttpDeps['engine'], 'world' | 'submit' | 'eventsOfCase'>
  tokens: Pick<HttpDeps['tokens'], 'verifyGuestToken' | 'verifyStaffSession' | 'hasActiveStaffSession'>
  directory: Pick<HttpDeps['directory'], 'nextCheckIn' | 'getUnit' | 'getReservation'>
}
interface Options {
  turnNamespace?: (caseId:CaseId)=>string
  finishCall?: (caseId:CaseId,owner:StaffId,callId:string)=>Promise<void>
  captureAllowed?: (caseId:CaseId, staffId?:StaffId)=>boolean
  ticketActor?: Actor
  callPresence?: Parameters<typeof createVoiceHandover>[0]['callPresence']
  submitStaffCall?: Parameters<typeof createVoiceHandover>[0]['submitStaffCall']
  hasActiveStaffSession?: (who: StaffId) => boolean
  staffCookie?: string
  readStaffToken?: (ctx: Context) => string | undefined
  origin?: string
  ice?: {urls: string[]; secret: string}
  speech?: GradiumConfig
  logger?: Logger
  fetch?: typeof fetch
  transcribe?: (bytes: Uint8Array, mime: string, language: string) => Promise<string>
}
const turnSchema = z.strictObject({ key: z.uuid(), text: z.string().trim().min(1).max(2048),
  callId: z.string().min(1).max(150).optional(), questionId: z.string().min(1).max(150).optional() })
const identifier = z.strictObject({ callId: z.string().min(1).max(150) })
const audioTurn = turnSchema.omit({ text: true })
const maxAudio = 2 * 1024 * 1024
class CallAccessExpired extends Error {}
class TranscriptionDisabled extends Error {}
type Auth = { caseId: CaseId; participant: string; staffId?: StaffId; active(): boolean }

export function createVoiceCallRoutes(deps: CallDeps, redactor: Redactor, options: Options = {}) {
  const app = new Hono()
  const hasActiveStaffSession = options.hasActiveStaffSession ?? deps.tokens.hasActiveStaffSession
  function authenticatedOwner(ctx: Context) {
    const token = options.readStaffToken ? options.readStaffToken(ctx) : getCookie(ctx, options.staffCookie ?? 'arbio_staff')
    const session = deps.tokens.verifyStaffSession(token ?? '')
    return session?.sessionRef ? asId<StaffId>(session.sessionRef) : session?.staffId
  }
  const calls = createVoiceHandover({
    ...deps, redactor, turnNamespace:options.turnNamespace, ticketActor: options.ticketActor, callPresence: options.callPresence,
    hasActiveStaffSession, submitStaffCall: options.submitStaffCall,
  })
  const rooms = createCallRooms({ staffRelayOnly: options.ice?.urls.some(url => /^turns?:/i.test(url)) })
  function responseView(auth: Auth, role: 'guest' | 'staff') {
    if (!auth.active()) throw new CallAccessExpired()
    const v = calls.view(auth.caseId, role, auth.staffId)
    if ('proposal' in v && v.proposal) return { ...v, proposal: { ...v.proposal, speechAvailable: Boolean(options.speech && options.logger) } }
    if (options.ice && v.callId && (role === 'guest' || ('ownsCall' in v && v.ownsCall))) {
      const expiry = Math.floor(deps.clock.now().getTime() / 1000) + 3600
      const username = expiry + ':' + role + ':' + v.callId
      const credential = createHmac('sha1', options.ice.secret).update(username).digest('base64')
      return { ...v, iceServers: [{ urls: options.ice.urls, username, credential }] }
    }
    return v
  }
  const transcribing = new Set<string>()
  const transcribe = options.transcribe ?? (async (bytes, mime, language) => {
    const modelPath = process.env.LOCAL_WHISPER_MODEL?.trim()
    if (!modelPath) throw new Error('Local transcription unavailable')
    const pcm = await toPcm24k(bytes, mime)
    if (pcm.length > 24_000 * 2 * 35) throw new Error('Turn too long')
    return transcribeLocally({ modelPath }, pcm, language)
  })

  for (const role of ['guest', 'staff'] as const) {
    const base = role === 'guest' ? '/api/g/:token/cases/:caseId/call' : '/api/staff/cases/:caseId/call'
    type Vars = { Variables: { callAuth: Auth } }
    const sub = new Hono<Vars>()
    sub.use('*', async (ctx, next) => {
      ctx.header('Cache-Control', 'private, no-store')
      ctx.header('Referrer-Policy', 'no-referrer')
      ctx.header('X-Content-Type-Options', 'nosniff')
      const req = ctx.req
      const origin = req.header('origin')
      if (req.header('sec-fetch-site') === 'cross-site' || (origin && origin !== (options.origin ?? new URL(req.url).origin))) return ctx.body(null, 403)
      const caseId = asId<CaseId>(req.param('caseId')!)
      if (role === 'staff') {
        const staffId = authenticatedOwner(ctx)
        if (!staffId) return ctx.body(null, 401)
        if (req.method !== 'GET' && req.header('x-requested-with') !== 'backoffice') return ctx.body(null, 403)
        if (!deps.engine.world().cases[caseId]) return ctx.body(null, 404)
        ctx.set('callAuth', { caseId, participant: staffId, staffId, active: () => authenticatedOwner(ctx) === staffId })
      } else {
        const token = req.param('token')!
        const access = deps.tokens.verifyGuestToken(token)
        if (!access) return ctx.body(null, 401)
        const owns = () => guestOwnsCase(deps.engine.world().cases[caseId],deps.directory.getReservation(access.reservationId))
        if (!owns()) return ctx.body(null, 404)
        ctx.set('callAuth', { caseId, participant: access.reservationId,
          active: () => owns() && deps.tokens.verifyGuestToken(token)?.reservationId === access.reservationId })
      }
      await next()
    })
    sub.use('*', bodyLimit({ maxSize: maxAudio, onError: c => c.body(null, 413) }))
    sub.get('/', ctx => ctx.json(responseView(ctx.get('callAuth'), role)))
    function current(auth: Auth) {
      return callLifecycle(deps.engine.eventsOfCase(auth.caseId))
    }
    async function json(ctx: Context<Vars>, limit = 8192): Promise<unknown> {
      if (ctx.req.header('content-type')?.split(';')[0] !== 'application/json') return null
      const bytes = await ctx.req.arrayBuffer()
      if (!ctx.get('callAuth').active()) throw new CallAccessExpired()
      if (bytes.byteLength > limit) return null
      try { return JSON.parse(new TextDecoder().decode(bytes)) } catch { return null }
    }
    sub.post('/signal', async ctx => {
      const auth = ctx.get('callAuth')
      const callId = ctx.req.header('x-call-id')
      const signal = await json(ctx, 64 * 1024)
      const state = current(auth)
      if (!callId || state.callId !== callId || (role === 'staff' && state.owner !== auth.staffId)) return ctx.body(null, 409)
      if (role === 'guest' && state.owner && (hasActiveStaffSession?.(state.owner) === false ||
          options.callPresence?.present(auth.caseId, callId, state.owner) === false)) {
        rooms.releaseStaff(auth.caseId, callId, state.owner)
      }
      const result = rooms.exchange({ caseId: auth.caseId, callId, role, participantId: auth.participant }, signal)
      return ctx.json(result.body, result.status as 200 | 400 | 403 | 404 | 409 | 410 | 413 | 503)
    })
    sub.use('/turn', async (ctx, next) => {
      const auth = ctx.get('callAuth')
      if (options.captureAllowed && !options.captureAllowed(auth.caseId, auth.staffId))
        return ctx.json({ error: 'transcription_disabled' }, 403)
      await next()
    })
    sub.post('/turn', async ctx => {
      const auth = ctx.get('callAuth')
      const phaseRevision = current(auth).phaseRevision
      const mime = ctx.req.header('content-type')?.split(';')[0].trim().toLowerCase() ?? ''
      let raw: unknown
      if (mime.startsWith('audio/')) {
        const meta = audioTurn.safeParse({ key: ctx.req.header('x-turn-id'), callId: ctx.req.header('x-call-id'), questionId: ctx.req.header('x-question-id') })
        if (!meta.success) return ctx.body(null, 400)
        const state = current(auth)
        if (meta.data.questionId) {
          const q = deps.engine.world().questions[asId<QuestionId>(meta.data.questionId)]
          if (state.callId && (state.owner !== auth.staffId || meta.data.callId !== state.callId)) return ctx.body(null, 409)
          if (!auth.staffId || !q?.caseIds.includes(auth.caseId) || !q.bundleKey.startsWith('voice/') || q.status !== 'open') return ctx.body(null, 403)
        } else if (state.callId !== meta.data.callId || (role === 'staff' && state.owner !== auth.staffId)) return ctx.body(null, 409)
        const participant = role + ':' + auth.participant
        if (transcribing.size >= 4 || transcribing.has(participant)) {
          ctx.header('Retry-After', '1')
          return ctx.body(null, 429)
        }
        const budget = takeSpeechBudget(deps.rateLimiter, role, auth.participant)
        if (!budget.ok) {
          if (budget.retryAfterSeconds) ctx.header('Retry-After', String(budget.retryAfterSeconds))
          return ctx.body(null, 429)
        }
        transcribing.add(participant)
        try {
          const bytes = new Uint8Array(await ctx.req.arrayBuffer())
          if (!auth.active()) return ctx.body(null, 401)
          if (!bytes.length) return ctx.body(null, 400)
          const text = await transcribe(bytes, mime, deps.engine.world().cases[auth.caseId].language)
          if (!auth.active()) return ctx.body(null, 401)
          if (!text.trim()) return ctx.body(null, 204)
          raw = { ...meta.data, text }
        } catch { return ctx.body(null, 503) }
        finally { transcribing.delete(participant) }
      } else {
        if (!deps.rateLimiter.take('call-turn:' + role + ':' + auth.participant).ok) return ctx.body(null, 429)
        raw = await json(ctx)
      }
      const turn = turnSchema.safeParse(raw)
      if (!turn.success) return ctx.body(null, 400)
      await calls.turn(auth.caseId, auth.staffId, { ...turn.data, phaseRevision,
        questionId: turn.data.questionId ? asId<QuestionId>(turn.data.questionId) : undefined }, () => {
        if (!auth.active()) throw new CallAccessExpired()
        if (options.captureAllowed && !options.captureAllowed(auth.caseId, auth.staffId)) throw new TranscriptionDisabled()
        return true
      })
      return ctx.json(responseView(auth, role))
    })
    if (role === 'staff') sub.post('/lookup', async ctx => {
      const auth = ctx.get('callAuth')
      if (!auth.staffId) return ctx.body(null, 401)
      if (!deps.rateLimiter.take('call-lookup:' + auth.staffId).ok) return ctx.body(null, 429)
      const query = identifier.extend({group: z.enum(recordGroups)}).safeParse(await json(ctx))
      if (!query.success) return ctx.body(null, 400)
      return ctx.json(calls.lookup(auth.caseId, auth.staffId, query.data.callId, query.data.group))
    })
    if (role === 'staff') sub.get('/proposal-speech', async ctx => {
      const { caseId, staffId } = ctx.get('callAuth')
      if (!options.speech || !options.logger) return ctx.body(null, 503)
      const currentProposal = () => {
        const saved = latestReview(deps.engine.eventsOfCase(caseId))
        const view = calls.view(caseId, 'staff', staffId)
        if ('proposal' in view && view.proposal && saved?.staffId === staffId && view.phase === 'assistant' &&
            view.proposal.status === 'review' && view.proposal.revision === ctx.req.query('revision')) return view.proposal
      }
      const proposal = currentProposal()
      if (!proposal) return ctx.body(null, 409)
      const mime = 'audio/wav'
      if (ctx.req.raw.method === 'HEAD') { ctx.header('Content-Type', mime); return ctx.body(null, 200) }
      if (!deps.rateLimiter.take('call-readback:' + staffId).ok) return ctx.body(null, 429)
      const c = deps.engine.world().cases[caseId]
      const de = c.language.toLowerCase().startsWith('de')
      const intro = de ? 'Ich schlage diese nächsten Schritte vor.' : 'Here is my proposed follow-up.'
      const question = de ? 'Soll ich diese Schritte jetzt übernehmen?' : 'Would you like me to carry out these steps now?'
      // Titles and questions come exclusively from our catalog; spoken transcripts stay private.
      const summary = [intro, ...proposal.steps.map(s => s.title), question].join(' ')
      try {
        const audio = await streamGradiumReply(options.speech, { logger: options.logger, fetch: options.fetch }, {
          language: c.language, text: redactor.forReservation(c.reservationId)(summary), format: 'wav', signal: ctx.req.raw.signal,
        })
        const active = ctx.get('callAuth').active()
        if (!active || !currentProposal()) {
          void audio.cancel().catch(() => {})
          return ctx.body(null, active ? 409 : 401)
        }
        ctx.header('Content-Type', mime)
        return ctx.body(audio)
      } catch { return ctx.body(null, 502) }
    })
    if (role === 'staff') for (const decision of ['approve', 'decline'] as const) {
      sub.post('/' + decision, async ctx => {
        const auth = ctx.get('callAuth')
        const body = identifier.extend({ revision: z.string().regex(/^[a-f0-9]{64}$/) }).safeParse(await json(ctx))
        if (!body.success) return ctx.body(null, 400)
        await calls.decide(auth.caseId, auth.staffId!, body.data.callId, body.data.revision, decision === 'approve' ? 'approved' : 'declined')
        return ctx.json(responseView(auth, role))
      })
    }
    if (role === 'staff') for (const action of ['join', 'return'] as const) {
      sub.post('/' + action, async ctx => {
        const auth = ctx.get('callAuth')
        const body = identifier.safeParse(await json(ctx))
        if (!body.success) return ctx.body(null, 400)
        if (action === 'join') {
          const previous = current(auth).owner
          await calls.join(auth.caseId, auth.staffId!, body.data.callId)
          if (previous && previous !== auth.staffId) rooms.releaseStaff(auth.caseId, body.data.callId, previous)
        } else {
          if (options.finishCall) await options.finishCall(auth.caseId,auth.staffId!,body.data.callId)
          else await calls.handback(auth.caseId, auth.staffId!, body.data.callId)
          rooms.close(auth.caseId, body.data.callId)
        }
        return ctx.json(responseView(auth, role))
      })
    }
    sub.onError((err, c) => err instanceof TranscriptionDisabled
      ? c.json({error: 'transcription_disabled'}, 403)
      : c.body(null, err instanceof CallAccessExpired ? 401 : err instanceof CallConflict ? 409 : 500))
    app.route(base, sub)
  }
  return app
}
