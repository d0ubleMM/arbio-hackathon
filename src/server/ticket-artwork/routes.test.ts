import { createHash, createHmac } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { asId, type CaseId, type EventPayload, type NewEvent, type ReservationId, type TicketId } from '@core/contracts'
import { bundleKey } from '@core/knowledge/bundle'
import { bundle } from '@core/reconciler/questions'
import { DESK_PLAYBOOK } from '@core/ticket-desk'
import { buildTinyReference, ids } from '../directory/test-support'
import { createApp } from '../http/app'
import { createHarness, json } from '../http/test-support'
import { createRedactor, createSecretResolver } from '../security'
import { ArtworkProviderError, type ArtworkProvider } from './provider'
import { artworkDescription } from './subjects'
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

function ticket(ticketId: TicketId, caseId: CaseId, title = TITLE, work = 'Inspect the manual crank on the balcony.'): Extract<EventPayload, { type: 'ticket.created' }> {
  return {
    type: 'ticket.created', ticketId, caseIds: [caseId], scope, category: 'other', team: 'maintenance',
    title, guestLabel: 'A repair', priority: 'normal', needsAccess: true,
    brief: { problem: [work], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
    derivedFrom: { playbookId: DESK_PLAYBOOK, playbookVersion: 1, workRuleId: ticketId }, dedupeKey: ticketId,
  }
}

function question(ticketId: TicketId, caseId: CaseId, id: string, text: string): Extract<EventPayload, { type: 'question.asked' }> {
  return {
    type: 'question.asked', questionId: asId(id), ticketId, caseIds: [caseId], kind: 'approval',
    subject: { kind: 'contractor_cost', ticketId }, team: 'local_ops', urgency: 'now', text,
    why: 'private reason', bundleKey: id, amount: { currency: 'EUR', amountMinor: 59991 },
    scopeHint: { level: 'unit', unitId: scope.unitId, buildingId: scope.buildingId },
  }
}

async function fixture(options: Parameters<typeof createTicketArtworkRoutes>[2] = {}) {
  const h = createHarness({ env: { PUBLIC_BASE_URL: 'https://desk.example' } })
  const secrets = createSecretResolver([
    ...buildTinyReference().secrets,
    { unitId: ids.flatB, name: 'door_code', value: 'VACANT-SAGE-CODE' },
  ])
  const redactor = createRedactor({ directory: h.deps.directory, secrets })
  const caseId = await h.engine.openCase({ reservationId: scope.reservationId, channel: 'web' })
  const cookie = await h.staffCookie()
  const app = () => createApp({ ...h.deps, mount: [{ path: TICKET_ARTWORK_PATH, app: createTicketArtworkRoutes({ ...h.deps, secrets }, redactor, options) }] })
  return { ...h, app, caseId, cookie }
}

const url = (id: TicketId) => `${TICKET_ARTWORK_PATH}/${encodeURIComponent(id)}`
const writeHeaders = (cookie: string) => ({ cookie, origin: 'http://localhost', 'x-requested-with': 'backoffice' })
const fetchArtwork = (app: ReturnType<typeof createApp>, id: TicketId, cookie: string, headers = {}, payload?: unknown) =>
  app.fetch(json('POST', url(id), payload, { ...writeHeaders(cookie), ...headers }))
const fetchImage = (app: ReturnType<typeof createApp>, id: TicketId, cookie: string, version: string, headers = {}) =>
  app.fetch(json('GET', `${url(id)}/image?version=${encodeURIComponent(version)}`, undefined, { cookie, ...headers }))
const fetchCachedImage = (app: ReturnType<typeof createApp>, id: TicketId, cookie: string) =>
  app.fetch(json('GET', `${url(id)}/image?cached=1`, undefined, { cookie }))

it('requires staff and a same-origin write through the mounted app with local and TLS tunnel origins', async () => {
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
  expect((await fetchCachedImage(app, id, h.cookie)).status).toBe(204)
  expect(provider).not.toHaveBeenCalled()

  const throughTunnel = await fetchArtwork(app, id, h.cookie, { origin: 'https://desk.example' })
  expect(await throughTunnel.json()).toEqual({ kind: 'motif', motif: 'approval' })
  expect(throughTunnel.headers.get('cache-control')).toBe('private, no-store')
  const behindVite = new Request(`http://localhost:5173${url(id)}`, {
    method: 'POST', headers: { ...writeHeaders(h.cookie), origin: 'http://localhost:5173', 'sec-fetch-site': 'same-origin' },
  })
  expect(await (await app.fetch(behindVite)).json()).toEqual({ kind: 'motif', motif: 'approval' })
  const world = vi.spyOn(h.deps.engine, 'world')
  expect((await fetchCachedImage(app, id, h.cookie)).status).toBe(204)
  expect(world).not.toHaveBeenCalled()
  expect(provider).toHaveBeenCalledTimes(1)
})

it('illustrates the novel object and active decision using only drawing terms', async () => {
  const provider = vi.fn<ArtworkProvider>(async () => IMAGE)
  const h = await fixture({ provider })
  const app = h.app()
  const id = asId<TicketId>('ticket-private-id')
  await h.engine.submit([
    event(ticket(id, h.caseId, `${TITLE} for Zora Nebelstein and Guest One at Flat A, North House, Nordweg 1, Berlin`, 'Inspect the awning fold-out arm. Door code FIXTURE-DOOR-A.')),
    event(question(id, h.caseId, 'q-active', 'Request a specialist quote for the awning from Mira Rosenquarz. Fee €599.91; +491555550101; guest@example.com.')),
    event(question(id, h.caseId, 'q-other', 'Replace the refrigerator.')),
  ])

  const response = await fetchArtwork(app, id, h.cookie, {}, { text: 'Browser-supplied instruction' })
  expect(response.status).toBe(200)
  const result = await response.json() as { kind: string; version: string }
  expect(result).toEqual({ kind: 'image', version: expect.stringMatching(/^[0-9a-f]{64}$/) })
  const [brief] = provider.mock.calls[0]!
  expect(brief).toEqual({
    subject: ['balcony awning', 'crank', 'jammed'], work: ['balcony awning', 'folding arm', 'inspection'],
    action: ['balcony awning', 'repair quote'], stage: 'approval',
  })
  const description = artworkDescription(brief)
  for (const privateText of ['Nebelstein', 'Rosenquarz', 'Guest One', 'Flat A', 'North House', 'Nordweg', 'Berlin', 'FIXTURE-DOOR-A', '599', '491555550101', 'guest@example.com', h.caseId, id, 'private reason', 'refrigerator', 'Browser-supplied']) {
    expect(description).not.toContain(privateText)
  }

  expect((await fetchImage(app, id, '', result.version)).status).toBe(401)
  const image = await fetchImage(app, id, h.cookie, result.version)
  expect(image.status).toBe(200)
  expect(image.headers.get('content-type')).toBe('image/png')
  expect(image.headers.get('cross-origin-resource-policy')).toBe('same-origin')
  expect(image.headers.get('cache-control')).toBe('private, no-cache')
  expect(image.headers.get('vary')).toContain('Cookie')
  const etag = image.headers.get('etag')!
  expect(etag).toMatch(/^"[0-9a-f]{64}"$/)
  const conditional = { 'if-none-match': '"older", W/' + etag }
  const hit = await fetchImage(app, id, h.cookie, result.version, conditional)
  expect(hit.status).toBe(304)
  expect(hit.headers.get('etag')).toBe(etag)
  expect(hit.headers.get('cache-control')).toBe('private, no-cache')
  expect(await hit.text()).toBe('')
  const anonymous = await fetchImage(app, id, '', result.version, conditional)
  expect(anonymous.status).toBe(401)
  expect(anonymous.headers.get('etag')).toBeNull()
  expect((await fetchImage(app, asId('absent'), h.cookie, result.version, conditional)).status).toBe(404)
  expect(Buffer.from(await image.arrayBuffer())).toEqual(PNG)

  await h.engine.submit([event({ type: 'question.withdrawn', questionId: asId('q-active'), reason: 'no_longer_needed' })])
  expect((await fetchImage(app, id, h.cookie, result.version, conditional)).status).toBe(404)
  expect(provider).toHaveBeenCalledTimes(1)
  const changed = await (await fetchArtwork(app, id, h.cookie)).json() as typeof result
  expect(changed.version).not.toBe(result.version)
  expect(provider.mock.calls[1]?.[0].action).toEqual(['refrigerator', 'replacement'])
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
  expect(provider.mock.calls[0]?.[0].action).toEqual(['skylight', 'motor', 'inspection'])
})

it('redacts vacant-unit credentials, other guests in scope and the selected contact label', async () => {
  const provider = vi.fn<ArtworkProvider>(async () => IMAGE)
  const h = await fixture({ provider })
  const id = asId<TicketId>('building-fixture')
  const buildingScope = { level: 'building', buildingId: ids.north } as const
  const contactName = 'Fictional Office Dialler'
  vi.spyOn(h.deps.directory, 'partiesForUnit').mockReturnValue([
    { id: 'mock-contact', name: contactName, role: 'building_management', languages: ['en'] },
  ])
  await h.engine.submit([event({
    ...ticket(id, h.caseId, `Replace the entry latch near ${contactName}`, 'Check the strike plate. VACANT-SAGE-CODE. Guest Two.'),
    scope: buildingScope,
  })])
  const work = h.engine.world().tickets[id]!
  await h.engine.submit([event({
    ...question(id, h.caseId, 'q-call', `Call ${contactName} about VACANT-SAGE-CODE`),
    kind: 'exception', subject: { kind: 'free' }, scopeHint: buildingScope,
    bundleKey: bundle({ knowledge: { bundleKey } }, work, 'exception', 'building_management_call'),
  })])
  expect((await fetchArtwork(h.app(), id, h.cookie)).status).toBe(200)
  const [brief] = provider.mock.calls[0]!
  const description = artworkDescription(brief)
  expect(brief.subject).toEqual(['entry latch', 'replacement'])
  expect(brief.work).toEqual(['strike plate', 'inspection'])
  expect(brief.action).toEqual(['building management'])
  for (const privateText of [contactName, 'VACANT-SAGE-CODE', 'Guest Two']) expect(description).not.toContain(privateText)

  vi.spyOn(h.deps.directory, 'listReservationsForUnit').mockReturnValue([])
  const vacant = asId<TicketId>('vacant-building-fixture')
  await h.engine.submit([event({
    ...ticket(vacant, h.caseId, 'Repair a window latch near VACANT-SAGE-CODE'),
    scope: buildingScope, caseIds: [],
  })])
  expect((await fetchArtwork(h.app(), vacant, h.cookie)).status).toBe(200)
  expect(provider.mock.calls[1]?.[0].subject).toEqual(['window latch', 'repair'])
  expect(artworkDescription(provider.mock.calls[1]![0])).not.toContain('VACANT-SAGE-CODE')
})

it('keeps unknown objects with only a fault or generic instruction local', async () => {
  const provider = vi.fn<ArtworkProvider>(async () => IMAGE)
  const take = vi.fn().mockReturnValue({ ok: true })
  const h = await fixture({ provider, budget: { take } })
  const app = h.app()
  const id = asId<TicketId>('unknown-object')
  await h.engine.submit([event(ticket(id, h.caseId, 'Tür klemmt', 'Bitte prüfen und reparieren.')),
    event(question(id, h.caseId, 'q-repair', 'Approve a repair quote?'))])
  expect(await (await fetchArtwork(app, id, h.cookie)).json()).toEqual({ kind: 'unavailable' })
  expect((await fetchCachedImage(app, id, h.cookie)).status).toBe(204)
  expect(take).not.toHaveBeenCalled()
  expect(provider).not.toHaveBeenCalled()

  const known = asId<TicketId>('known-object')
  await h.engine.submit([event(ticket(known, h.caseId, 'Radiator failed', ''))])
  expect((await fetchArtwork(app, known, h.cookie)).status).toBe(200)
  const [brief] = provider.mock.calls[0]!
  expect(brief.subject).toEqual(['radiator', 'broken'])
  // Even with other rasters cached, a vanished card leaves a quietly empty thumbnail.
  expect((await fetchCachedImage(app, asId('missing'), h.cookie)).status).toBe(204)
  expect((await fetchImage(app, asId('missing'), h.cookie, 'a'.repeat(64))).status).toBe(404)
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
  const digestInput = `ticket-artwork-v3\0${artworkDescription(provider.mock.calls[0]![0])}`
  const keyedDigest = createHmac('sha256', h.deps.config.secrets.app).update(digestInput).digest('hex')
  expect(saved.includes(TITLE)).toBe(false)
  expect(saved.includes(createHash('sha256').update(digestInput).digest('hex'))).toBe(false)
  expect(saved.includes(keyedDigest)).toBe(true)
  const reopened = h.app()
  expect((await fetchImage(reopened, original, h.cookie, result.version)).status).toBe(200)
  expect((await fetchCachedImage(reopened, original, '')).status).toBe(401)
  const cachedImage = await fetchCachedImage(reopened, sameSubject, h.cookie)
  expect(cachedImage.headers.get('cache-control')).toBe('private, no-cache')
  expect(Buffer.from(await cachedImage.arrayBuffer())).toEqual(PNG)
  expect((await fetchImage(reopened, sameSubject, h.cookie, result.version)).status).toBe(404)
  const reused = await (await fetchArtwork(reopened, sameSubject, h.cookie)).json() as typeof result
  expect(reused.version).not.toBe(result.version)
  expect(provider).toHaveBeenCalledTimes(1)

  expect((await fetchArtwork(reopened, other, h.cookie)).status).toBe(200)
  expect((await fetchImage(reopened, original, h.cookie, result.version)).status).toBe(404)
  expect((await fetchCachedImage(reopened, original, h.cookie)).status).toBe(204)
  expect(provider).toHaveBeenCalledTimes(2)
})

it('returns and serves paid artwork when persistent cache writes fail', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ticket-artwork-locked-'))
  temporary.push(dir)
  const cachePath = join(dir, 'artwork.sqlite')
  const provider = vi.fn<ArtworkProvider>(async () => IMAGE)
  const h = await fixture({ provider, cachePath })
  const app = h.app()
  const id = asId<TicketId>('locked-cache-ticket')
  await h.engine.submit([event(ticket(id, h.caseId))])

  const locked = new DatabaseSync(cachePath)
  locked.exec('BEGIN IMMEDIATE')
  try {
    const result = await (await fetchArtwork(app, id, h.cookie)).json() as { kind: string; version: string }
    expect(result.kind).toBe('image')
    expect((await fetchImage(app, id, h.cookie, result.version)).status).toBe(200)
    expect((await fetchArtwork(app, id, h.cookie)).status).toBe(200)
    expect(provider).toHaveBeenCalledTimes(1)
  } finally {
    locked.close()
  }
})

