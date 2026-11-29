import { createHash } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import type { GradiumConfig } from '../../core/contracts/config'
import type { StaffId } from '../../core/contracts/ids'
import type { HttpDeps } from '../../core/contracts/modules'
import type { Redactor } from '../../core/contracts/security'
import { toPcm24k } from '../../adapters/gradium/guest-audio'
import { streamGradiumReply } from '../../adapters/gradium/guest-speech'
import { transcribeLocally } from '../../adapters/gradium/local-stt'
import { createStaffVoiceNavController, type StaffVoiceNavController } from './controller'
import { createGeminiStaffVoiceNavigator, DEFAULT_DECISION_MODEL } from './decisions-client'
import { createMockStaffVoiceNavigator } from './mock-navigator'
import { containsSensitivePlaceholder, createInboxRedactor } from './redaction'
import type { StaffUiContext, StaffVoiceNavigator, TeamFilter } from './types'

const MAX_AUDIO_BYTES = 2 * 1024 * 1024
const MAX_JSON_BYTES = 32 * 1024
const MAX_LOCAL_STT_CONCURRENCY = 4
const SECOND_FACTOR_WINDOW_MS = 5 * 60_000
const MAX_SECOND_FACTOR_FAILURES_PER_WINDOW = 5

const INBOX_TABS = ['questions', 'cases', 'issues', 'tickets', 'notices', 'rules'] as const
const ITEM_KINDS = ['question', 'case', 'issue', 'ticket', 'notice', 'rule'] as const
const TEAM_FILTERS = [
  'all',
  'maintenance',
  'cleaning',
  'local_ops',
  'guest_comms',
  'guest_experience',
  'central_ops',
  'finance',
] as const

const SAFE_ID_PATTERN = /^[^\u0000-\u001F\u007F]+$/

const LanguageSchema = z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/).max(16).default('en')

const UiContextSchema = z.strictObject({
  activeTab: z.enum(INBOX_TABS),
  teamFilter: z.enum(TEAM_FILTERS).optional(),
  focused: z.strictObject({ kind: z.enum(ITEM_KINDS), id: z.string().min(1).max(160).regex(SAFE_ID_PATTERN) }).optional(),
  recentItemKeys: z.array(z.string().min(1).max(180).regex(SAFE_ID_PATTERN)).max(20).optional(),
  visibleIds: z.record(z.enum(INBOX_TABS), z.array(z.string().min(1).max(160).regex(SAFE_ID_PATTERN)).max(60)).optional(),
  pendingActionId: z.string().min(1).max(120).regex(SAFE_ID_PATTERN).optional(),
  language: LanguageSchema,
})

const TextCommandSchema = z.strictObject({
  text: z.string().trim().min(1).max(1500),
  uiContext: UiContextSchema,
})

const ConfirmSchema = z.strictObject({
  pendingActionId: z.string().min(1).max(120),
  decision: z.enum(['confirm', 'cancel']),
  secondFactorPasscode: z.string().min(1).max(200).optional(),
})

const BriefSpeechSchema = z.strictObject({
  text: z.string().trim().min(1).max(600),
  language: LanguageSchema,
  format: z.enum(['opus', 'wav']).default('wav'),
})

export type StaffVoiceRouteDeps = Pick<
  HttpDeps,
  'directory' | 'playbooks' | 'policyRules' | 'clock' | 'ids' | 'rateLimiter' | 'logger' | 'phoneCallsWaiting'
> & {
  engine: Pick<HttpDeps['engine'], 'world' | 'submit' | 'interpretStaffAnswer'> & Partial<Pick<HttpDeps['engine'], 'eventsOfCase'>>
  core: { visibility: Pick<HttpDeps['core']['visibility'], 'staffInbox'> }
  tokens: Pick<HttpDeps['tokens'], 'verifyStaffSession' | 'hasActiveStaffSession'>
  config: Partial<Pick<HttpDeps['config'], 'gemini' | 'gradium' | 'localWhisper' | 'demoMode'>>
}

