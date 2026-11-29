import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, CaseId, ContractorId, NewEvent, ReservationId, StaffId, TicketId, UnitId } from '@core/contracts'
import { GeminiError } from '@adapters/gemini/errors'
import type { TicketSymbolGenerator, TicketSymbolImage, TicketSymbolInput } from '@adapters/gemini/ticket-symbol'
import { buildTinyReference } from '@server/directory/test-support'
import { createRedactor, createSecretResolver } from '@server/security'
import { createApp } from '../http/app'
import { createHarness } from '../http/test-support'
import { createTicketSymbolRoutes, createTicketSymbolService, TICKET_SYMBOL_PATH, ticketSymbolDigest, type TicketSymbolOptions } from './symbols'

const SAMPLE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])
const SAMPLE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const STAFF = asId<StaffId>('s_1')

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arbio-ticket-symbols-'))
  tempDirs.push(dir)
  return dir
}

function recordingGenerator(
  produce?: (input: TicketSymbolInput) => TicketSymbolImage | Promise<TicketSymbolImage>,
): { generator: TicketSymbolGenerator; inputs: TicketSymbolInput[] } {
  const inputs: TicketSymbolInput[] = []
  const generator: TicketSymbolGenerator = {
    model: 'gemini-3.1-flash-lite-image',
    promptVersion: 'v1',
    async generate(input) {
      inputs.push(input)
      return produce ? produce(input) : { bytes: SAMPLE_JPEG, mimeType: 'image/jpeg' }
    },
  }
  return { generator, inputs }
}

async function setup(options: TicketSymbolOptions = {}) {
  const http = createHarness()
  const redactor = createRedactor({ directory: http.deps.directory, secrets: createSecretResolver(buildTinyReference().secrets) })
  const routes = createTicketSymbolRoutes(http.deps, redactor, options)
  const app = createApp(
    { ...http.deps, redactor, mount: [{ path: TICKET_SYMBOL_PATH, app: routes }] },
    { webDistDir: '/nonexistent-web-dist' },
  )
  const cookie = await http.staffCookie()
  const caseId = await http.engine.openCase({ channel: 'web', reservationId: asId<ReservationId>('r_now'), language: 'de' })
  const submit = (events: NewEvent[]) => http.engine.submit(events)

  const createTicket = async (
    overrides: Partial<{
      ticketId: TicketId
      caseIds: CaseId[]
      title: string
      problem: string[]
      priority: 'low' | 'normal' | 'high' | 'emergency'
      scope: 'unit' | 'building'
      unitId: UnitId
      buildingId: BuildingId
    }> = {},
  ) => {
    const ticketId = overrides.ticketId ?? asId<TicketId>('tkt_lock_1')
    const buildingId = overrides.buildingId ?? asId<BuildingId>('b_north')
    const unitId = overrides.unitId ?? asId<UnitId>('u_a')
    const scope =
      overrides.scope === 'building'
        ? { level: 'building' as const, buildingId }
        : { level: 'unit' as const, unitId, buildingId }
    await submit([
      {
        actor: { kind: 'agent', component: 'reconciler' },
        payload: {
          type: 'ticket.created',
          ticketId,
          caseIds: overrides.caseIds ?? [caseId as CaseId],
          team: 'maintenance',
          priority: overrides.priority ?? 'high',
          scope,
          category: 'access',
          title: overrides.title ?? 'Türschloss: Batterie fast leer',
          guestLabel: 'Türschloss wird geprüft',
          needsAccess: true,
          brief: {
            problem: overrides.problem ?? ['Smart lock battery low (9%) before late arrival'],
            tried: [],
            equipment: [],
            missingEquipment: [],
            evidence: [],
            access: { mode: 'unknown' },
            likelyParts: [],
          },
          derivedFrom: { playbookId: 'access', playbookVersion: 1, workRuleId: 'lock_battery' },
          dedupeKey: `dedupe:${ticketId}`,
        },
      },
    ])
    return ticketId
  }

  const getSymbol = (ticketId: string, headers: Record<string, string> = { cookie }) =>
    app.fetch(new Request(`http://localhost/api/staff/tickets/${encodeURIComponent(ticketId)}/symbol`, { headers }))

  return { http, app, cookie, caseId, submit, createTicket, getSymbol }
}