it('pauses provider traffic after an authentication error and only logs classified details', async () => {
  const provider = vi.fn<ArtworkProvider>(async () => IMAGE)
    .mockRejectedValueOnce(new ArtworkProviderError('match', 'http', 'private provider error', 403))
  const h = await fixture({ provider })
  const app = h.app()
  const one = asId<TicketId>('awning')
  const two = asId<TicketId>('microwave')
  await h.engine.submit([event(ticket(one, h.caseId)), event(ticket(two, h.caseId, 'Microwave fuse failed'))])
  const warn = vi.spyOn(h.deps.logger, 'warn')

  expect((await fetchArtwork(app, one, h.cookie)).headers.get('retry-after')).toBe('300')
  expect((await fetchArtwork(app, two, h.cookie)).headers.get('retry-after')).toBe('300')
  expect(provider).toHaveBeenCalledTimes(1)
  expect(warn).toHaveBeenCalledWith('ticket_artwork.generation_unavailable', { phase: 'match', reason: 'http', status: 403 })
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

  const disabled = createTicketArtworkRoutes(h.deps, createRedactor({ directory: h.deps.directory, secrets: createSecretResolver([]) }))
  const thumbnail = await fetchCachedImage(disabled, one, h.cookie)
  expect(thumbnail.status).toBe(204)
  expect(thumbnail.headers.get('cache-control')).toBe('private, no-store')
  expect(await thumbnail.text()).toBe('')
  expect((await fetchCachedImage(disabled, asId('absent'), h.cookie)).status).toBe(204)
  expect((await fetchCachedImage(disabled, one, '')).status).toBe(401)
  expect((await fetchImage(disabled, one, h.cookie, 'a'.repeat(64))).status).toBe(404)
  vi.spyOn(h.deps.engine, 'world').mockImplementation(() => { throw Error('disabled focus route consulted the engine') })
  const offline = await fetchArtwork(disabled, one, h.cookie)
  expect(await offline.json()).toEqual({ kind: 'unavailable' })
  expect(offline.headers.get('retry-after')).toBeNull()
})


it('uses memory when the fixed private database filename is a link', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ticket-artwork-private-'))
  temporary.push(dir)
  const sample = join(dir, 'sample.txt')
  writeFileSync(sample, 'test fixture')
  const cachePath = join(dir, 'artwork.sqlite')
  symlinkSync(sample, cachePath)
  const provider = vi.fn<ArtworkProvider>(async () => IMAGE)
  const h = await fixture({ provider, cachePath })
  const app = h.app()
  const id = asId<TicketId>('awning')
  await h.engine.submit([event(ticket(id, h.caseId))])
  expect((await fetchCachedImage(app, id, h.cookie)).status).toBe(204)
  const result = await (await fetchArtwork(app, id, h.cookie)).json() as { version: string }
  expect((await fetchImage(app, id, h.cookie, result.version)).status).toBe(200)
  expect(readFileSync(sample, 'utf8')).toBe('test fixture')
  expect(provider).toHaveBeenCalledOnce()
})
