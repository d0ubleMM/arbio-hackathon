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
import { localCallTranscriber, type CallTranscriber } from './audio-config'
import { toPcm24k } from '../../adapters/gradium/guest-audio'
import { encodeWav } from '../../adapters/gradium/audio'
import { localVoiceEmotion, recognizeVoiceEmotion } from '../../adapters/voice-emotion'
import { hasNegativeVoiceEmotion, type VoiceEmotionRecognizer, type VoiceEmotionResult } from '../../core/contracts/voice-emotion'
import { serviceBookingAllows, serviceReplyContext } from '../../core/service-recovery/state'
import { takeSpeechBudget } from '../voice/speech-budget'
import { speechLanguage, spokenWords } from '../../adapters/gradium/local-stt'
import { CallConflict, CallSpeechUnavailable, callLifecycle, createVoiceHandover } from './coordinator'
import { createCallRooms } from './room'
import { AUDIO_TYPE, createCallAudioRelay, readCallAudioPacket } from '../phone-handoff/audio-relay'
import { readCaptureWindow } from './capture-window'
import { recordGroups } from './desk-records'

type CallDeps = Pick<HttpDeps, 'ids' | 'clock' | 'rateLimiter' | 'guestWhatsApp'> & {
  engine: Pick<HttpDeps['engine'], 'world' | 'submit' | 'eventsOfCase'>
  tokens: Pick<HttpDeps['tokens'], 'verifyGuestToken' | 'verifyStaffSession' | 'hasActiveStaffSession'>
  directory: Pick<HttpDeps['directory'], 'nextCheckIn' | 'getUnit' | 'getReservation'>
}
interface Options {
  turnNamespace?: (caseId:CaseId)=>string
  finishCall?: (caseId:CaseId,owner:StaffId,callId:string)=>Promise<void>
  captureAllowed?: (caseId:CaseId, staffId?:StaffId)=>boolean
  captureRevision?: (caseId:CaseId)=>string | undefined
  requireCaptureRevision?: (caseId:CaseId)=>boolean
  separateCall?: (caseId:CaseId)=>boolean
  ticketActor?: Actor
  callPresence?: Parameters<typeof createVoiceHandover>[0]['callPresence']
  submitStaffCall?: Parameters<typeof createVoiceHandover>[0]['submitStaffCall']
  hasActiveStaffSession?: (who: StaffId) => boolean
  staffCookie?: string
  readStaffToken?: (ctx: Context) => string | undefined
  origin?: string
  ice?: {urls: string[]; secret: string}
  /** Explicit alternate transport mounted for this call route. */
  audioTransport?: 'https' | 'direct'
  /** The ordinary booking routes can carry PCM themselves when TURN is unavailable. */
  httpsAudioFallback?: boolean
  speech?: GradiumConfig
  logger?: Logger
  fetch?: typeof fetch
  transcribe?: CallTranscriber | null
  /** Optional cloud-capable path for the current staff microphone owner. */
  staffTranscribe?: CallTranscriber
  voiceEmotion?: VoiceEmotionRecognizer | null
}
const turnSchema = z.strictObject({ key: z.uuid(), text: z.string().trim().min(1).max(2048),
  callId: z.string().min(1).max(150).optional(), questionId: z.string().min(1).max(150).optional() })
const identifier = z.strictObject({ callId: z.string().min(1).max(150) })
const audioTurn = turnSchema.omit({ text: true })
const maxAudio = 2 * 1024 * 1024
class CallAccessExpired extends Error {}
class TranscriptionDisabled extends Error {}
type Auth = { caseId: CaseId; participant: string; staffId?: StaffId; staffAccount?: StaffId; active(): boolean }

