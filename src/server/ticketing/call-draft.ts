import { Hono, type Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { z } from 'zod'
import type { CaseState, EventEnvelope, HttpApp, HttpDeps, RedactedText, Redactor, WorldState } from '@core/contracts'
import { guestRequestedCompensation } from '@core/compensation-request'
import { DESK_PRIORITIES, DESK_TEAMS, REFUND_REVIEW_TEAMS } from '@core/ticket-desk'
import { toPcm24k } from '@adapters/gradium/guest-audio'
import {
  createGeminiTicketDrafter, DRAFTED_FIELDS, DRAFT_PURPOSES, DRAFT_SCOPES,
  type TicketDraftFields, type TicketDraftInput, type TicketDraftResult, type TicketDrafter,
} from '@adapters/gemini/ticket-draft'
import { mediaType, readJson, readLimited } from '../http/body'
import { own, STAFF_COOKIE, staffGrant } from '../http/guards'
import { conflict, errorBody, fail, rateLimited, requestLanguage } from '../http/respond'
import { ids, parseId } from '../http/schemas'
import type { AppEnv } from '../http/types'
import { takeSpeechBudget } from '../voice/speech-budget'
import { configuredCallTranscriber } from '../voice-handover/audio-config'
import { caseCallFiling, latestCall } from './call-filing'
import { createRuleTicketDrafter } from './call-draft-rules'

/**
 * The ticket draft of the case page: an assistant that read the call proposes a ticket, the employee
 * edits it, tells the assistant what to change, and creates it through the ordinary desk route
 * (POST /api/staff/ticket-desk). Nothing here writes an event, and nothing of a recording is kept.
 *
 *   POST …/ticket-draft               { current?, instruction? } -> { ok, draft, heard, basis, note? }
 *   POST …/ticket-draft/speech        recorded audio             -> { ok, text }
 *   GET  …/ticket-draft/capabilities                             -> { draft, speech }
 */

export const TICKET_DRAFT_PATH = '/api/staff/cases/:caseId/ticket-draft'

export type DraftFields = TicketDraftFields
export interface HeardSentence {
  speaker: 'staff' | 'guest'
  text: string
  at: string
}
/** dueBy null: a revision removed the due time the current draft had. */
export type DraftResponse =
  | { ok: true; draft: Omit<DraftFields, 'dueBy'> & { dueBy?: string | null }; heard: HeardSentence[]; basis: 'call' | 'instruction' | 'empty'; note?: string }
  | { ok: false; reason: 'model_unavailable' }
export type SpeechResponse = { ok: true; text: string } | { ok: false; reason: 'transcription_unavailable' }
export interface DraftCapabilities {
  draft: boolean
  speech: boolean
}

export type SpeechTranscriber = (bytes: Uint8Array, mime: string, language: string) => Promise<string>

export interface TicketDraftOptions {
  /** Absent: the draft route answers 503 and the capabilities say so. */
  drafter?: TicketDrafter
  /** Absent or null: no speech-to-text on this server. It takes at most 35 s of audio per call. */
  transcribe?: SpeechTranscriber | null
  /** Recorded audio to PCM (16 bit, mono, 24 kHz). Default: ffmpeg. */
  decode?: (bytes: Uint8Array, mime: string) => Promise<Uint8Array>
}

const TITLE_MAX = 160
const BRIEF_MAX = 900
/** A dictation of 90 seconds is about 1200 characters; anything longer is cut, not refused. */
const INSTRUCTION_MAX = 1200
const HEARD_MAX = 40
const SENTENCE_MAX = 500
const LINE_MAX = 200
const SPEECH_TEXT_MAX = 2000
/** A model call costs more than an ordinary write: thirty at once, then one every two seconds. */
const DRAFT_COST = 10
/** The panel stops a recording after 90 seconds. */
const MAX_SPEECH_SECONDS = 95
const MAX_SPEECH_BYTES = 16 * 1024 * 1024
const PCM_BYTES_PER_SECOND = 24_000 * 2
const CHUNK_SECONDS = 30
const MAX_TRANSCRIPTIONS = 2

/** A form sends '' or null for a field nobody filled in; both mean "not set". */
const withoutBlanks = (value: unknown) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null && entry !== ''))
    : value

