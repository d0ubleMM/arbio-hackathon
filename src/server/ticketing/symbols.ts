import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Hono, type Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { asId } from '@core/contracts'
import type { Directory, HttpApp, HttpDeps, RedactedText, Redactor, ReservationId, TicketState, WorldState } from '@core/contracts'
import { isGeminiError } from '@adapters/gemini/errors'
import {
  createGeminiTicketSymbolGenerator,
  detectImageMime,
  type TicketSymbolGenerator,
  type TicketSymbolImage,
  type TicketSymbolInput,
  type TicketSymbolMime,
} from '@adapters/gemini/ticket-symbol'
import { createRateLimiter } from '@server/security'
import { own, STAFF_COOKIE, staffGrant } from '../http/guards'
import { fail, rateLimited } from '../http/respond'
import { ids, parseId } from '../http/schemas'
import type { AppEnv } from '../http/types'

/**
 * Serves a compact Gemini-generated composite pictogram for each back-office ticket:
 *
 *   GET /api/staff/tickets/:ticketId/symbol
 *
 * Access is restricted to signed-in staff. Ticket text passes through every linked and scope-matching
 * reservation's redactor (plus directory people rules and generic patterns) BEFORE truncation or hashing,
 * and generated symbols are cached by content digest in memory and privately on disk so status updates and
 * repeated workspace renders stay instantaneous.
 */

export const TICKET_SYMBOL_PATH = '/api/staff/tickets/:ticketId/symbol'

export interface TicketSymbolOptions {
  /** Absent: the route responds 503 so the back office falls back to its built-in symbol. */
  generator?: TicketSymbolGenerator
  /** Private directory for content-addressed image caching. Omit to cache in memory only. */
  cacheDir?: string
  /** Maximum concurrent Gemini image generations (default 4). */
  maxConcurrent?: number
  /** Maximum waiting generation requests behind the active slots (default 32). */
  maxQueued?: number
  /** Maximum symbols kept in RAM (default 128). */
  maxMemoryEntries?: number
  /** Maximum cached files kept on disk (default 500). */
  maxDiskEntries?: number
  /** Override per-staff generation rate limit (cache misses only). */
  generationLimit?: { capacity: number; refillPerSecond: number }
  /** Negative-cache TTL in ms for persistent upstream errors (default 30_000; 0 disables). */
  failureCooldownMs?: number
}

const DEFAULT_MAX_CONCURRENT = 4
const DEFAULT_MAX_QUEUED = 32
const DEFAULT_MAX_MEMORY = 128
const DEFAULT_MAX_DISK = 500
const DEFAULT_GENERATION_LIMIT = { capacity: 30, refillPerSecond: 1 }
const DEFAULT_FAILURE_COOLDOWN_MS = 30_000
const MAX_SCOPE_RESERVATIONS = 32
const MAX_PROBLEMS = 2
const MAX_PROBLEM_CHARS = 180
const MAX_TITLE_CHARS = 140
const SLUG = /^[a-z0-9][a-z0-9_.-]{0,47}$/i
const SECRET_LINE = /(?:pin|passwort|password|passcode|secret|token|iban|t[üu]rcode|zugangscode|wlan[- ]?key)/iu
const DIGEST_FILE = /^[0-9a-f]{64}\.(?:jpg|png|webp)$/
const PEOPLE_ONLY_RESERVATION = asId<ReservationId>('__directory__')
const COOLDOWN_ERROR_KINDS = new Set(['auth', 'billing', 'forbidden', 'bad_request', 'blocked'])

const EXT_BY_MIME: Record<TicketSymbolMime, 'jpg' | 'png' | 'webp'> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
}
const CANDIDATE_EXTS = ['jpg', 'png', 'webp'] as const
const realTime = { now: (): Date => new Date() }

class SymbolBusyError extends Error {
  override readonly name = 'SymbolBusyError'
}

class SessionExpiredError extends Error {
  override readonly name = 'SessionExpiredError'
}