export function createVoiceCallRoutes(deps: CallDeps, redactor: Redactor, options: Options = {}) {
  const app = new Hono()
  const hasActiveStaffSession = options.hasActiveStaffSession ?? deps.tokens.hasActiveStaffSession
  function staffGrant(token: string | undefined) {
    const session = deps.tokens.verifyStaffSession(token ?? '')
    if (session) return { owner: session.sessionRef ? asId<StaffId>(session.sessionRef) : session.staffId, account: session.staffId }
  }
  const calls = createVoiceHandover({
    ...deps, redactor, turnNamespace:options.turnNamespace, ticketActor: options.ticketActor, callPresence: options.callPresence,
    hasActiveStaffSession, submitStaffCall: options.submitStaffCall,
    nativeCallbackPending: id => deps.guestWhatsApp?.pendingCallback?.(id) === true,
  })
  const rooms = createCallRooms({ staffRelayOnly: options.ice?.urls.some(url => /^turns?:/i.test(url)) })
  const relay = options.httpsAudioFallback && !options.ice && !options.audioTransport ? createCallAudioRelay() : undefined
  let audioTransfers = 0
  const transcribe = options.transcribe === undefined ? localCallTranscriber() : options.transcribe
  function responseView(auth: Auth, role: 'guest' | 'staff') {
    if (!auth.active()) throw new CallAccessExpired()
    const state = calls.view(auth.caseId, role, auth.staffId)
    const staffSpeech = role === 'staff' && 'ownsCall' in state && state.ownsCall && options.staffTranscribe
    const audio = {
      transcription: Boolean((transcribe || staffSpeech) && (!options.captureAllowed || options.captureAllowed(auth.caseId, auth.staffId))),
      ...(options.requireCaptureRevision?.(auth.caseId) && { serverTime: Date.now() }),
      ...(options.captureRevision && { consentRevision: options.captureRevision(auth.caseId) }),
      transport: options.audioTransport ?? (options.ice ? 'turn' : relay ? 'https' : null),
    }
    const v = { ...state, audio, ...('proposal' in state && state.proposal && {
      proposal: { ...state.proposal, speechAvailable: Boolean(options.speech && options.logger) },
    }) }
    if (options.ice && v.callId && (role === 'guest' || ('ownsCall' in v && v.ownsCall))) {
      // TURN validates the expiry against wall time even when case events use the replay clock.
      const expiry = Math.floor(Date.now() / 1000) + 3600
      const username = expiry + ':' + role + ':' + v.callId
      const credential = createHmac('sha1', options.ice.secret).update(username).digest('base64')
      return { ...v, iceServers: [{ urls: options.ice.urls, username, credential }] }
    }
    return v
  }
  const transcribing = new Set<string>()
  const recognizer = options.voiceEmotion === null ? undefined : options.voiceEmotion ?? localVoiceEmotion
  async function readAudio(readSpeech: CallTranscriber, bytes: Uint8Array, mime: string, language: string, role: 'guest' | 'staff') {
    const pcm = role === 'guest' ? await toPcm24k(bytes, mime).catch(() => undefined) : undefined
    if (pcm && pcm.length > 24_000 * 2 * 35) throw new Error('Turn too long')
    const recognize = (hint: string | undefined) => pcm && recognizer
      ? recognizeVoiceEmotion(encodeWav(pcm, 24_000), recognizer, hint)
      : undefined
    try {
      const raw = await readSpeech(bytes, mime, language, { role, pcm })
      const result = typeof raw === 'string' ? { text: raw } : raw
      const text = spokenWords(result.text)
      return { text, voiceEmotion: text ? recognize(speechLanguage(language, result.detectedLanguage)) : undefined }
    } catch (error) {
      const voiceEmotion = recognize(language)
      if (hasNegativeVoiceEmotion(voiceEmotion)) return { text: '', voiceEmotion }
      throw error
    }
  }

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
        const token = options.readStaffToken ? options.readStaffToken(ctx) : getCookie(ctx, options.staffCookie ?? 'arbio_staff')
        const grant = staffGrant(token)
        if (!grant) return ctx.body(null, 401)
        if (req.method !== 'GET' && req.header('x-requested-with') !== 'backoffice') return ctx.body(null, 403)
        if (!deps.engine.world().cases[caseId]) return ctx.body(null, 404)
        ctx.set('callAuth', { caseId, participant: grant.owner, staffId: grant.owner, staffAccount: grant.account,
          active: () => !options.separateCall?.(caseId) && staffGrant(token)?.owner === grant.owner })
      } else {
        const token = req.param('token')!
        const access = deps.tokens.verifyGuestToken(token)
        if (!access) return ctx.body(null, 401)
        const owns = () => guestOwnsCase(deps.engine.world().cases[caseId],deps.directory.getReservation(access.reservationId))
        if (!owns()) return ctx.body(null, 404)
        ctx.set('callAuth', { caseId, participant: access.reservationId,
          active: () => !options.separateCall?.(caseId) && owns() && deps.tokens.verifyGuestToken(token)?.reservationId === access.reservationId })
      }
      if (options.separateCall?.(caseId)) {
        if (req.method !== 'GET' || !req.path.endsWith('/call')) return ctx.body(null, 409)
        return ctx.json({ phase: callLifecycle(deps.engine.eventsOfCase(caseId)).phase, teamCallOnHold: true,
          audio: { transcription: false, transport: null } })
      }
      await next()
    })
    // Read this endpoint before the larger dictation middleware buffers a chunked request.
    if (relay) sub.post('/audio', async ctx => {
      const auth = ctx.get('callAuth')
      if (ctx.req.header('x-requested-with') !== 'backoffice') return ctx.body(null, 403)
      if (ctx.req.header('content-type')?.toLowerCase() !== AUDIO_TYPE) return ctx.body(null, 415)
      // A different tab can replace this browser's staff cookie while a microphone is running.
      if (role === 'staff' && ctx.req.header('x-call-owner') !== auth.staffId) return ctx.body(null, 409)
      const callId = ctx.req.header('x-call-id')
      const first = current(auth)
      if (!callId || first.callId !== callId || (role === 'staff' && first.owner !== auth.staffId)) return ctx.body(null, 409)
      if (!first.owner || hasActiveStaffSession?.(first.owner) === false) {
        // The guest may enable their microphone while the service desk is still ringing.
        ctx.header('x-audio-peer', '0')
        return ctx.body(null, 204)
      }
      if (audioTransfers >= 96) return ctx.body(null, 429)
      audioTransfers++
      try {
        const body = await readCallAudioPacket(ctx.req.raw)
        if (!body.ok) return ctx.body(null, body.status)
        if (!auth.active()) return ctx.body(null, 401)
        const state = current(auth)
        if (state.phaseRevision !== first.phaseRevision || state.callId !== callId ||
            !state.owner || hasActiveStaffSession?.(state.owner) === false) return ctx.body(null, 409)
        // The phase revision changes even when another staff session takes the same call.
        return relay.exchange(auth.caseId, callId + '/' + state.phaseRevision, role, ctx.req.raw.headers,
          body.bytes, ctx.req.query('leave') === '1', auth.active)
      } finally { audioTransfers-- }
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
      if (relay) return ctx.body(null, 409)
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
      const consent = options.captureRevision?.(auth.caseId)
      const captureWindow = options.requireCaptureRevision?.(auth.caseId)
        ? readCaptureWindow(ctx.req.raw.headers, Date.now()) : undefined
      const stamped = ctx.req.header('x-transcription-revision')
      if (consent && (stamped !== undefined || options.requireCaptureRevision?.(auth.caseId)) && stamped !== consent)
        return ctx.json({ error: 'transcription_disabled' }, 403)
      const canCapture = () => consent === options.captureRevision?.(auth.caseId) &&
        (!options.captureAllowed || options.captureAllowed(auth.caseId, auth.staffId))
      const initialCase = deps.engine.world().cases[auth.caseId]
      const activePrompt = role === 'guest' && initialCase &&
        serviceBookingAllows(initialCase, deps.directory.getReservation(initialCase.reservationId)) ? serviceReplyContext(initialCase) : undefined
      const servicePrompt = role === 'guest' ? activePrompt ?? null : undefined
      const mime = ctx.req.header('content-type')?.split(';')[0].trim().toLowerCase() ?? ''
      let raw: unknown
      let voiceEmotion: VoiceEmotionResult | undefined
      if (mime.startsWith('audio/')) {
        const microphoneOwner = ctx.req.header('x-call-owner')
        if (role === 'staff' && microphoneOwner !== undefined && microphoneOwner !== auth.staffId) return ctx.body(null, 409)
        const meta = audioTurn.safeParse({ key: ctx.req.header('x-turn-id'), callId: ctx.req.header('x-call-id'), questionId: ctx.req.header('x-question-id') })
        if (!meta.success) return ctx.body(null, 400)
        const state = current(auth)
        if (meta.data.questionId) {
          const q = deps.engine.world().questions[asId<QuestionId>(meta.data.questionId)]
          if (state.callId && (state.owner !== auth.staffId || meta.data.callId !== state.callId)) return ctx.body(null, 409)
          if (!auth.staffId || !q?.caseIds.includes(auth.caseId) || !q.bundleKey.startsWith('voice/') || q.status !== 'open') return ctx.body(null, 403)
        } else if (state.callId !== meta.data.callId || (role === 'staff' && state.owner !== auth.staffId)) return ctx.body(null, 409)
        const staffSpeech = role === 'staff' && !meta.data.questionId && microphoneOwner !== undefined &&
          state.phase === 'staff' && state.callId !== undefined && state.owner === auth.staffId ? options.staffTranscribe : undefined
        const readSpeech = staffSpeech ?? transcribe
        if (!readSpeech) return ctx.body(null, 503)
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
          if (!canCapture()) return ctx.body(null, 403)
          if (staffSpeech && current(auth).phaseRevision !== phaseRevision) return ctx.body(null, 409)
          if (!bytes.length) return ctx.body(null, 400)
          const spoken = await readAudio(readSpeech, bytes, mime, deps.engine.world().cases[auth.caseId].language, role)
          if (!auth.active()) return ctx.body(null, 401)
          if (!spoken.text.trim() && !hasNegativeVoiceEmotion(spoken.voiceEmotion)) return ctx.body(null, 204)
          voiceEmotion = spoken.voiceEmotion
          raw = { ...meta.data, text: spoken.text }
        } catch { return ctx.body(null, 503) }
        finally { transcribing.delete(participant) }
      } else {
        if (!deps.rateLimiter.take('call-turn:' + role + ':' + auth.participant).ok) return ctx.body(null, 429)
        raw = await json(ctx)
      }
      const turn = (hasNegativeVoiceEmotion(voiceEmotion) ? turnSchema.extend({ text: z.string().trim().max(2048) }) : turnSchema).safeParse(raw)
      if (!turn.success) return ctx.body(null, 400)
      await calls.turn(auth.caseId, auth.staffId, { ...turn.data, phaseRevision, captureWindow, voiceEmotion, servicePrompt,
        via: mime.startsWith('audio/') ? 'voice' : 'chat',
        questionId: turn.data.questionId ? asId<QuestionId>(turn.data.questionId) : undefined }, () => {
        if (!auth.active()) throw new CallAccessExpired()
        if (!canCapture()) throw new TranscriptionDisabled()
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
          await calls.join(auth.caseId, auth.staffId!, body.data.callId, auth.active)
          if (previous && previous !== auth.staffId) rooms.releaseStaff(auth.caseId, body.data.callId, previous)
        } else {
          if (options.finishCall) await options.finishCall(auth.caseId,auth.staffId!,body.data.callId)
          else await calls.handback(auth.caseId, auth.staffId!, body.data.callId, auth.staffAccount, auth.active)
          rooms.close(auth.caseId, body.data.callId)
        }
        return ctx.json(responseView(auth, role))
      })
    }
    sub.onError((err, c) => err instanceof TranscriptionDisabled
      ? c.json({error: 'transcription_disabled'}, 403)
      : c.body(null, err instanceof CallAccessExpired ? 401 : err instanceof CallConflict ? 409 : err instanceof CallSpeechUnavailable ? 503 : 500))
    app.route(base, sub)
  }
  return app
}