describe('back-office ticket symbols', () => {
  it('enforces staff authentication, validates ticket ids, and refuses merged or unknown tickets', async () => {
    const { generator } = recordingGenerator()
    const h = await setup({ generator })
    const ticketId = await h.createTicket()

    // Anonymous and guest tokens are rejected.
    expect((await h.getSymbol(ticketId, {})).status).toBe(401)
    expect((await h.getSymbol(ticketId, { cookie: 'arbio_staff=invalid-session' })).status).toBe(401)

    // Unknown or prototype-polluting ids return 404.
    expect((await h.getSymbol('tkt_missing')).status).toBe(404)
    expect((await h.getSymbol('constructor')).status).toBe(404)

    // Merged tickets return 404.
    const survivor = await h.createTicket({ ticketId: asId<TicketId>('tkt_survivor'), scope: 'building' })
    await h.submit([
      {
        actor: { kind: 'agent', component: 'reconciler' },
        payload: {
          type: 'ticket.merged',
          survivorTicketId: survivor,
          mergedTicketIds: [ticketId],
          scope: { level: 'building', buildingId: asId<BuildingId>('b_north') },
          reason: 'Building incident',
        },
      },
    ])
    expect((await h.getSymbol(ticketId)).status).toBe(404)
    expect((await h.getSymbol(survivor)).status).toBe(200)
  })

  it('redacts guest data, unit secrets and boundary-crossing PII before truncating, even on unlinked unit tickets', async () => {
    const { generator, inputs } = recordingGenerator()
    const h = await setup({ generator })
    const ref = buildTinyReference()
    const guest = ref.guests[0]!
    const pad = 'a'.repeat(132)
    // Email crosses the 140-char title truncation boundary and must be redacted before slicing.
    const ticketId = await h.createTicket({
      caseIds: [],
      title: `${pad} anna.becker@example.com`,
      problem: [
        `Gast ${guest.displayName} (${guest.phoneE164}) in Nordweg 1 meldet Batterie leer`,
        'Türcode 842910 darf nicht ans Modell',
        'Smart lock reports 8% battery',
      ],
    })

    const res = await h.getSymbol(ticketId)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('content-disposition')).toContain('attachment')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(SAMPLE_JPEG)

    expect(inputs).toHaveLength(1)
    const sent = JSON.stringify(inputs[0])
    expect(sent).not.toContain('anna.becker')
    expect(sent).not.toContain(guest.displayName)
    expect(sent).not.toContain(guest.phoneE164!)
    expect(sent).not.toContain('Nordweg 1')
    expect(sent).not.toContain('842910')
    expect(inputs[0]!.problems).toEqual([expect.stringContaining('Batterie leer'), 'Smart lock reports 8% battery'])
  })

  it('caches in memory and on disk, keeps cache across status transitions, and regenerates when situation changes', async () => {
    const dir = await makeTempDir()
    const { generator, inputs } = recordingGenerator((input) => ({
      bytes: input.priority === 'emergency' ? SAMPLE_PNG : SAMPLE_JPEG,
      mimeType: input.priority === 'emergency' ? 'image/png' : 'image/jpeg',
    }))
    const h = await setup({ generator, cacheDir: dir })
    const ticketId = await h.createTicket()

    // First request generates and writes to disk.
    const first = await h.getSymbol(ticketId)
    expect(first.status).toBe(200)
    expect(inputs).toHaveLength(1)
    expect((await readdir(dir)).filter((f) => f.endsWith('.jpg'))).toHaveLength(1)

    // Status transitions do not invalidate the situation symbol.
    await h.submit([
      {
        actor: { kind: 'agent', component: 'reconciler' },
        payload: { type: 'ticket.dispatched', ticketId, contractorId: asId<ContractorId>('c_plumber'), channelMessageId: 'm_1' },
      },
    ])
    const second = await h.getSymbol(ticketId)
    expect(second.status).toBe(200)
    expect(inputs).toHaveLength(1)

    // Priority change alters the digest and generates a fresh symbol.
    await h.submit([
      {
        actor: { kind: 'staff', staffId: STAFF },
        payload: { type: 'ticket.updated', ticketId, changes: { priority: 'emergency' }, reason: 'Escalated' },
      },
    ])
    const third = await h.getSymbol(ticketId)
    expect(third.status).toBe(200)
    expect(third.headers.get('content-type')).toBe('image/png')
    expect(inputs).toHaveLength(2)

    // A fresh server instance with the same disk cache serves immediately without calling Gemini again.
    const fresh = recordingGenerator()
    const h2 = await setup({ generator: fresh.generator, cacheDir: dir })
    const t2 = await h2.createTicket()
    const fromDisk = await h2.getSymbol(t2)
    expect(fromDisk.status).toBe(200)
    expect(new Uint8Array(await fromDisk.arrayBuffer())).toEqual(SAMPLE_JPEG)
    expect(fresh.inputs).toHaveLength(0)
  })

  it('deduplicates concurrent in-flight generations for the same situation and ignores corrupt disk cache entries', async () => {
    const dir = await makeTempDir()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { generator, inputs } = recordingGenerator(async () => {
      await gate
      return { bytes: SAMPLE_JPEG, mimeType: 'image/jpeg' }
    })
    const h = await setup({ generator, cacheDir: dir })
    const ticketId = await h.createTicket()

    // Plant a corrupt non-image file under the ticket's digest; the server must ignore it and regenerate.
    const digest = ticketSymbolDigest(generator, {
      title: 'Türschloss: Batterie fast leer' as never,
      category: 'access',
      team: 'maintenance',
      priority: 'high',
      scopeLevel: 'unit',
      needsAccess: true,
      problems: ['Smart lock battery low (9%) before late arrival' as never],
    })
    await writeFile(join(dir, `${digest}.jpg`), '<html>not-an-image</html>')

    const [p1, p2] = [h.getSymbol(ticketId), h.getSymbol(ticketId)]
    await new Promise((r) => setTimeout(r, 15))
    release()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(inputs).toHaveLength(1)
  })

  it('re-checks staff session after async work, skips queued spend after logout, and cools down persistent failures', async () => {
    const noModel = await setup({})
    const t0 = await noModel.createTicket()
    expect((await noModel.getSymbol(t0)).status).toBe(503)

    // Persistent upstream error triggers cooldown instead of hammering Gemini repeatedly.
    let failCalls = 0
    const failing = await setup({
      generator: recordingGenerator(async () => {
        failCalls += 1
        throw new GeminiError('billing')
      }).generator,
      failureCooldownMs: 60_000,
    })
    const tf = await failing.createTicket()
    expect((await failing.getSymbol(tf)).status).toBe(503)
    expect((await failing.getSymbol(tf)).status).toBe(503)
    expect(failCalls).toBe(1)

    // Queued work whose only requester logged out never calls Gemini.
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const queuedGen = recordingGenerator(async (input) => {
      if (input.title.includes('First')) await firstGate
      return { bytes: SAMPLE_JPEG, mimeType: 'image/jpeg' }
    })
    const h = await setup({ generator: queuedGen.generator, maxConcurrent: 1 })
    const t1 = await h.createTicket({ ticketId: asId<TicketId>('tkt_first'), title: 'First lock ticket' })
    const t2 = await h.createTicket({ ticketId: asId<TicketId>('tkt_second'), title: 'Second heating ticket' })

    const secondCookie = await h.http.staffCookie()
    const p1 = h.getSymbol(t1, { cookie: h.cookie })
    await new Promise((r) => setTimeout(r, 15))
    const p2 = h.getSymbol(t2, { cookie: secondCookie })
    await new Promise((r) => setTimeout(r, 15))
    // Revoke second session while t2 is queued behind t1.
    h.http.deps.tokens.revokeStaffSession(secondCookie.replace(/^arbio_staff=/, ''))
    releaseFirst()

    expect((await p1).status).toBe(200)
    expect((await p2).status).toBe(401)
    expect(queuedGen.inputs).toHaveLength(1)
  })

  it('bounds generation rate on cache misses while keeping cached reads fast', async () => {
    const { generator } = recordingGenerator()
    const h = await setup({ generator, generationLimit: { capacity: 1, refillPerSecond: 0.001 } })
    const t1 = await h.createTicket({ ticketId: asId<TicketId>('tkt_a'), title: 'Heizung kalt' })
    const t2 = await h.createTicket({ ticketId: asId<TicketId>('tkt_b'), title: 'WLAN aus' })

    expect((await h.getSymbol(t1)).status).toBe(200)
    // Cached repeat still succeeds.
    expect((await h.getSymbol(t1)).status).toBe(200)
    // Second uncached ticket exceeds the tight test generation budget.
    expect((await h.getSymbol(t2)).status).toBe(429)
  })

  it('prewarms open tickets into cache without duplicate Gemini calls when staff later fetch them', async () => {
    const dir = await makeTempDir()
    const { generator, inputs } = recordingGenerator()
    const http = createHarness()
    const redactor = createRedactor({ directory: http.deps.directory, secrets: createSecretResolver(buildTinyReference().secrets) })
    const service = createTicketSymbolService(http.deps, redactor, { generator, cacheDir: dir })
    const app = createApp(
      { ...http.deps, redactor, mount: [{ path: TICKET_SYMBOL_PATH, app: service.app }] },
      { webDistDir: '/nonexistent-web-dist' },
    )
    const cookie = await http.staffCookie()
    const caseId = await http.engine.openCase({ channel: 'web', reservationId: asId<ReservationId>('r_now'), language: 'de' })
    const ticketId = asId<TicketId>('tkt_prewarm_1')
    await http.engine.submit([
      {
        actor: { kind: 'agent', component: 'reconciler' },
        payload: {
          type: 'ticket.created',
          ticketId,
          caseIds: [caseId as CaseId],
          team: 'maintenance',
          priority: 'high',
          scope: { level: 'unit', unitId: asId<UnitId>('u_a'), buildingId: asId<BuildingId>('b_north') },
          category: 'access',
          title: 'Schlossbatterie schwach',
          guestLabel: 'Schloss wird geprüft',
          needsAccess: true,
          brief: { problem: ['Battery low'], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
          derivedFrom: { playbookId: 'access', playbookVersion: 1, workRuleId: 'lock_battery' },
          dedupeKey: 'dedupe:prewarm',
        },
      },
    ])

    service.prewarm(http.engine.world())
    await new Promise((r) => setTimeout(r, 30))
    expect(inputs).toHaveLength(1)

    // Subsequent HTTP fetch hits RAM cache immediately with zero additional Gemini calls.
    const res = await app.fetch(new Request(`http://localhost/api/staff/tickets/${ticketId}/symbol`, { headers: { cookie } }))
    expect(res.status).toBe(200)
    expect(inputs).toHaveLength(1)
  })
})