export interface StaffVoiceRouteOptions {
  staffCookie?: string
  navigator?: StaffVoiceNavigator
  controller?: StaffVoiceNavController
  speech?: GradiumConfig
  fetch?: typeof fetch
  securityClock?: StaffVoiceRouteDeps['clock']
  verifySecondFactor?: (code: string) => boolean
  transcribe?: (bytes: Uint8Array, mime: string, language: string) => Promise<string>
  draftStaffReply?: (input: {
    caseId: import('../../core/contracts/ids').CaseId
    language: string
    instruction: import('../../core/contracts/security').RedactedText
  }) => Promise<string>
}

type RouteVars = { Variables: { staffId: StaffId; sessionHash: string; ownerId: StaffId; sessionActive: () => boolean; commandSignal: AbortSignal } }

async function readJsonBody(ctx: Context, maxBytes = MAX_JSON_BYTES): Promise<unknown | null> {
  const ct = ctx.req.header('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (ct !== 'application/json') return null
  const buf = await ctx.req.arrayBuffer()
  if (buf.byteLength > maxBytes) return null
  try {
    return JSON.parse(new TextDecoder().decode(buf))
  } catch {
    return null
  }
}

/**
 * Authenticated Hono routes for the Jev-style Staff Voice Navigator (Decisions API).
 * Runtime forwards /api/staff/voice-nav to this app through createApp's mount table.
 */
export function createStaffVoiceNavRoutes(
  deps: StaffVoiceRouteDeps,
  redactor: Redactor,
  options: StaffVoiceRouteOptions = {},
) {
  const navigator =
    options.navigator ??
    (deps.config.gemini?.apiKey
      ? createGeminiStaffVoiceNavigator({
          apiKey: deps.config.gemini.apiKey,
          model: deps.config.gemini.modelDecision ?? DEFAULT_DECISION_MODEL,
          fetch: options.fetch,
          clock: deps.clock,
          logger: deps.logger,
        })
      : createMockStaffVoiceNavigator())

  const commandsAvailable = Boolean(options.controller || options.navigator || deps.config.gemini?.apiKey || deps.config.demoMode)
  const controller =
    options.controller ??
    createStaffVoiceNavController({
      engine: deps.engine,
      secondFactorAvailable: options.verifySecondFactor !== undefined,
      visibility: deps.core.visibility,
      directory: deps.directory,
      playbooks: deps.playbooks,
      policyRules: deps.policyRules,
      clock: deps.clock,
      ids: deps.ids,
      redactor,
      navigator,
      logger: deps.logger,
      draftStaffReply: options.draftStaffReply,
      hasActiveStaffSession: deps.tokens.hasActiveStaffSession,
      hasActiveDeskCall: (caseId) => deps.phoneCallsWaiting?.().some((signal) => signal.caseId === caseId) === true,
      confirmationClock: options.securityClock,
    })

  const securityClock = options.securityClock ?? deps.clock
  let transcribing = 0
  const secondFactorFailureBuckets = new Map<string, number[]>()

  function checkSecondFactorThrottle(staffId: StaffId): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const staffBudget = deps.rateLimiter.take('staff-nav-2fa:' + staffId)
    if (!staffBudget.ok) {
      return { ok: false, retryAfterSeconds: staffBudget.retryAfterSeconds ?? 60 }
    }
    const globalBudget = deps.rateLimiter.take('staff-nav-2fa:global')
    if (!globalBudget.ok) {
      return { ok: false, retryAfterSeconds: globalBudget.retryAfterSeconds ?? 60 }
    }
    const nowMs = securityClock.now().getTime()
    const cutoff = nowMs - SECOND_FACTOR_WINDOW_MS
    for (const key of [staffId, '__global__']) {
      const timestamps = (secondFactorFailureBuckets.get(key) ?? []).filter((t) => t > cutoff)
      secondFactorFailureBuckets.set(key, timestamps)
      if (timestamps.length >= MAX_SECOND_FACTOR_FAILURES_PER_WINDOW) {
        const retryMs = Math.max(1000, timestamps[0] + SECOND_FACTOR_WINDOW_MS - nowMs)
        return { ok: false, retryAfterSeconds: Math.ceil(retryMs / 1000) }
      }
    }
    return { ok: true }
  }

  function recordSecondFactorFailure(staffId: StaffId): void {
    const nowMs = securityClock.now().getTime()
    const cutoff = nowMs - SECOND_FACTOR_WINDOW_MS
    for (const key of [staffId, '__global__']) {
      const timestamps = (secondFactorFailureBuckets.get(key) ?? []).filter((t) => t > cutoff)
      timestamps.push(nowMs)
      secondFactorFailureBuckets.set(key, timestamps)
    }
  }
  const localWhisper = deps.config.localWhisper
  const localSttAvailable = commandsAvailable && Boolean(options.transcribe ?? localWhisper?.modelPath)
  const transcribe =
    options.transcribe ??
    (async (bytes: Uint8Array, mime: string, language: string) => {
      const modelPath = localWhisper?.modelPath
      const executable = localWhisper?.executable
      if (!modelPath) throw new Error('Local transcription unavailable')
      const pcm = await toPcm24k(bytes, mime)
      if (pcm.length > 24_000 * 2 * 35) throw new Error('Audio clip too long')
      return transcribeLocally({ modelPath, executable }, pcm, language)
    })

  const speechConfig = options.speech ?? deps.config.gradium
  const staffCookie = options.staffCookie ?? 'arbio_staff'

  const app = new Hono()
  const sub = new Hono<RouteVars>()

  sub.use('*', async (ctx, next) => {
    ctx.header('Cache-Control', 'private, no-store')
    ctx.header('Referrer-Policy', 'no-referrer')
    ctx.header('X-Content-Type-Options', 'nosniff')
    ctx.header('Cross-Origin-Resource-Policy', 'same-origin')

    const origin = ctx.req.header('origin')
    if (ctx.req.header('sec-fetch-site') === 'cross-site' || (origin && origin !== new URL(ctx.req.url).origin)) {
      return ctx.body(null, 403)
    }

    const rawCookie = getCookie(ctx, staffCookie) ?? ''
    const session = deps.tokens.verifyStaffSession(rawCookie)
    if (!session) return ctx.body(null, 401)
    if (ctx.req.method !== 'GET' && ctx.req.header('x-requested-with') !== 'backoffice') {
      return ctx.body(null, 403)
    }
    const sessionHash = createHash('sha256').update(rawCookie).digest('hex')
    ctx.set('staffId', session.staffId)
    ctx.set('sessionHash', sessionHash)
    ctx.set('ownerId', (session.sessionRef ?? session.staffId) as StaffId)
    ctx.set('sessionActive', () => deps.tokens.verifyStaffSession(rawCookie)?.staffId === session.staffId)
    await next()
  })

  sub.use('*', bodyLimit({ maxSize: MAX_AUDIO_BYTES, onError: (c) => c.body(null, 413) }))

  sub.get('/capabilities', (ctx) => ctx.json({
    commandsAvailable, localSttAvailable, secondFactorAvailable: options.verifySecondFactor !== undefined,
  }))

  sub.get('/ranked', (ctx) => {
    const staffId = ctx.get('staffId')
    const budget = deps.rateLimiter.take('staff-nav-read:' + staffId)
    if (!budget.ok) {
      if (budget.retryAfterSeconds) ctx.header('Retry-After', String(budget.retryAfterSeconds))
      return ctx.body(null, 429)
    }
    const rawTeam = ctx.req.query('team')
    let teamFilter: TeamFilter | undefined
    if (rawTeam !== undefined) {
      const parsed = z.enum(TEAM_FILTERS).safeParse(rawTeam)
      if (!parsed.success) return ctx.body(null, 400)
      teamFilter = parsed.data
    }
    return ctx.json(controller.getRankedInbox(teamFilter))
  })

  const commands = new Map<string, AbortController>()
  sub.use('/command', async (ctx, next) => {
    if (!commandsAvailable) return ctx.body(null, 503)
    const sessionHash = ctx.get('sessionHash')
    const current = new AbortController()
    commands.get(sessionHash)?.abort()
    commands.set(sessionHash, current)
    ctx.set('commandSignal', AbortSignal.any([current.signal, ctx.req.raw.signal]))
    try {
      await next()
    } finally {
      if (commands.get(sessionHash) === current) commands.delete(sessionHash)
    }
  })

  sub.post('/command', async (ctx) => {
    const staffId = ctx.get('staffId')
    const contentType = ctx.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''

    let utterance = ''
    let uiContext: StaffUiContext

    if (contentType === 'application/json') {
      const budget = deps.rateLimiter.take('staff-nav:' + staffId)
      if (!budget.ok) {
        if (budget.retryAfterSeconds) ctx.header('Retry-After', String(budget.retryAfterSeconds))
        return ctx.body(null, 429)
      }
      const parsed = TextCommandSchema.safeParse(await readJsonBody(ctx))
      if (!parsed.success) return ctx.body(null, 400)
      utterance = parsed.data.text
      uiContext = parsed.data.uiContext
    } else if (contentType.startsWith('audio/')) {
      const headerContext = ctx.req.header('x-ui-context')
      if (!headerContext) return ctx.body(null, 400)
      let rawCtx: unknown
      try {
        rawCtx = JSON.parse(headerContext)
      } catch {
        return ctx.body(null, 400)
      }
      const parsedCtx = UiContextSchema.safeParse(rawCtx)
      if (!parsedCtx.success) return ctx.body(null, 400)
      uiContext = parsedCtx.data

      const budget = deps.rateLimiter.take('staff-nav-asr:' + staffId)
      if (!budget.ok || transcribing >= MAX_LOCAL_STT_CONCURRENCY) {
        if (!budget.ok && budget.retryAfterSeconds) ctx.header('Retry-After', String(budget.retryAfterSeconds))
        return ctx.body(null, 429)
      }
      // Reserve concurrency slot synchronously before any await to prevent async TOCTOU overshoot.
      transcribing++
      try {
        const bytes = new Uint8Array(await ctx.req.arrayBuffer())
        if (bytes.byteLength === 0) return ctx.body(null, 400)
        utterance = (await transcribe(bytes, contentType, uiContext.language)).trim()
      } catch {
        return ctx.body(null, 503)
      } finally {
        transcribing--
      }
    } else if (contentType === 'multipart/form-data') {
      const budget = deps.rateLimiter.take('staff-nav-asr:' + staffId)
      if (!budget.ok || transcribing >= MAX_LOCAL_STT_CONCURRENCY) {
        if (!budget.ok && budget.retryAfterSeconds) ctx.header('Retry-After', String(budget.retryAfterSeconds))
        return ctx.body(null, 429)
      }
      // Reserve concurrency slot synchronously before awaiting formData()/arrayBuffer()/transcribe().
      transcribing++
      try {
        const form = await ctx.req.formData().catch(() => null)
        if (!form) return ctx.body(null, 400)
        const ctxField = form.get('uiContext')
        const audioField = form.get('audio')
        if (typeof ctxField !== 'string' || !(audioField instanceof File) || audioField.size === 0) {
          return ctx.body(null, 400)
        }
        let rawCtx: unknown
        try {
          rawCtx = JSON.parse(ctxField)
        } catch {
          return ctx.body(null, 400)
        }
        const parsedCtx = UiContextSchema.safeParse(rawCtx)
        if (!parsedCtx.success) return ctx.body(null, 400)
        uiContext = parsedCtx.data

        const mime = (audioField.type || 'audio/wav').split(';')[0].trim().toLowerCase()
        if (!mime.startsWith('audio/')) return ctx.body(null, 400)
        const bytes = new Uint8Array(await audioField.arrayBuffer())
        utterance = (await transcribe(bytes, mime, uiContext.language)).trim()
      } catch {
        return ctx.body(null, 503)
      } finally {
        transcribing--
      }
    } else {
      return ctx.body(null, 415)
    }

    const signal = ctx.get('commandSignal')
    if (signal.aborted) return ctx.body(null, 409)
    try {
      const resolution = await controller.handleCommand({
        staffId,
        sessionHash: ctx.get('sessionHash'),
        ownerId: ctx.get('ownerId'),
        sessionActive: ctx.get('sessionActive'),
        utterance,
        uiContext,
        signal,
      })
      return ctx.json(resolution)
    } catch {
      return ctx.body(null, signal.aborted ? 409 : 502)
    }
  })

  sub.post('/confirm', async (ctx) => {
    const staffId = ctx.get('staffId')
    const sessionHash = ctx.get('sessionHash')
    const budget = deps.rateLimiter.take('staff-nav-confirm:' + staffId, 5)
    if (!budget.ok) {
      if (budget.retryAfterSeconds) ctx.header('Retry-After', String(budget.retryAfterSeconds))
      return ctx.body(null, 429)
    }
    const parsed = ConfirmSchema.safeParse(await readJsonBody(ctx))
    if (!parsed.success) return ctx.body(null, 400)

    let secondFactorThrottled = false
    let secondFactorRetryAfter: number | undefined
    const passcode = parsed.data.secondFactorPasscode
    const verify = options.verifySecondFactor

    const result = await controller.confirmPending({
      staffId,
      sessionHash,
      ownerId: ctx.get('ownerId'),
      sessionActive: ctx.get('sessionActive'),
      pendingActionId: parsed.data.pendingActionId,
      decision: parsed.data.decision,
      verifySecondFactor:
        passcode !== undefined && verify
          ? () => {
              const throttle = checkSecondFactorThrottle(staffId)
              if (!throttle.ok) {
                secondFactorThrottled = true
                secondFactorRetryAfter = throttle.retryAfterSeconds
                return { ok: false, throttled: true }
              }
              const valid = verify(passcode)
              if (!valid) {
                recordSecondFactorFailure(staffId)
                return { ok: false }
              }
              return { ok: true }
            }
          : undefined,
    })

    if (secondFactorThrottled) {
      if (secondFactorRetryAfter) ctx.header('Retry-After', String(secondFactorRetryAfter))
      return ctx.body(null, 429)
    }

    if (!result.ok) {
      const status =
        result.reason === 'forbidden' ? 403
          : result.reason === 'not_found' ? 404
            : result.reason === 'second_factor_required' || result.reason === 'invalid_passcode' ? 422
              : 409
      return ctx.json(result, status)
    }
    return ctx.json(result)
  })

  sub.onError((error, ctx) => {
    deps.logger.warn('staff_nav.request_failed', { error: error.name })
    return ctx.body(null, 502)
  })

  sub.post('/brief-speech', async (ctx) => {
    const staffId = ctx.get('staffId')
    if (!speechConfig) return ctx.body(null, 503)
    const budget = deps.rateLimiter.take('staff-nav-tts:' + staffId)
    if (!budget.ok) {
      if (budget.retryAfterSeconds) ctx.header('Retry-After', String(budget.retryAfterSeconds))
      return ctx.body(null, 429)
    }
    const parsed = BriefSpeechSchema.safeParse(await readJsonBody(ctx))
    if (!parsed.success) return ctx.body(null, 400)

    const redact = createInboxRedactor(deps.engine.world(), redactor, undefined, { directory: deps.directory })
    const scrubbed = redact(parsed.data.text)
    const safeForSpeech = containsSensitivePlaceholder(scrubbed)
      ? redact(
          parsed.data.language.toLowerCase().startsWith('de')
            ? 'Diese Zusammenfassung enthält geschützte Angaben. Bitte direkt im Posteingang prüfen.'
            : 'This briefing contains protected details. Please review it directly in the inbox.',
        )
      : scrubbed

    try {
      const audio = await streamGradiumReply(
        speechConfig,
        { logger: deps.logger, fetch: options.fetch },
        {
          text: safeForSpeech,
          language: parsed.data.language,
          format: parsed.data.format,
          signal: ctx.req.raw.signal,
        },
      )
      ctx.header('Content-Type', parsed.data.format === 'wav' ? 'audio/wav' : 'audio/ogg; codecs=opus')
      ctx.header('Accept-Ranges', 'none')
      return ctx.body(audio)
    } catch {
      return ctx.body(null, 502)
    }
  })

  app.route('/api/staff/voice-nav', sub)
  return app
}