const fieldsSchema = z.strictObject({
  title: z.string().max(TITLE_MAX),
  brief: z.string().max(BRIEF_MAX),
  team: z.enum(DESK_TEAMS),
  priority: z.enum(DESK_PRIORITIES),
  scope: z.enum(DRAFT_SCOPES),
  needsAccess: z.boolean(),
  purpose: z.enum(DRAFT_PURPOSES),
  // Handed back in the one form the desk's create route accepts.
  dueBy: z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString()),
}).partial()
const bodySchema = z.preprocess(withoutBlanks, z.strictObject({
  conversation: z.strictObject({ ref: z.string().max(128).nullable() }).optional(),
  automatic: z.literal(true).optional(),
  current: z.preprocess(withoutBlanks, fieldsSchema).optional(),
  instruction: z.string().max(SPEECH_TEXT_MAX).optional(),
}))
/** What a drafter may hand back. Longer texts are clipped afterwards, not refused. */
const resultSchema = z.object({
  fields: z.object({
    title: z.string(), brief: z.string(), team: z.enum(DESK_TEAMS), priority: z.enum(DESK_PRIORITIES),
    scope: z.enum(DRAFT_SCOPES), needsAccess: z.boolean(), dueBy: z.iso.datetime({ offset: true }),
  }).partial(),
  changed: z.array(z.enum(DRAFTED_FIELDS)).optional(),
})

const MONEY = /\b(?:refund(?:s|ed|ing)?|reimburs(?:e|ed|ing|ement)s?|compensat(?:e|ed|ing|ion)|money back|cash back|price reduction|discount|voucher|(?:rück)?erstatt(?:ung|en|et)|entschädig(?:ung|en)|gutschrift|rabatt|preisnachlass|geld zurück)\b/iu
const SECRET_KEY = /code|pin|secret|password|passwort|token|key/i

const NOTES = {
  fallback: { de: 'Der Assistent war gerade nicht erreichbar. Dieser Entwurf stammt direkt aus deinen letzten Sätzen. Bitte prüf ihn.', en: 'The assistant could not be reached. This draft is taken directly from your last sentences. Please check it.' },
  noTask: { de: 'Im Gespräch wurde keine Aufgabe genannt. Sag oder schreib, was ins Ticket soll.', en: 'The call named no task. Say or write what the ticket should contain.' },
  empty: { de: 'Es gibt noch keine Sätze aus einem Gespräch. Sag oder schreib, was ins Ticket soll.', en: 'There are no call sentences yet. Say or write what the ticket should contain.' },
  unchanged: { de: 'Die Anweisung hat nichts am Entwurf geändert. Formulier sie bitte genauer.', en: 'The instruction changed nothing in the draft. Please be more specific.' },
  refund: { de: 'Erstattungen laufen als Prüfung: Team, Geltungsbereich und Zugang sind darauf eingestellt.', en: 'Refunds run as a review: team, scope and access are set for that.' },
  refundNotAsked: { de: 'Der Gast hat keine Erstattung angefragt. Ein Ticket, das eine Erstattung nennt, lässt sich so nicht anlegen.', en: 'The guest has not asked for a refund. A ticket that names a refund cannot be created like this.' },
} as const

const flat = (text: string, max: number) => text.replace(/\s+/g, ' ').trim().slice(0, max)

/** The call sentences since the last take-over, both speakers, oldest first. */
export function callSentences(ledger: EventEnvelope[], redact: (text: string) => RedactedText, room?: string): (HeardSentence & { text: RedactedText })[] {
  const prefix = room && 'call-web-' + room + '-'
  const lastInRoom = prefix ? ledger.findLastIndex(({payload}) => 'messageId' in payload && payload.messageId.startsWith(prefix)) : -1
  // A pending invitation may leave the preceding completed operator room selected. Only use that room's turns.
  if (lastInRoom >= 0) {
    const throughRoom = ledger.slice(0, lastInRoom + 1)
    if (latestCall(throughRoom).generation !== latestCall(ledger).generation) ledger = throughRoom
  }
  const start = ledger.findLastIndex((event) => event.payload.type === 'case.taken_over')
  if (start < 0) return []
  const sinceTakeover = ledger.slice(start)
  // Further handover notices while staff are speaking do not start another call.
  if (latestCall(sinceTakeover).generation !== sinceTakeover[0]!.id) return []
  const heard: (HeardSentence & { text: RedactedText })[] = []
  for (const event of ledger.slice(start + 1)) {
    const p = event.payload
    // Every call transport stores its sentences under an id that starts with "call-"; typed desk replies do not.
    if ((p.type !== 'staff.message_sent' && p.type !== 'guest.message_received') || !p.messageId.startsWith('call-')) continue
    if (prefix && !p.messageId.startsWith(prefix)) continue
    const text = redact(flat(p.text, SENTENCE_MAX))
    if (text !== '') heard.push({ speaker: p.type === 'staff.message_sent' ? 'staff' : 'guest', text, at: event.at })
  }
  return heard.slice(-HEARD_MAX)
}

