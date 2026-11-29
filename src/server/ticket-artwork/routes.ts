import { createHash, createHmac } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Hono, type Context } from 'hono'
import { getCookie } from 'hono/cookie'
import type { HttpApp, HttpDeps, RateLimiter, Redactor, ReservationId, TicketId } from '@core/contracts'
import { DESK_PLAYBOOK } from '@core/ticket-desk'
import { isActiveTicket } from '@core/visibility/shared'
import { questionCard, ticketRow } from '@core/visibility/staff-rows'
import { createRateLimiter, createUploadValidator } from '@server/security'
import { PrivateSqliteDatabase } from '@shared/private-sqlite-file'
import { isTicketArtworkMotif, ticketActionMotif, ticketArtworkCategory } from '@shared/ticket-artwork'
import { redactOutside } from '../engine/io/redact'
import { own, STAFF_COOKIE, staffGrant, viewDeps } from '../http/guards'
import { fail, rateLimited } from '../http/respond'
import { ids, parseId } from '../http/schemas'
import type { AppEnv } from '../http/types'
import { addressRules, nameRules, secretRules } from '../security/dictionary'
import { applyRules, LOG_RULES, matchForm } from '../security/patterns'
import { secretValuesForRedaction } from '../security/secrets'
import { artworkCacheNamespace, ArtworkProviderError, createArtworkProvider, MAX_TICKET_ARTWORK_IMAGE_BYTES, type ArtworkProvider } from './provider'
import { artworkDescription, hasVisualSubject, visualTerms, type ArtworkBrief } from './subjects'

export const TICKET_ARTWORK_PATH = '/api/staff/ticket-artwork'
const CARD_PATH = `${TICKET_ARTWORK_PATH}/:ticketId`
const CURRENT_VERSION = /^[a-f0-9]{64}$/
const MAX_REDACTION_STAYS = 16
const CACHE_ENTRIES = 48
const COOLDOWN_SECONDS = 30
const MAX_COOLDOWN_SECONDS = 120
const PROVIDER_COOLDOWN_SECONDS = 300
const MAX_INPUT_CHARS = 1_000
const realTime = { now: () => new Date() }

type Artwork = Awaited<ReturnType<ArtworkProvider>>
type ImageArtwork = Extract<Artwork, { kind: 'image' }>
const imageMimes = new Set<string>(['image/png', 'image/jpeg', 'image/webp'])
const imageValidator = createUploadValidator({ maxUploadBytes: MAX_TICKET_ARTWORK_IMAGE_BYTES })

function validArtwork(value: Artwork): boolean {
  if (value.kind === 'motif') return isTicketArtworkMotif(value.motif)
  if (value.kind !== 'image' || !imageMimes.has(value.mime)) return false
  const validation = imageValidator.validate({ kind: 'photo', bytes: value.bytes, declaredMime: value.mime })
  return validation.ok && validation.mime === value.mime
}

