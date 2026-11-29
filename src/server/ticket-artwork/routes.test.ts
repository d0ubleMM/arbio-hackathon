import { createHash, createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { asId, type CaseId, type EventPayload, type NewEvent, type ReservationId, type TicketId } from '@core/contracts'
import { DESK_PLAYBOOK } from '@core/ticket-desk'
import { buildTinyReference, ids } from '../directory/test-support'
import { createApp } from '../http/app'
import { createHarness, json } from '../http/test-support'
import { createRedactor, createSecretResolver } from '../security'
import type { ArtworkProvider } from './provider'
import { createTicketArtworkRoutes, TICKET_ARTWORK_PATH } from './routes'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGM0SpnGwMDAxAAGAA3WATDPIOc+AAAAAElFTkSuQmCC', 'base64')
const IMAGE = { kind: 'image', mime: 'image/png', bytes: PNG } as const
const TITLE = 'Mechanical balcony awning crank is jammed'
const scope = { level: 'reservation', reservationId: asId<ReservationId>('r_now'), unitId: ids.flatA, buildingId: ids.north } as const
const temporary: string[] = []
const event = (payload: EventPayload): NewEvent => ({ actor: { kind: 'system', component: 'test' }, payload })

afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function ticket(ticketId: TicketId, caseId: CaseId, title = TITLE, work = 'Inspect the manual crank on the balcony.'): EventPayload {
  return {
    type: 'ticket.created', ticketId, caseIds: [caseId], scope, category: 'other', team: 'maintenance',
    title, guestLabel: 'A repair', priority: 'normal', needsAccess: true,
    brief: { problem: [work], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
    derivedFrom: { playbookId: DESK_PLAYBOOK, playbookVersion: 1, workRuleId: ticketId }, dedupeKey: ticketId,
  }
}

function question(ticketId: TicketId, caseId: CaseId, id: string, text: string): EventPayload {
  return {
    type: 'question.asked', questionId: asId(id), ticketId, caseIds: [caseId], kind: 'approval',
    subject: { kind: 'contractor_cost', ticketId }, team: 'local_ops', urgency: 'now', text,
    why: 'private reason', bundleKey: id, amount: { currency: 'EUR', amountMinor: 59991 },
    scopeHint: { level: 'unit', unitId: scope.unitId, buildingId: scope.buildingId },
  }
}

async function fixture(options: Parameters<typeof createTicketArtworkRoutes>[2] = {}) {
  const h = createHarness({ env: { PUBLIC_BASE_URL: 'https://desk.example' } })
  const secrets = createSecretResolver(buildTinyReference().secrets)
  const redactor = createRedactor({ directory: h.deps.directory, secrets })
  const caseId = await h.engine.openCase({ reservationId: scope.reservationId, channel: 'web' })
  const cookie = await h.staffCookie()
  const app = () => createApp({ ...h.deps, mount: [{ path: TICKET_ARTWORK_PATH, app: createTicketArtworkRoutes(h.deps, redactor, options) }] })
  return { ...h, app, caseId, cookie }
}

const url = (id: TicketId) => `${TICKET_ARTWORK_PATH}/${encodeURIComponent(id)}`
const writeHeaders = (cookie: string) => ({ cookie, origin: 'http://localhost', 'x-requested-with': 'backoffice' })
const fetchArtwork = (app: ReturnType<typeof createApp>, id: TicketId, cookie: string, headers = {}, payload?: unknown) =>
  app.fetch(json('POST', url(id), payload, { ...writeHeaders(cookie), ...headers }))
const fetchImage = (app: ReturnType<typeof createApp>, id: TicketId, cookie: string, version: string) =>
  app.fetch(json('GET', `${url(id)}/image?version=${encodeURIComponent(version)}`, undefined, { cookie }))
const fetchCachedImage = (app: ReturnType<typeof createApp>, id: TicketId, cookie: string) =>
  app.fetch(json('GET', `${url(id)}/image?cached=1`, undefined, { cookie }))

it('requires staff, a same-origin write, and a real ticket before spending on the provider', async () => {
  const provider = vi.fn<ArtworkProvider>(async () => ({ kind: 'motif', motif: 'approval' }))
  const h = await fixture({ provider })
  const app = h.app()
  const id = asId<TicketId>('ticket:one')
  await h.engine.submit([event(ticket(id, h.caseId))])

  expect((await fetchArtwork(app, id, '')).status).toBe(401)
  expect((await fetchArtwork(app, id, h.cookie, { origin: 'https://hostile.example' })).status).toBe(403)
  expect((await fetchArtwork(app, id, h.cookie, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
  expect((await fetchArtwork(app, id, h.cookie, { 'x-requested-with': '' })).status).toBe(403)
  expect((await app.fetch(json('POST', url(id), undefined, { cookie: h.cookie, 'x-requested-with': 'backoffice' }))).status).toBe(403)
  expect((await fetchArtwork(app, asId('constructor'), h.cookie)).status).toBe(404)
  expect((await fetchArtwork(app, asId('absent'), h.cookie)).status).toBe(404)
  expect((await fetchImage(app, id, h.cookie, 'a'.repeat(64))).status).toBe(404)
  expect((await fetchCachedImage(app, id, h.cookie)).status).toBe(404)
  expect(provider).not.toHaveBeenCalled()

  const throughTunnel = await fetchArtwork(app, id, h.cookie, { origin: 'https://desk.example' })
  expect(await throughTunnel.json()).toEqual({ kind: 'motif', motif: 'approval' })
  expect(throughTunnel.headers.get('cache-control')).toBe('private, no-store')
  expect(provider).toHaveBeenCalledTimes(1)
})

it('preserves a novel visual subject and the exact active instruction after redaction', async () => {
  const provider = vi.fn<ArtworkProvider>(async () => IMAGE)
  const h = await fixture({ provider })
  const app = h.app()
  const id = asId<TicketId>('ticket-private-id')
  await h.engine.submit([
    event(ticket(id, h.caseId, `${TITLE} for Guest One at Flat A, North House, Nordweg 1, Berlin`, 'Inspect the awning fold-out arm. Door code FIXTURE-DOOR-A.')),
    event(question(id, h.caseId, 'q-active', 'Request a specialist quote for the awning. Fee €599.91; +491555550101; guest@example.com.')),
    event(question(id, h.caseId, 'q-other', 'Replace the refrigerator.')),
  ])

  const response = await fetchArtwork(app, id, h.cookie, {}, { text: 'Browser-supplied instruction' })
  expect(response.status).toBe(200)
  const result = await response.json() as { kind: string; version: string }
  expect(result).toEqual({ kind: 'image', version: expect.stringMatching(/^[0-9a-f]{64}$/) })
  const [description] = provider.mock.calls[0]!
  expect(description).toContain(TITLE)
  expect(description).toContain('Inspect the awning fold-out arm')
  expect(description).toContain('Request a specialist quote for the awning')
  for (const privateText of ['Guest One', 'Flat A', 'North House', 'Nordweg', 'Berlin', 'FIXTURE-DOOR-A', '599', '491555550101', 'guest@example.com', h.caseId, id, 'private reason', 'refrigerator', 'Browser-supplied']) {
    expect(description).not.toContain(privateText)
  }

  expect((await fetchImage(app, id, '', result.version)).status).toBe(401)
  const image = await fetchImage(app, id, h.cookie, result.version)
  expect(image.status).toBe(200)
  expect(image.headers.get('content-type')).toBe('image/png')
  expect(image.headers.get('cross-origin-resource-policy')).toBe('same-origin')
  expect(image.headers.get('cache-control')).toBe('private, no-store')
  expect(Buffer.from(await image.arrayBuffer())).toEqual(PNG)

  await h.engine.submit([event({ type: 'question.withdrawn', questionId: asId('q-active'), reason: 'no_longer_needed' })])
  expect((await fetchImage(app, id, h.cookie, result.version)).status).toBe(404)
  expect(provider).toHaveBeenCalledTimes(1)
  const changed = await (await fetchArtwork(app, id, h.cookie)).json() as typeof result
  expect(changed.version).not.toBe(result.version)
  expect(provider.mock.calls[1]?.[0]).toContain('Replace the refrigerator')
})

it('skips generation when redaction leaves an unclassified card only its canned next step', async () => {
  const provider = vi.fn<ArtworkProvider>(async () => IMAGE)
  const take = vi.fn().mockReturnValue({ ok: true })
  const h = await fixture({ provider, budget: { take } })
  const app = h.app()
  const id = asId<TicketId>('redacted-card')
  await h.engine.submit([event(ticket(id, h.caseId, 'Guest One', 'FIXTURE-DOOR-A'))])

  const response = await fetchArtwork(app, id, h.cookie)
  expect(await response.json()).toEqual({ kind: 'unavailable' })
  expect(response.headers.get('retry-after')).toBeNull()
  expect(take).not.toHaveBeenCalled()
  expect(provider).not.toHaveBeenCalled()

  await h.engine.submit([event(question(id, h.caseId, 'q-object', 'Can a specialist inspect the motorized skylight?'))])
  expect((await fetchArtwork(app, id, h.cookie)).status).toBe(200)
  expect(provider.mock.calls[0]?.[0]).toContain('motorized skylight')
})

it('coalesces identical misses, caps concurrent work, and rechecks the card and session after generation', async () => {
  let resolve!: (image: typeof IMAGE) => void
  const promise = new Promise<typeof IMAGE>(done => { resolve = done })
  const provider = vi.fn<ArtworkProvider>(async () => promise)
  const h = await fixture({ provider, maxConcurrent: 1 })
  const app = h.app()
  const original = asId<TicketId>('awning')
  const other = asId<TicketId>('microwave')
  await h.engine.submit([event(ticket(original, h.caseId)), event(ticket(other, h.caseId, 'Microwave fuse failed'))])

  const secondCookie = await h.staffCookie()
  const one = fetchArtwork(app, original, h.cookie)
  const two = fetchArtwork(app, original, secondCookie)
  await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1))
  expect((await fetchArtwork(app, other, h.cookie)).status).toBe(429)

  await h.engine.submit([event({ type: 'ticket.updated', ticketId: original, changes: { title: 'Replace the torn canopy' }, reason: 'Changed' })])
  h.deps.tokens.revokeStaffSession(secondCookie.split('=')[1]!)
  resolve(IMAGE)
  expect(await (await one).json()).toEqual({ kind: 'unavailable' })
  expect((await two).status).toBe(401)
  expect(provider).toHaveBeenCalledTimes(1)
})

it('reuses private persisted cache entries and atomically evicts past its bound', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ticket-artwork-test-'))
  temporary.push(dir)
  const cachePath = join(dir, 'artwork.sqlite')
  const provider = vi.fn<ArtworkProvider>(async () => IMAGE)
  const h = await fixture({ provider, cachePath, maxCacheEntries: 1 })
  const original = asId<TicketId>('awning')
  const sameSubject = asId<TicketId>('another-awning')
  const other = asId<TicketId>('microwave')
  await h.engine.submit([event(ticket(original, h.caseId)), event(ticket(sameSubject, h.caseId)), event(ticket(other, h.caseId, 'Microwave fuse failed'))])

  const result = await (await fetchArtwork(h.app(), original, h.cookie)).json() as { version: string }
  expect(statSync(cachePath).mode & 0o777).toBe(0o600)
  const saved = readFileSync(cachePath)
  const digestInput = `ticket-artwork-v1\0${provider.mock.calls[0]![0]}`
  const keyedDigest = createHmac('sha256', h.deps.config.secrets.app).update(digestInput).digest('hex')
  expect(saved.includes(TITLE)).toBe(false)
  expect(saved.includes(createHash('sha256').update(digestInput).digest('hex'))).toBe(false)
  expect(saved.includes(keyedDigest)).toBe(true)
  const reopened = h.app()
  expect((await fetchImage(reopened, original, h.cookie, result.version)).status).toBe(200)
  expect((await fetchCachedImage(reopened, original, '')).status).toBe(401)
  const cachedImage = await fetchCachedImage(reopened, sameSubject, h.cookie)
  expect(cachedImage.headers.get('cache-control')).toBe('private, no-store')
  expect(Buffer.from(await cachedImage.arrayBuffer())).toEqual(PNG)
  expect((await fetchImage(reopened, sameSubject, h.cookie, result.version)).status).toBe(404)
  const reused = await (await fetchArtwork(reopened, sameSubject, h.cookie)).json() as typeof result
  expect(reused.version).not.toBe(result.version)
  expect(provider).toHaveBeenCalledTimes(1)

  expect((await fetchArtwork(reopened, other, h.cookie)).status).toBe(200)
  expect((await fetchImage(reopened, original, h.cookie, result.version)).status).toBe(404)
  expect((await fetchCachedImage(reopened, original, h.cookie)).status).toBe(404)
  expect(provider).toHaveBeenCalledTimes(2)
})

it('cools down failed generations, respects the generation budget, and returns a cheap disabled response', async () => {
  const provider = vi.fn<ArtworkProvider>(async () => IMAGE).mockResolvedValueOnce({ kind: 'motif', motif: 'unknown' })
  const take = vi.fn().mockReturnValueOnce({ ok: true }).mockReturnValueOnce({ ok: false, retryAfterSeconds: 12 }).mockReturnValue({ ok: true })
  const h = await fixture({ provider, budget: { take } })
  const app = h.app()
  const one = asId<TicketId>('awning')
  const two = asId<TicketId>('microwave')
  await h.engine.submit([event(ticket(one, h.caseId)), event(ticket(two, h.caseId, 'Microwave fuse failed'))])

  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const failed = await fetchArtwork(app, one, h.cookie)
  expect(await failed.json()).toEqual({ kind: 'unavailable' })
  expect(failed.headers.get('retry-after')).toBe('30')
  now += 5_000
  const cooling = await fetchArtwork(app, one, h.cookie)
  expect(await cooling.json()).toEqual({ kind: 'unavailable' })
  expect(cooling.headers.get('retry-after')).toBe('25')
  const exhausted = await fetchArtwork(app, two, h.cookie)
  expect(exhausted.status).toBe(429)
  expect(exhausted.headers.get('retry-after')).toBe('12')
  expect(provider).toHaveBeenCalledTimes(1)
  now += 25_000
  const recovered = await fetchArtwork(app, one, h.cookie)
  expect(await recovered.json()).toEqual({ kind: 'image', version: expect.any(String) })
  expect(recovered.headers.get('retry-after')).toBeNull()
  expect(provider).toHaveBeenCalledTimes(2)

  vi.spyOn(h.deps.engine, 'world').mockImplementation(() => { throw Error('disabled route consulted the engine') })
  const disabled = createTicketArtworkRoutes(h.deps, createRedactor({ directory: h.deps.directory, secrets: createSecretResolver([]) }))
  const offline = await fetchArtwork(disabled, one, h.cookie)
  expect(await offline.json()).toEqual({ kind: 'unavailable' })
  expect(offline.headers.get('retry-after')).toBeNull()
})