function caseLines(c: CaseState, redact: (text: string) => RedactedText): RedactedText[] {
  const lines: string[] = []
  if (c.category) lines.push(`category: ${c.category}`)
  for (const line of c.guestSummary.slice(-3)) lines.push(`guest: ${line}`)
  for (const [key, fact] of Object.entries(c.facts)) {
    // The call's own bookkeeping and anything that names a code stay out of the prompt.
    if (key.startsWith('call.') || SECRET_KEY.test(key) || fact.value === null || fact.value === '') continue
    lines.push(`${key}: ${typeof fact.value === 'string' ? fact.value : JSON.stringify(fact.value)}`)
  }
  return lines.slice(0, 25).map((line) => redact(flat(line, LINE_MAX)))
}

function openTickets(world: WorldState, c: CaseState, redact: (text: string) => RedactedText): RedactedText[] {
  return c.ticketIds.flatMap((id) => {
    const ticket = own(world.tickets, id)
    return ticket && ticket.status !== 'closed' && !ticket.mergedInto
      ? [redact(flat(`${ticket.team}, ${ticket.deskPriority ?? ticket.priority}, ${ticket.status}: ${ticket.title}`, LINE_MAX))] : []
  }).slice(-10)
}

/** Texts a drafter produced: redacted once more and cut to what the desk accepts. Enums were checked by the schema. */
function clipped(fields: z.infer<typeof resultSchema>['fields'], redact: (text: string) => RedactedText): TicketDraftFields {
  const title = fields.title === undefined ? '' : redact(flat(fields.title, TITLE_MAX)).slice(0, TITLE_MAX)
  const brief = fields.brief === undefined ? '' : redact(flat(fields.brief, BRIEF_MAX)).slice(0, BRIEF_MAX)
  return {
    ...(title.length >= 3 ? { title } : {}),
    ...(brief === '' ? {} : { brief }),
    ...(fields.team === undefined ? {} : { team: fields.team }),
    ...(fields.priority === undefined ? {} : { priority: fields.priority }),
    ...(fields.scope === undefined ? {} : { scope: fields.scope }),
    ...(fields.needsAccess === undefined ? {} : { needsAccess: fields.needsAccess }),
    ...(fields.dueBy === undefined ? {} : { dueBy: new Date(fields.dueBy).toISOString() }),
  }
}

/** The current draft with exactly the changed fields replaced. A text is never cleared, a due time can be. */
function revised(current: TicketDraftFields, fields: TicketDraftFields, changed: readonly (typeof DRAFTED_FIELDS)[number][]): TicketDraftFields {
  const next: TicketDraftFields = { ...current }
  for (const key of new Set(changed)) {
    if (key === 'dueBy') {
      if (fields.dueBy === undefined) delete next.dueBy
      else next.dueBy = fields.dueBy
    } else if (fields[key] !== undefined) Object.assign(next, { [key]: fields[key] })
  }
  return next
}

const sameDraft = (a: TicketDraftFields, b: TicketDraftFields) =>
  [...DRAFTED_FIELDS, 'purpose' as const].every((key) => (key === 'dueBy' ? Date.parse(a.dueBy ?? '') || 0 : a[key]) === (key === 'dueBy' ? Date.parse(b.dueBy ?? '') || 0 : b[key]))

/**
 * The desk treats a ticket that names a refund as a refund review and creates it only for the stay, without
 * entry and with one of three teams. A first draft is shaped for that, so that one tap can create it.
 */