const normalizeWhitespace = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** Truncates at a Unicode code-point boundary and drops any trailing incomplete [PLACEHOLDER fragment. */
function truncateRedacted(text: RedactedText, maxChars: number): RedactedText {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  const cut = chars.slice(0, maxChars).join('').replace(/\s*\[[A-Z_]*$/, '').trimEnd()
  return cut as RedactedText
}

function safeSlug(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return SLUG.test(trimmed) ? trimmed : undefined
}

function relevantReservations(world: WorldState, ticket: TicketState, directory?: Directory): ReservationId[] {
  const reservations = new Set<ReservationId>()
  if (ticket.scope.level === 'reservation') reservations.add(ticket.scope.reservationId)
  for (const caseId of ticket.caseIds) {
    const reservationId = own(world.cases, caseId)?.reservationId
    if (reservationId !== undefined) reservations.add(reservationId)
  }
  if (directory !== undefined && (ticket.scope.level === 'unit' || ticket.scope.level === 'building')) {
    for (const reservation of directory.listReservations()) {
      if (reservations.size >= MAX_SCOPE_RESERVATIONS) break
      if (ticket.scope.level === 'unit') {
        if (reservation.unitId === ticket.scope.unitId) reservations.add(reservation.id)
      } else if (directory.getUnit(reservation.unitId)?.buildingId === ticket.scope.buildingId) {
        reservations.add(reservation.id)
      }
    }
  }
  return [...reservations]
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Builds a strictly redacted, situation-focused symbol input for one ticket. Redacts BEFORE truncating. */
export function buildTicketSymbolInput(
  world: WorldState,
  ticket: TicketState,
  redactor: Redactor,
  directory?: Directory,
): TicketSymbolInput {
  const reservations = relevantReservations(world, ticket, directory)
  const reservationRedactors =
    reservations.length > 0
      ? reservations.map((id) => redactor.forReservation(id))
      : [redactor.forReservation(PEOPLE_ONLY_RESERVATION)]
  const buildingAddress = directory?.getBuilding(ticket.scope.buildingId)?.address
  const addressTokens =
    reservations.length === 0 && buildingAddress
      ? [buildingAddress.street, buildingAddress.postalCode].map((v) => v.trim()).filter((v) => v.length >= 4)
      : []

  const redact = (raw: string, max: number): RedactedText => {
    let text = normalizeWhitespace(raw)
    for (const apply of reservationRedactors) text = apply(text)
    for (const token of addressTokens) {
      text = text.replace(new RegExp(escapeRegExp(token), 'giu'), '[ADDRESS]')
    }
    const sealed = redactor.generic(text)
    return truncateRedacted(sealed, max)
  }

  const problems: RedactedText[] = []
  for (const line of ticket.brief.problem) {
    if (problems.length >= MAX_PROBLEMS) break
    if (SECRET_LINE.test(line)) continue
    const cleaned = redact(line, MAX_PROBLEM_CHARS)
    if (cleaned !== '') problems.push(cleaned)
  }
  const titleSource = SECRET_LINE.test(ticket.title) ? ticket.category : ticket.title
  const skill = safeSlug(ticket.skill)
  return {
    title: redact(titleSource, MAX_TITLE_CHARS),
    category: safeSlug(ticket.category) ?? 'other',
    team: ticket.team,
    priority: ticket.priority,
    scopeLevel: ticket.scope.level,
    ...(skill === undefined ? {} : { skill }),
    needsAccess: ticket.needsAccess,
    problems,
  }
}

export function ticketSymbolDigest(generator: Pick<TicketSymbolGenerator, 'model' | 'promptVersion'>, input: TicketSymbolInput): string {
  return createHash('sha256')
    .update(JSON.stringify({ v: generator.promptVersion, model: generator.model, input }))
    .digest('hex')
}

function symbolHeaders(image: TicketSymbolImage): Record<string, string> {
  const ext = EXT_BY_MIME[image.mimeType]
  return {
    'Content-Type': image.mimeType,
    'Content-Disposition': `attachment; filename="ticket-symbol.${ext}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store',
    'Content-Length': String(image.bytes.byteLength),
  }
}

function createDiskCache(dir: string, maxEntries: number) {
  async function prune(): Promise<void> {
    try {
      const names = (await readdir(dir)).filter((name) => DIGEST_FILE.test(name))
      if (names.length <= maxEntries) return
      const entries = await Promise.all(
        names.map(async (name) => {
          const full = join(dir, name)
          try {
            return { full, mtimeMs: (await stat(full)).mtimeMs }
          } catch {
            return undefined
          }
        }),
      )
      const sorted = entries
        .filter((item): item is { full: string; mtimeMs: number } => item !== undefined)
        .sort((a, b) => a.mtimeMs - b.mtimeMs)
      const excess = sorted.length - maxEntries
      for (let i = 0; i < excess; i += 1) {
        await unlink(sorted[i]!.full).catch(() => undefined)
      }
    } catch {
      // Pruning is best-effort; cache reads still work.
    }
  }

  return {
    async read(digest: string): Promise<TicketSymbolImage | undefined> {
      for (const ext of CANDIDATE_EXTS) {
        try {
          const buf = await readFile(join(dir, `${digest}.${ext}`))
          const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
          const mimeType = detectImageMime(bytes)
          if (mimeType !== undefined) return { bytes, mimeType }
        } catch {
          // Missing or unreadable candidate: try next extension.
        }
      }
      return undefined
    },

    async write(digest: string, image: TicketSymbolImage): Promise<void> {
      const ext = EXT_BY_MIME[image.mimeType]
      const target = join(dir, `${digest}.${ext}`)
      const temp = join(dir, `.${digest}.${randomUUID()}.tmp`)
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(temp, image.bytes, { mode: 0o600 })
        await rename(temp, target)
        await prune()
      } catch {
        await unlink(temp).catch(() => undefined)
      }
    },
  }
}

function createConcurrencyPool(maxConcurrent: number, maxQueued: number) {
  let active = 0
  const queue: Array<() => void> = []

  return async function run<T>(work: () => Promise<T>): Promise<T> {
    if (active < maxConcurrent) {
      active += 1
    } else {
      if (queue.length >= maxQueued) throw new SymbolBusyError()
      await new Promise<void>((resolve) => queue.push(resolve))
    }
    try {
      return await work()
    } finally {
      const next = queue.shift()
      if (next !== undefined) next()
      else active -= 1
    }
  }
}

interface InFlightEntry {
  promise: Promise<TicketSymbolImage>
  waiters: Set<() => boolean>
}

export interface TicketSymbolMount {
  path: string
  app: HttpApp
  /** Quietly warms uncached open ticket symbols into RAM and disk in the background. */
  prewarm(world: WorldState): void
}

const MAX_PREWARM_PER_PASS = 24
const ALWAYS_ALIVE = () => true

export function createTicketSymbolService(
  deps: HttpDeps,
  redactor: Redactor,
  options: TicketSymbolOptions = {},
): { app: Hono<AppEnv>; prewarm(world: WorldState): void } {
  const app = new Hono<AppEnv>()
  const { generator } = options
  const maxMemory = Math.max(1, options.maxMemoryEntries ?? DEFAULT_MAX_MEMORY)
  const cooldownMs = Math.max(0, options.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS)
  const memory = new Map<string, TicketSymbolImage>()
  const inFlight = new Map<string, InFlightEntry>()
  const failedUntil = new Map<string, number>()
  const disk = options.cacheDir ? createDiskCache(options.cacheDir, Math.max(1, options.maxDiskEntries ?? DEFAULT_MAX_DISK)) : undefined
  const runSlot = createConcurrencyPool(
    Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT),
    Math.max(0, options.maxQueued ?? DEFAULT_MAX_QUEUED),
  )
  const generationLimiter = createRateLimiter({ ...(options.generationLimit ?? DEFAULT_GENERATION_LIMIT), clock: realTime })

  function remember(digest: string, image: TicketSymbolImage): void {
    if (memory.has(digest)) memory.delete(digest)
    memory.set(digest, image)
    failedUntil.delete(digest)
    while (memory.size > maxMemory) {
      const oldest = memory.keys().next().value
      if (oldest === undefined) break
      memory.delete(oldest)
    }
  }

  function recordCooldown(digest: string): void {
    if (cooldownMs <= 0) return
    const now = Date.now()
    failedUntil.set(digest, now + cooldownMs)
    if (failedUntil.size > maxMemory) {
      for (const [key, until] of failedUntil) {
        if (until <= now || failedUntil.size > maxMemory) failedUntil.delete(key)
      }
    }
  }

  function inCooldown(digest: string): boolean {
    const until = failedUntil.get(digest)
    if (until === undefined) return false
    if (until <= Date.now()) {
      failedUntil.delete(digest)
      return false
    }
    return true
  }

  function startGeneration(digest: string, input: TicketSymbolInput, initialWaiter: () => boolean): InFlightEntry {
    const gen = generator!
    const waiters = new Set<() => boolean>([initialWaiter])
    const work = runSlot(async () => {
      // Avoid spending Gemini quota if every waiting staff session logged out or disconnected while queued.
      if (![...waiters].some((valid) => valid())) throw new SessionExpiredError()
      const produced = await gen.generate(input)
      const mimeType = detectImageMime(produced.bytes)
      if (mimeType === undefined) throw new Error('invalid_symbol_bytes')
      const verified: TicketSymbolImage = { bytes: produced.bytes, mimeType }
      remember(digest, verified)
      if (disk !== undefined) await disk.write(digest, verified)
      return verified
    })
    work.catch(() => undefined)
    const created: InFlightEntry = {
      waiters,
      promise: work.finally(() => {
        if (inFlight.get(digest) === created) inFlight.delete(digest)
      }),
    }
    created.promise.catch(() => undefined)
    inFlight.set(digest, created)
    return created
  }

  function prewarm(world: WorldState): void {
    if (generator === undefined) return
    const openTickets = Object.values(world.tickets)
      .filter((t) => t.status !== 'closed' && t.mergedInto === undefined)
      .slice(0, MAX_PREWARM_PER_PASS)
    for (const ticket of openTickets) {
      const input = buildTicketSymbolInput(world, ticket, redactor, deps.directory)
      const digest = ticketSymbolDigest(generator, input)
      if (memory.has(digest) || inFlight.has(digest) || inCooldown(digest)) continue
      void (async () => {
        if (disk !== undefined) {
          const fromDisk = await disk.read(digest)
          if (fromDisk !== undefined) {
            remember(digest, fromDisk)
            return
          }
        }
        if (memory.has(digest) || inFlight.has(digest) || inCooldown(digest)) return
        const entry = startGeneration(digest, input, ALWAYS_ALIVE)
        try {
          await entry.promise
        } catch (error) {
          if (isGeminiError(error) && COOLDOWN_ERROR_KINDS.has(error.kind)) recordCooldown(digest)
        } finally {
          entry.waiters.delete(ALWAYS_ALIVE)
        }
      })()
    }
  }

  function sendImage(c: Context<AppEnv>, image: TicketSymbolImage): Response {
    const headers = symbolHeaders(image)
    return new Response(c.req.method === 'HEAD' ? null : image.bytes, { status: 200, headers })
  }

  function sessionStillValid(c: Context<AppEnv>, staffId: string): boolean {
    return deps.tokens.verifyStaffSession(getCookie(c, STAFF_COOKIE) ?? '')?.staffId === staffId
  }

  app.get(TICKET_SYMBOL_PATH, async (c) => {
    const auth = staffGrant(c, deps, { mutating: false })
    if (!auth.ok) return auth.response
    const ticketId = parseId(ids.ticket, c.req.param('ticketId'))
    const world = deps.engine.world()
    const ticket = ticketId === undefined ? undefined : own(world.tickets, ticketId)
    if (ticket === undefined || ticket.mergedInto !== undefined) return fail(c, 'not_found')
    if (generator === undefined) return fail(c, 'unavailable')

    const input = buildTicketSymbolInput(world, ticket, redactor, deps.directory)
    const digest = ticketSymbolDigest(generator, input)
    const isAlive = () => !c.req.raw.signal.aborted && sessionStillValid(c, auth.staffId)

    const cached = memory.get(digest)
    if (cached !== undefined) {
      remember(digest, cached)
      return sendImage(c, cached)
    }

    // Check in-flight before touching disk so concurrent waiters join immediately without disk syscalls.
    let entry = inFlight.get(digest)
    if (entry === undefined && disk !== undefined) {
      const fromDisk = await disk.read(digest)
      if (!sessionStillValid(c, auth.staffId)) return fail(c, 'unauthorized')
      if (fromDisk !== undefined) {
        remember(digest, fromDisk)
        return sendImage(c, fromDisk)
      }
      // Re-check RAM and in-flight after awaiting disk so a sibling that finished mid-read is reused.
      const populated = memory.get(digest)
      if (populated !== undefined) {
        remember(digest, populated)
        return sendImage(c, populated)
      }
      entry = inFlight.get(digest)
    }

    if (entry === undefined) {
      if (inCooldown(digest)) return fail(c, 'unavailable')
      const budget = generationLimiter.take(`ticket-symbol:${auth.staffId}`)
      if (!budget.ok) return rateLimited(c, budget.retryAfterSeconds)
      entry = startGeneration(digest, input, isAlive)
    } else {
      entry.waiters.add(isAlive)
    }

    try {
      const image = await entry.promise
      if (!sessionStillValid(c, auth.staffId)) return fail(c, 'unauthorized')
      return sendImage(c, image)
    } catch (error) {
      if (error instanceof SessionExpiredError) return fail(c, 'unauthorized')
      if (error instanceof SymbolBusyError) return rateLimited(c, 2)
      if (isGeminiError(error) && COOLDOWN_ERROR_KINDS.has(error.kind)) recordCooldown(digest)
      deps.logger.warn('ticket_symbol.failed', { error: error instanceof Error ? error.name : 'unknown' })
      return fail(c, 'unavailable')
    } finally {
      entry.waiters.delete(isAlive)
    }
  })

  return { app, prewarm }
}

export function createTicketSymbolRoutes(
  deps: HttpDeps,
  redactor: Redactor,
  options: TicketSymbolOptions = {},
): Hono<AppEnv> {
  return createTicketSymbolService(deps, redactor, options).app
}

/** The composition-root mount: uses the configured Gemini image model and a private cache inside dataDir. */
export function ticketSymbolMount(deps: Omit<HttpDeps, 'mount'>, redactor: Redactor): TicketSymbolMount {
  const generator = deps.config.gemini
    ? createGeminiTicketSymbolGenerator(deps.config.gemini, { logger: deps.logger, clock: deps.clock })
    : undefined
  const service = createTicketSymbolService(deps, redactor, {
    ...(generator === undefined ? {} : { generator }),
    cacheDir: join(deps.config.dataDir, 'ticket-symbols'),
  })
  return {
    path: TICKET_SYMBOL_PATH,
    app: service.app,
    prewarm: service.prewarm,
  }
}