// Decisions and images use the same bounded cache. The insert and eviction commit together so a reader
// never sees a partially stored result. The database holds generated output and hashes of safe descriptions.
function openArtworkCache(path: string | undefined, maxEntries: number) {
  const db = path === undefined ? new DatabaseSync(':memory:') : new PrivateSqliteDatabase(path, { timeout: 25 })
  db.exec(`
    PRAGMA auto_vacuum = FULL;
    CREATE TABLE IF NOT EXISTS artwork (
      position INTEGER PRIMARY KEY,
      digest TEXT NOT NULL UNIQUE,
      motif TEXT,
      mime TEXT,
      bytes BLOB
    ) STRICT;
  `)
  const select = db.prepare(`SELECT motif, mime, bytes FROM artwork WHERE digest = ?
    AND ((motif IS NOT NULL AND bytes IS NULL) OR (motif IS NULL AND length(bytes) BETWEEN 1 AND ?))`)
  const findRaster = db.prepare('SELECT 1 FROM artwork WHERE bytes IS NOT NULL LIMIT 1')
  const insert = db.prepare('INSERT OR REPLACE INTO artwork (digest, motif, mime, bytes) VALUES (?, ?, ?, ?)')
  const prune = db.prepare('DELETE FROM artwork WHERE position IN (SELECT position FROM artwork ORDER BY position DESC LIMIT -1 OFFSET ?)')
  return {
    hasRaster: () => findRaster.get() !== undefined,
    close: () => db.close(),
    get(digest: string): Artwork | undefined {
      const row = select.get(digest, MAX_TICKET_ARTWORK_IMAGE_BYTES)
      if (isTicketArtworkMotif(row?.motif)) return { kind: 'motif', motif: row.motif }
      if (typeof row?.mime !== 'string' || !(row.bytes instanceof Uint8Array)) return
      const image = { kind: 'image', mime: row.mime as ImageArtwork['mime'], bytes: row.bytes } as const
      if (validArtwork(image)) return image
    },
    put(digest: string, art: Artwork): void {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (art.kind === 'motif') insert.run(digest, art.motif, null, null)
        else insert.run(digest, null, art.mime, art.bytes)
        prune.run(maxEntries)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}

const LINKS = /(?:https?:\/\/|www\.)[^\s<>]+|\b(?:[\p{L}\p{N}-]+\.)+(?:com|de|at|net|org|io)\b[^\s<>]*/giu
const CREDENTIAL_CLAUSE = /(?<![\p{L}\p{N}])(?:password|passcode|passwort|pin|(?:door|entry|access|building|lockbox|backup)\s*code|(?:tür|zugangs|haustür|tresor)\s*code|(?:wlan|wi-?fi)[-\s]*(?:key|schlüssel)|api[-\s]*key|secret|geheimcode|token|iban)(?![\p{L}\p{N}])[^\r\n;,!?|]*/giu
const NUMBER_OR_ID = /[\p{L}\p{N}_-]*\p{N}[\p{L}\p{N}_-]*/gu
const CURRENCY = /(?:[€$£]|\b(?:eur(?:os?)?|usd|gbp|chf)\b)/giu

/** A null result means an active card has no subject available for illustration after redaction. */
function cardContext(deps: HttpDeps, redactor: Redactor, ticketId: TicketId, cacheNamespace: string) {
  const world = deps.engine.world()
  const ticket = own(world.tickets, ticketId)
  if (!ticket || !isActiveTicket(ticket)) return
  const row = ticketRow(world, ticket, viewDeps(deps))
  const question = own(world.questions, row.nextQuestionId)
  const decision = question && questionCard(world, question, deps.directory, deps.clock.now().getTime())
  const cases = [...new Set([...ticket.caseIds, ...(question?.caseIds ?? [])])].flatMap(id => {
    const linked = own(world.cases, id)
    return linked ? [linked] : []
  })
  const directory = deps.directory
  const building = directory.getBuilding(ticket.scope.buildingId)
  const units = ticket.scope.level === 'building' ? directory.listUnitsInBuilding(ticket.scope.buildingId) : [directory.getUnit(ticket.scope.unitId)]
  const scopedUnits = [...new Set([...units.map(unit => unit?.id), ...cases.map(linked => linked.unitId)])]
    .flatMap(id => id ? [directory.getUnit(id)] : [])
    .filter(unit => unit !== undefined)
  const stays = new Set<ReservationId>(cases.map(linked => linked.reservationId))
  if (ticket.scope.level === 'reservation') stays.add(ticket.scope.reservationId)
  if (ticket.scope.level !== 'reservation') {
    for (const unit of scopedUnits) {
      for (const stay of directory.listReservationsForUnit(unit.id)) {
        stays.add(stay.id)
        if (stays.size > MAX_REDACTION_STAYS) break
      }
      if (stays.size > MAX_REDACTION_STAYS) break
    }
  }

  // A building may include locks or routers on units with no case or reservation.
  const secrets = deps.secrets
  const scopedSecretRules = secrets && stays.size <= MAX_REDACTION_STAYS
    ? secretRules(scopedUnits.flatMap(unit => secretValuesForRedaction(secrets, {
      unitId: unit.id, deviceIds: directory.listLockDevices(unit.id).map(device => device.id),
      buildingUnitIds: directory.listUnitsInBuilding(unit.buildingId).map(member => member.id), sharedNames: ['building_code'],
    }) ?? []))
    : []
  const scopedRules = [
    ...[...new Set([building, ...scopedUnits.map(unit => directory.getBuilding(unit.buildingId))])]
      .flatMap(site => [...addressRules(site?.address), ...nameRules([site?.name, site?.propertyName, site?.address.city], '[LOCATION]')]),
    ...nameRules(scopedUnits.flatMap(unit => [unit.label, unit.listing?.name]), '[LOCATION]'),
    ...nameRules([
      ...cases.flatMap(linked => linked.guestId ? [directory.getGuest(linked.guestId)?.displayName] : []),
      ...deps.staff.map(member => member.name),
      ...directory.listContractors().map(contractor => contractor.name),
      ...directory.listParties().map(party => party.name),
      ...(decision?.contactCall?.contacts.map(contact => contact.name) ?? []),
    ], '[PERSON]'),
  ]
  function safe(text: string | undefined, maxLength: number): string | undefined {
    if (!text || text.length > MAX_INPUT_CHARS || stays.size > MAX_REDACTION_STAYS) return
    // Redact the full field before truncation so a name, phone number or credential cannot be cut in half.
    const cleared = applyRules(matchForm(text), scopedSecretRules).normalize('NFC')
    const redacted = redactOutside(cleared, { directory, redactor }, [...stays])
    const cleaned = applyRules(matchForm(redacted), [...scopedRules, ...LOG_RULES]).normalize('NFC')
      .replace(LINKS, ' ').replace(/\[[A-Z_]+\]/g, ' ').replace(CREDENTIAL_CLAUSE, ' ')
      .replace(NUMBER_OR_ID, ' ').replace(CURRENCY, ' ').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()
    const short = Array.from(cleaned).slice(0, maxLength).join('').trim()
    return /\p{L}/u.test(short) ? short : undefined
  }

  // Manual desk instructions are staff-written. Imported ticket briefs can include guest narration and
  // diagnostics, so the card title and active instruction carry the subject for those tickets.
  const work = ticket.derivedFrom.playbookId === DESK_PLAYBOOK && ticket.derivedFrom.workRuleId === ticket.id
    ? ticket.brief.problem[0] : undefined
  const contactCall = decision?.contactCall?.kind
  const instruction = contactCall ?? decision?.text ?? row.nextStep.replace(/ \(window passed, no report yet\)$/, '')
  const title = safe(ticket.title, 160)
  const category = ticketArtworkCategory(ticket.category, title ?? '')
  const subject = visualTerms(title)
  const workTerms = visualTerms(safe(work, 180))
  const action = visualTerms(safe(instruction, 180))
  if (!category && !hasVisualSubject(subject) && !hasVisualSubject(workTerms) && !(decision && hasVisualSubject(action))) return null
  const stage = ticketActionMotif(row, decision)
  const brief: ArtworkBrief = { subject, work: workTerms, action, ...(category && { category }), ...(stage && { stage }) }
  const digest = createHmac('sha256', deps.config.secrets.app)
    .update(cacheNamespace).update('\0').update(artworkDescription(brief)).digest('hex')
  const version = createHmac('sha256', deps.config.secrets.app)
    .update('ticket-artwork-card-v1\0')
    .update(JSON.stringify([
      ticket.id, ticket.scope, ticket.caseIds, ticket.title, ticket.priority, ticket.window, work, instruction,
      question?.id, question?.subject, question?.amount, digest,
    ]))
    .digest('hex')
  return { brief, digest, version }
}

interface ArtworkOptions {
  provider?: ArtworkProvider
  cachePath?: string
  maxCacheEntries?: number
  maxConcurrent?: number
  budget?: RateLimiter
  cacheNamespace?: string
}

export function createTicketArtworkRoutes(deps: HttpDeps, redactor: Redactor, options: ArtworkOptions = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>()
  const { provider } = options
  const maxEntries = options.maxCacheEntries ?? CACHE_ENTRIES
  const cacheNamespace = options.cacheNamespace ?? 'ticket-artwork-v3'
  let cache: ReturnType<typeof openArtworkCache> | undefined
  if (provider) {
    try {
      cache = openArtworkCache(options.cachePath, maxEntries)
    } catch {
      deps.logger.warn('ticket_artwork.cache_unavailable')
      cache = openArtworkCache(undefined, maxEntries)
    }
  }
  function memoryFallback() {
    deps.logger.warn('ticket_artwork.cache_unavailable')
    cache?.close()
    return cache = openArtworkCache(undefined, maxEntries)
  }
  const inFlight = new Map<string, { result: Promise<Artwork | undefined>; waiters: Set<() => boolean> }>()
  const failed = new Map<string, { until: number; delay: number }>()
  let providerUnavailableUntil = 0
  const budget = options.budget ?? createRateLimiter({ capacity: 12, refillPerSecond: 1 / 30, clock: realTime })
  const retryAfter = (digest: string) => Math.max(0, Math.ceil((Math.max(providerUnavailableUntil, failed.get(digest)?.until ?? 0) - Date.now()) / 1_000))
  function generationFailed(digest: string, error: unknown) {
    const failure = error instanceof ArtworkProviderError ? error : undefined
    if (failure?.reason === 'inactive') return
    const now = Date.now()
    if (failure?.status === 400 || failure?.status === 401 || failure?.status === 403 || failure?.status === 404 || failure?.reason === 'schema') {
      providerUnavailableUntil = now + 1_000 * PROVIDER_COOLDOWN_SECONDS
    }
    const previous = failed.get(digest)?.delay ?? 0
    const delay = Math.min(MAX_COOLDOWN_SECONDS, Math.max(COOLDOWN_SECONDS, previous * 2))
    failed.delete(digest)
    failed.set(digest, { until: now + delay * 1_000, delay })
    if (failed.size > CACHE_ENTRIES) failed.delete(failed.keys().next().value!)
    deps.logger.warn('ticket_artwork.generation_unavailable', { phase: failure?.phase, reason: failure?.reason, status: failure?.status })
  }
  const unavailable = (c: Context<AppEnv>, retrySeconds = 0) => {
    if (retrySeconds > 0) c.header('Retry-After', String(retrySeconds))
    return c.json({ kind: 'unavailable' as const })
  }

  app.use(`${TICKET_ARTWORK_PATH}/*`, async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    c.header('Cross-Origin-Resource-Policy', 'same-origin')
    c.header('X-Content-Type-Options', 'nosniff')
    return next()
  })

  app.post(CARD_PATH, async c => {
    if (c.req.header('origin') !== new URL(c.req.url).origin || c.req.header('sec-fetch-site') === 'cross-site') return fail(c, 'forbidden')
    const grant = staffGrant(c, deps, { mutating: true })
    if (!grant.ok) return grant.response
    if (!provider || !cache) return unavailable(c)
    const id = parseId(ids.ticket, c.req.param('ticketId'))
    if (!id) return fail(c, 'not_found')
    const card = cardContext(deps, redactor, id, cacheNamespace)
    if (card === undefined) return fail(c, 'not_found')
    if (card === null) return unavailable(c)

    try {
      let art: Artwork | undefined
      try {
        art = cache.get(card.digest)
      } catch {
        memoryFallback()
      }
      if (!art) {
        const staffCookie = getCookie(c, STAFF_COOKIE) ?? ''
        const sessionIsCurrent = () => {
          const session = deps.tokens.verifyStaffSession(staffCookie)
          return session?.staffId === grant.staffId && session.sessionRef === grant.sessionRef
        }
        const active = () => !c.req.raw.signal.aborted && sessionIsCurrent()
        let work = inFlight.get(card.digest)
        if (!work) {
          if (!active()) return unavailable(c)
          const cooldown = retryAfter(card.digest)
          if (cooldown > 0) return unavailable(c, cooldown)
          if (inFlight.size >= (options.maxConcurrent ?? 3)) return rateLimited(c, 3)
          const allowance = budget.take('ticket-artwork')
          if (!allowance.ok) return rateLimited(c, allowance.retryAfterSeconds)
          const waiters = new Set([active])
          const result = Promise.resolve().then(async () => {
            const result = await provider(card.brief, () => [...waiters].some(stillActive => stillActive()))
            if (!validArtwork(result)) throw Error('Invalid ticket artwork')
            try {
              cache!.put(card.digest, result)
            } catch {
              memoryFallback().put(card.digest, result)
            }
            failed.delete(card.digest)
            return result
          }).catch(error => {
            generationFailed(card.digest, error)
            return undefined
          }).finally(() => inFlight.delete(card.digest))
          work = { result, waiters }
          inFlight.set(card.digest, work)
        } else {
          work.waiters.add(active)
        }
        art = await work.result
        work.waiters.delete(active)
        if (!sessionIsCurrent()) return fail(c, 'unauthorized')
        if (cardContext(deps, redactor, id, cacheNamespace)?.version !== card.version) return unavailable(c)
        if (!art) return unavailable(c, retryAfter(card.digest))
      }
      return art.kind === 'motif' ? c.json({ kind: 'motif', motif: art.motif }) : c.json({ kind: 'image', version: card.version })
    } catch {
      deps.logger.warn('ticket_artwork.cache_unavailable')
      return unavailable(c, COOLDOWN_SECONDS)
    }
  })

  app.get(`${CARD_PATH}/image`, c => {
    const grant = staffGrant(c, deps, { mutating: false })
    if (!grant.ok) return grant.response
    const id = parseId(ids.ticket, c.req.param('ticketId'))
    const version = c.req.query('version')
    const cachedOnly = c.req.query('cached') === '1' && version === undefined
    if (!id || (!cachedOnly && (!version || !CURRENT_VERSION.test(version)))) return fail(c, 'not_found')
    // Cache-only callers already show the local pictogram. Empty representations require no lookup.
    if (!cache) return cachedOnly ? c.body(null, 204) : fail(c, 'not_found')
    try {
      if (cachedOnly && !cache.hasRaster()) return c.body(null, 204)
      const card = cardContext(deps, redactor, id, cacheNamespace)
      if (!card && cachedOnly) return c.body(null, 204)
      if (!card || (!cachedOnly && card.version !== version)) return fail(c, 'not_found')
      const art = cache.get(card.digest)
      if (art?.kind !== 'image') return cachedOnly ? c.body(null, 204) : fail(c, 'not_found')
      // The strong validator changes with the card and exact bytes, even after eviction/regeneration.
      const etag = '"' + createHash('sha256').update(card.version).update(art.bytes).digest('hex') + '"'
      c.header('Cache-Control', 'private, no-cache')
      c.header('Vary', 'Cookie')
      c.header('ETag', etag)
      const validators = c.req.header('if-none-match')?.split(',').map(tag => tag.trim().replace(/^W\//, ''))
      if (validators?.includes('*') || validators?.includes(etag)) return c.body(null, 304)
      c.header('Content-Type', art.mime)
      c.header('Content-Length', String(art.bytes.byteLength))
      c.header('Content-Security-Policy', "default-src 'none'; sandbox")
      return c.body(Uint8Array.from(art.bytes))
    } catch {
      deps.logger.warn('ticket_artwork.cache_unavailable')
      return fail(c, 'not_found')
    }
  })

  return app
}

export function ticketArtworkMount(deps: Omit<HttpDeps, 'mount'>, redactor: Redactor, persistCache: boolean): { path: string; app: HttpApp } {
  const key = process.env.GEMINI_TICKET_ARTWORK_API_KEY?.trim() || deps.config.gemini?.apiKey
  const decisionModel = deps.config.gemini?.modelDecision?.trim() || undefined
  const model = deps.config.gemini?.modelImage?.trim() || process.env.GEMINI_MODEL_IMAGE?.trim() || undefined
  const namespace = key ? artworkCacheNamespace(decisionModel, model) : undefined
  if (key && !namespace) deps.logger.warn('ticket_artwork.sheet_unavailable')
  return {
    path: TICKET_ARTWORK_PATH,
    app: createTicketArtworkRoutes(deps, redactor, key ? {
      provider: createArtworkProvider(key, decisionModel, fetch, model),
      ...(namespace && { cacheNamespace: namespace }),
      ...(persistCache && namespace && { cachePath: join(deps.config.dataDir, 'ticket-artwork.sqlite') }),
    } : {}),
  }
}