function alignRefund(draft: TicketDraftFields, c: CaseState): { draft: TicketDraftFields; note?: keyof typeof NOTES } {
  if (!MONEY.test(`${draft.title ?? ''} ${draft.brief ?? ''}`)) return { draft: { ...draft, purpose: 'service' } }
  const team = draft.team !== undefined && REFUND_REVIEW_TEAMS.includes(draft.team) ? draft.team : 'guest_experience'
  return {
    draft: { ...draft, purpose: 'refund_review', scope: 'reservation', needsAccess: false, team },
    note: guestRequestedCompensation(c) ? 'refund' : 'refundNotAsked',
  }
}

/** Cuts a long recording at the quietest moment before each 30 s mark, so that a word is not split. */
export function splitSpeech(pcm: Uint8Array): Uint8Array[] {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const frame = PCM_BYTES_PER_SECOND / 5
  const chunks: Uint8Array[] = []
  let start = 0
  while (pcm.byteLength - start > CHUNK_SECONDS * PCM_BYTES_PER_SECOND) {
    const to = start + CHUNK_SECONDS * PCM_BYTES_PER_SECOND
    let cut = to
    let quietest = Number.POSITIVE_INFINITY
    for (let at = start + 22 * PCM_BYTES_PER_SECOND; at + frame <= to; at += frame) {
      let energy = 0
      for (let offset = at; offset < at + frame; offset += 16) energy += Math.abs(view.getInt16(offset, true))
      if (energy < quietest) { quietest = energy; cut = at + frame / 2 }
    }
    chunks.push(pcm.subarray(start, cut))
    start = cut
  }
  // A last piece shorter than a quarter of a second holds no word.
  if (pcm.byteLength - start >= PCM_BYTES_PER_SECOND / 4 || chunks.length === 0) chunks.push(pcm.subarray(start))
  return chunks
}

/** The language the panel is shown in: what it names in content-language, otherwise what the browser prefers. */
function panelLanguage(c: Context<AppEnv>): 'de' | 'en' {
  const named = c.req.header('content-language')?.trim().toLowerCase() ?? ''
  return named.startsWith('de') ? 'de' : named.startsWith('en') ? 'en' : requestLanguage(c.req.header('accept-language'))
}

/** whisper.cpp writes tags such as [BLANK_AUDIO] or (Musik) for silence and noise. */
const spokenText = (text: string) => text.replace(/\[[^\]\n]{0,40}\]|\((?:musik|music|stille|silence|applaus|applause|lachen|laughter)[^)\n]{0,20}\)/giu, ' ').replace(/\s+/g, ' ').trim()

export function createTicketDraftRoutes(deps: HttpDeps, redactor: Redactor, options: TicketDraftOptions = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>()
  const { drafter } = options
  const transcribe = options.transcribe ?? undefined
  const decode = options.decode ?? toPcm24k
  const fallback = createRuleTicketDrafter()
  const transcribing = new Set<string>()

  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    await next()
  })

  /**
   * The back-office header, the session and the staff bucket first; only then is the case looked up among the
   * world's own entries. The header is asked for on the read as well: the panel sends it with every request.
   */
  function enter(c: Context<AppEnv>) {
    const grant = staffGrant(c, deps, { mutating: true })
    if (!grant.ok) return grant
    const world = deps.engine.world()
    const caseState = own(world.cases, parseId(ids.case, c.req.param('caseId')))
    if (caseState === undefined) return { ok: false as const, response: fail(c, 'not_found') }
    return { ok: true as const, staffId: grant.staffId, world, caseState }
  }
  const unavailable = (c: Context<AppEnv>, reason: 'model_unavailable' | 'transcription_unavailable') =>
    c.json({ ok: false, reason, ...errorBody('unavailable', requestLanguage(c.req.header('accept-language'))) }, 503)
  const spend = (c: Context<AppEnv>, key: string) => {
    const taken = deps.rateLimiter.take(key, DRAFT_COST)
    return taken.ok ? undefined : rateLimited(c, taken.retryAfterSeconds)
  }

  app.get(`${TICKET_DRAFT_PATH}/capabilities`, (c) => {
    const auth = enter(c)
    if (!auth.ok) return auth.response
    return c.json({ draft: drafter !== undefined, speech: transcribe !== undefined } satisfies DraftCapabilities)
  })

  app.post(TICKET_DRAFT_PATH, async (c) => {
    const auth = enter(c)
    if (!auth.ok) return auth.response
    const parsed = await readJson(c, bodySchema)
    if (!parsed.ok) return parsed.response
    const { caseState, world } = auth
    const ledger = deps.engine.eventsOfCase(caseState.id)
    const filing = caseCallFiling(deps, caseState.id, ledger)
    const source = parsed.data.conversation
    if (parsed.data.automatic && (!source?.ref || !filing?.draftReady || caseState.status === 'resolved')) return conflict(c)
    if ((filing && filing.status !== 'operator') || (source && source.ref !== (filing?.ref ?? null))) return conflict(c)
    if (drafter === undefined) return unavailable(c, 'model_unavailable')
    const note = (key: keyof typeof NOTES) => NOTES[key][panelLanguage(c)]
    const redact = redactor.forReservation(caseState.reservationId)
    const room = filing?.ref !== latestCall(ledger).generation ? filing?.ref : undefined
    const heard = callSentences(ledger, redact, room)
    if (parsed.data.automatic && (!heard.some(s => s.speaker === 'staff') || !heard.some(s => s.speaker === 'guest'))) return conflict(c)
    const instructionText = flat(parsed.data.instruction ?? '', INSTRUCTION_MAX)
    const instruction = instructionText === '' ? undefined : redact(instructionText)
    const current = instruction === undefined ? undefined : parsed.data.current
    const revising = current !== undefined && Object.keys(current).length > 0
    if (heard.length === 0 && instruction === undefined)
      return c.json({ ok: true, draft: {}, heard: [], basis: 'empty', note: note('empty') } satisfies DraftResponse)
    const limited = spend(c, `ticket-draft:${auth.staffId}`)
    if (limited !== undefined) return limited

    const building = deps.directory.getBuilding(caseState.buildingId)
    const input: TicketDraftInput = {
      language: building?.operatingLanguage ?? 'de',
      timezone: building?.timezone ?? deps.policyRules.backOffice.timezone,
      now: deps.clock.now(),
      sentences: heard.map(({ speaker, text }) => ({ speaker, text })),
      caseLines: caseLines(caseState, redact),
      openTickets: openTickets(world, caseState, redact),
      ...(revising ? { current: { ...current, ...(current.title === undefined ? {} : { title: redact(current.title) }), ...(current.brief === undefined ? {} : { brief: redact(current.brief) }) } } : {}),
      ...(instruction === undefined ? {} : { instruction }),
    }
    const basis = instruction === undefined ? 'call' : 'instruction'
    /** undefined: the drafter failed or answered something that is not a draft. */
    const ask = async (from: TicketDrafter): Promise<{ fields: TicketDraftFields; changed: TicketDraftResult['changed'] } | undefined> => {
      try {
        const result = resultSchema.safeParse(await from.draft(input))
        return result.success ? { fields: clipped(result.data.fields, redact), changed: result.data.changed } : undefined
      } catch (error) {
        deps.logger.warn('ticket_draft.drafter_failed', { error: error instanceof Error ? error.name : 'unknown' })
        return undefined
      }
    }

    const stillCurrent = () => {
      const currentFiling = caseCallFiling(deps, caseState.id)
      return currentFiling?.ref === filing?.ref && currentFiling?.status === filing?.status &&
        (!parsed.data.automatic || (currentFiling?.draftReady === true && deps.engine.world().cases[caseState.id]?.status !== 'resolved'))
    }
    const answer = await ask(drafter)
    if (!stillCurrent()) return conflict(c)
    if (revising) {
      // Rebuilding from the call would overwrite what the employee has edited; the form stays as it is.
      if (answer === undefined) return unavailable(c, 'model_unavailable')
      const draft = revised(current, answer.fields, answer.changed ?? [])
      const removedDue = current.dueBy !== undefined && draft.dueBy === undefined
      return c.json({ ok: true, draft: removedDue ? { ...draft, dueBy: null } : draft, heard, basis,
        ...(sameDraft(draft, current) ? { note: note('unchanged') } : {}) } satisfies DraftResponse)
    }
    const built = answer ?? (await ask(fallback))
    if (!answer && !stillCurrent()) return conflict(c)
    if (built === undefined || (answer === undefined && Object.keys(built.fields).length === 0)) return unavailable(c, 'model_unavailable')
    if (built.fields.title === undefined && built.fields.brief === undefined)
      return c.json({ ok: true, draft: {}, heard, basis, note: note('noTask') } satisfies DraftResponse)
    const aligned = alignRefund(built.fields, caseState)
    const notes = [...(answer === undefined ? [note('fallback')] : []), ...(aligned.note ? [note(aligned.note)] : [])]
    return c.json({ ok: true, draft: aligned.draft, heard, basis, ...(notes.length ? { note: notes.join(' ') } : {}) } satisfies DraftResponse)
  })

  app.post(`${TICKET_DRAFT_PATH}/speech`, async (c) => {
    const auth = enter(c)
    if (!auth.ok) return auth.response
    if (transcribe === undefined) return unavailable(c, 'transcription_unavailable')
    const mime = mediaType(c.req.header('content-type'))
    if (!mime.startsWith('audio/')) return fail(c, 'invalid_request', 415)
    if (transcribing.has(auth.staffId) || transcribing.size >= MAX_TRANSCRIPTIONS) return rateLimited(c, 1)
    const budget = takeSpeechBudget(deps.rateLimiter, 'staff', auth.staffId)
    if (!budget.ok) return rateLimited(c, budget.retryAfterSeconds)
    transcribing.add(auth.staffId)
    try {
      const body = await readLimited(c.req.raw, MAX_SPEECH_BYTES)
      if (!body.ok) return fail(c, body.reason === 'too_large' ? 'too_large' : 'invalid_request')
      if (body.bytes.byteLength === 0) return fail(c, 'invalid_request')
      let pcm: Uint8Array
      try {
        pcm = await decode(body.bytes, mime)
      } catch (error) {
        return fail(c, 'invalid_request', error instanceof Error && error.message.startsWith('Unsupported') ? 415 : 400)
      }
      if (pcm.byteLength % 2 !== 0) pcm = pcm.subarray(0, pcm.byteLength - 1)
      if (pcm.byteLength > MAX_SPEECH_SECONDS * PCM_BYTES_PER_SECOND) return fail(c, 'too_large')
      // The employee dictates in the language tickets are written in, unless the panel names another one.
      const spoken = c.req.header('content-language')?.trim().toLowerCase()
      const language = spoken !== undefined && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(spoken) ? spoken
        : deps.directory.getBuilding(auth.caseState.buildingId)?.operatingLanguage ?? 'de'
      const parts: string[] = []
      try {
        for (const chunk of splitSpeech(pcm)) parts.push(spokenText(await transcribe(chunk, 'audio/pcm', language)))
      } catch {
        deps.logger.warn('ticket_draft.transcription_failed', {})
        return unavailable(c, 'transcription_unavailable')
      }
      // The recording took a while: the answer only goes to a session that is still signed in.
      if (deps.tokens.verifyStaffSession(getCookie(c, STAFF_COOKIE) ?? '')?.staffId !== auth.staffId) return fail(c, 'unauthorized')
      const text = redactor.forReservation(auth.caseState.reservationId)(parts.filter(Boolean).join(' ')).slice(0, SPEECH_TEXT_MAX)
      return c.json({ ok: true, text } satisfies SpeechResponse)
    } finally {
      transcribing.delete(auth.staffId)
    }
  })

  return app
}

/** The mount of the composition root: Gemini for drafting, Gradium STT whenever configured (else local whisper.cpp). */
export function ticketDraftMount(deps: Omit<HttpDeps, 'mount'>, redactor: Redactor): { path: string; app: HttpApp } {
  const drafter = deps.config.gemini ? createGeminiTicketDrafter(deps.config.gemini, { logger: deps.logger, clock: deps.clock }) : undefined
  const reader = configuredCallTranscriber(deps.config, { logger: deps.logger, clock: deps.clock }, { maxAudioSeconds: MAX_SPEECH_SECONDS })
  const transcribe: SpeechTranscriber | null = reader ? async (bytes, mime, language) => {
    const result = await reader(bytes, mime, language, { role: 'staff' })
    return typeof result === 'string' ? result : result.text
  } : null
  return { path: TICKET_DRAFT_PATH, app: createTicketDraftRoutes(deps, redactor, { ...(drafter ? { drafter } : {}), transcribe }) }
}
