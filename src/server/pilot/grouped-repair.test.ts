import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createRepairStorage, RecordingAlreadyUsed, repairGroupKey } from './repair-storage'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  asId,
  type BuildingId,
  type CaseId,
  type ContractorId,
  type MediaId,
  type PlanId,
  type ReservationId,
  type TicketId,
  type UnitId,
} from '../../core/contracts/ids'
import type { RedactedText } from '../../core/contracts/security'
import { planProposed, ticketCreated } from '../../core/state/fixtures'
import { createFsMediaStore } from '../store/fs-media-store'
import { prepareRepairImport } from './repair-import'
import { createMainYield, mainCaseFact, mainCaseFor, pilotTicketActor } from './main-ownership'
import { createRepairRoutes } from './repair-routes'
import { repairProof, repairServicePath } from '../crew/repair-bridge'
import { openPilotStore } from './store'

vi.mock('./repair-import', async (load) => ({
  ...await load<typeof import('./repair-import')>(),
  prepareRepairImport: vi.fn(async (bytes: Buffer) => ({ bytes, mime: 'video/mp4' as const, durationSeconds: 2 })),
}))

vi.mock('./repair-video', async (load) => {
  const original = await load<typeof import('./repair-video')>()
  return {
    ...original,
    processRepairVideo: vi.fn(async () => ({
      durationSeconds: 2,
      narration: 'no_audio',
      draft: { workPerformed: '', failureReason: '', part: '', nextAction: '', result: 'unknown' },
    })),
  }
})

const origin = 'https://pilot.example'
const crewKey = 'grouped-maintenance-crew-test-key'
const contractor = asId<ContractorId>('crew'),
  buildingId = asId<BuildingId>('communal-building')
const monitor = { kind: 'system', component: 'building-monitor' } as const
const service = { kind: 'system', component: 'pilot-external' } as const
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
})

function recording(byte: number) {
  return Buffer.concat([Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex'), Buffer.from([byte])])
}

function fixture(refreshOwnership?: (caseId: CaseId) => Promise<void>) {
  const store = openPilotStore(':memory:'),
    dir = mkdtempSync(join(tmpdir(), 'grouped-repair-'))
  cleanup.push(
    () => store.close(),
    () => rmSync(dir, { recursive: true, force: true }),
  )
  const media = createFsMediaStore({ dir, clock: store.clock, ids: store.ids })
  const routes = createRepairRoutes({
    store,
    refreshOwnership,
    crewKey,
    origin,
    media,
    fieldJobs:{view:()=>undefined, apply:async ()=>'unavailable'},
    mayEnter:()=>undefined,
    assignee: (t) => t.contractorId ?? contractor,
    unitLabel: (c) => 'Private apartment ' + c.unitId,
    limiter: { take: () => ({ ok: true }) },
    redactor: {
      generic: (s) => s as RedactedText,
      forReservation: (id) => (s) => s.replaceAll('private-contact-' + id, '[GUEST]') as RedactedText,
    },
  })
  const post = (url: string, body: unknown) =>
    routes.router.request(origin + url, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const staff = store.tokens.issueStaffSession(asId('reviewer')).sessionId
  const get = (url: string, headers?: Record<string, string>) => routes.router.request(origin + url, {
    headers: url.startsWith('/api/pilot/') ? { cookie: 'arbio_pilot_direct=' + staff, ...headers } : headers,
  })
  async function job(n: number) {
    const reservationId = asId<ReservationId>('r' + n),
      unitId = asId<UnitId>('u' + n)
    const caseId = await store.openCase({ buildingId, unitId, reservationId, language: n % 2 ? 'en' : 'de' })
    const ticketId = store.ids.next('ticket'),
      planId = asId<PlanId>('plan-' + n),
      guest = { kind: 'guest' as const, reservationId }
    await store.engine.submit([
      {
        actor: service,
        payload: planProposed(caseId, {
          planId,
          version: 1,
          steps: [
            {
              id: 'repair',
              kind: 'dispatch',
              label: 'Private apartment instruction ' + n,
              workRuleId: 'maintenance',
            },
          ],
        }),
      },
      { actor: guest, payload: { type: 'plan.confirmed', caseId, planId, version: 1, answers: {} } },
      {
        actor: service,
        payload: ticketCreated(ticketId, [caseId], {
          scope: { level: 'unit', buildingId, unitId },
          category: 'hot_water',
          team: 'maintenance',
          needsAccess: false,
          derivedFrom: { playbookId: 'pilot_guest_plan', workRuleId: planId, playbookVersion: 1 },
        }),
      },
    ])
    return { caseId, ticketId, reservationId }
  }
  const base = (c: CaseId, t: TicketId) => '/api/pilot/cases/' + c + '/jobs/' + t
  const grant = async (c: CaseId, t: TicketId) => {
    const r = await post(base(c, t) + '/technician-link', {})
    expect(r.status).toBe(201)
    return '/api' + new URL(((await r.json()) as { technicianUrl: string }).technicianUrl).pathname
  }
  const uploadResponse = (tech: string, byte = 0) => {
    const bytes = recording(byte)
    return routes.router.request(origin + tech + '/video', {
      method: 'POST',
      headers: { origin, 'content-type': 'video/mp4' },
      body: Uint8Array.from(bytes),
    })
  }
  const upload = async (tech: string, byte = 0) => {
    const r = await uploadResponse(tech, byte)
    expect(r.status).toBe(201)
    return ((await r.json()) as { mediaId: MediaId }).mediaId
  }
  const merge = async (t: TicketId, others: TicketId[]) =>
    store.engine.submit([
      {
        actor: monitor,
        payload: {
          type: 'ticket.merged',
          survivorTicketId: t,
          mergedTicketIds: others,
          scope: { level: 'building', buildingId },
          reason: 'Verified common equipment',
        },
      },
    ])
  const mirror = async (t: TicketId) =>
    store.engine.submit([
      {
        actor: service,
        payload: {
          type: 'ticket.external_synced',
          ticketId: t,
          externalId: 'group-task',
          system: 'pilot-external',
          operation: 'create',
        },
      },
    ])
  return { dir, store, media, routes, post, get, job, base, grant, uploadResponse, upload, merge, mirror, staff }
}

it('revokes apartment grants after merge, isolates proof audiences and requests each open guest’s confirmation without copying private data', async () => {
  const f = fixture(),
    a = await f.job(1),
    b = await f.job(2),
    c = await f.job(3),
    other = await f.job(4)
  await f.mirror(a.ticketId)
  const unit = await f.grant(a.caseId, a.ticketId),
    oldClip = await f.upload(unit)
  await f.merge(a.ticketId, [b.ticketId, c.ticketId])
  expect((await f.get(unit)).status).toBe(401)
  const shared = await f.grant(b.caseId, a.ticketId)
  const initial = await (await f.get(shared)).json()
  expect(initial).toMatchObject({
    title: 'Shared building hot-water repair',
    unitLabel: '',
    lessons: [],
    reports: [],
  })
  await f.store.engine.submit([{actor:{kind:'contractor',contractorId:contractor},
    payload:{type:'ticket.accepted',ticketId:a.ticketId,contractorId:contractor}}])
  const at = Date.now()
  const listed = await f.routes.router.request(origin + repairServicePath, {
    method:'POST', headers:{'content-type':'application/json','x-crew-proof':repairProof(crewKey,contractor,'',at)},
    body:JSON.stringify({partner:contractor,ticket:'',at}),
  })
  expect(listed.status).toBe(200)
  expect(await listed.json()).toMatchObject({ jobs: expect.arrayContaining([expect.objectContaining({ id: a.ticketId, title: 'Shared building hot-water repair', unit: '', status: f.store.engine.world().tickets[a.ticketId].status, priority: f.store.engine.world().tickets[a.ticketId].priority })]) })
  expect(initial).not.toHaveProperty('pending')
  expect(JSON.stringify(initial)).not.toMatch(/Private apartment|r1|r2|r3/)
  expect((await f.get(shared + '/media/' + oldClip)).status).toBe(404)
  const clip = await f.upload(shared)
  expect(clip).not.toBe(oldClip)
  for (const p of [a, b, c])
    expect((await f.get(f.base(p.caseId, a.ticketId) + '/proof/' + clip)).status).toBe(404)
  const details = {
    mediaId: clip,
    workPerformed: 'Repaired central system private-contact-r1 private-contact-r2 private-contact-r3',
    failureReason: '',
    part: '',
    nextAction: '',
    result: 'fixed',
  }
  expect((await f.post(shared + '/report', details)).status).toBe(200)
  expect((await f.post(shared + '/report', details)).status).toBe(200)
  const w = f.store.engine.world()
  const techHistory = (await (await f.get(shared)).json()) as {
    reports: { workPerformed: string; result: string }[]
  }
  expect(techHistory.reports).toMatchObject([{ workPerformed: '', result: 'fixed' }])
  expect(w.tickets[a.ticketId].reports).toHaveLength(1)
  expect(w.tickets[a.ticketId].reports[0].details.workDone).toBe(
    'Repaired central system [GUEST] [GUEST] [GUEST]',
  )
  for (const p of [a, b, c]) {
    expect(w.cases[p.caseId].status).not.toBe('resolved')
    const checks = f.store.engine
      .eventsOfCase(p.caseId)
      .filter((e) => e.payload.type === 'resolution.check_sent' && e.payload.caseId === p.caseId)
    expect(checks).toHaveLength(1)
    expect(w.cases[p.caseId].transcript.at(-1)?.text).toMatch(
      p === b ? /Ist das Problem/ : /Is the issue resolved/,
    )
    expect((await f.get(f.base(p.caseId, a.ticketId) + '/proof/' + clip)).status).toBe(200)
  }
  expect((await f.get(f.base(other.caseId, a.ticketId) + '/proof/' + clip)).status).toBe(404)
  expect((await f.get(f.base(b.caseId, a.ticketId) + '/proof/' + oldClip)).status).toBe(404)
  expect(Object.values(w.knowledge)).toHaveLength(0)
  await f.store.engine.submit([
    { actor: service, payload: { type: 'case.resolved', caseId: a.caseId, confirmedBy: 'guest' } },
  ])
  const n = f.store.engine.world().cases[a.caseId].transcript.length
  const next = await f.upload(shared, 2)
  expect((await f.post(shared + '/report', { ...details, mediaId: next, result: 'not_fixed' })).status).toBe(
    200,
  )
  expect(f.store.engine.world().cases[a.caseId].transcript).toHaveLength(n)
  expect(Object.values(f.store.engine.world().knowledge)).toHaveLength(0)

  await f.merge(a.ticketId, [other.ticketId])
  expect((await f.get(shared)).status).toBe(401)
  const extended = await f.grant(other.caseId, a.ticketId)
  expect((await f.get(extended + '/media/' + clip)).status).toBe(404)
  expect((await f.get(f.base(other.caseId, a.ticketId) + '/proof/' + clip)).status).toBe(404)
  expect((await f.get(f.base(b.caseId, a.ticketId) + '/proof/' + clip)).status).toBe(200)
  const current = f.store.engine.world()
  expect(f.routes.staffJob(current.cases[other.caseId], current.tickets[a.ticketId]).reports).toEqual([])

  const repeated = await f.uploadResponse(extended)
  expect(repeated.status).toBe(409)
  expect(await repeated.json()).toEqual({ error: 'recording_already_used' })
  expect(f.store.engine.world().seq).toBe(current.seq)
  const refreshed = await f.upload(extended, 3)
  expect((await f.post(extended + '/report', { ...details, mediaId: refreshed })).status).toBe(200)
  expect(f.store.engine.world().tickets[a.ticketId].reports).toHaveLength(3)
})

it('keeps reviewed apartment evidence available to its original staff before and after a merge', async () => {
  const f = fixture(), a = await f.job(1), b = await f.job(2), c = await f.job(3)
  await f.mirror(a.ticketId)
  const unit = await f.grant(a.caseId, a.ticketId), clip = await f.upload(unit, 7)
  const report = { mediaId: clip, result: 'not_fixed', workPerformed: 'Checked the private sink.', failureReason: '', part: '', nextAction: '' }
  expect((await f.post(unit + '/report', report)).status).toBe(200)
  const proof = (id: CaseId) => f.base(id, a.ticketId) + '/proof/' + clip
  const original = await f.get(proof(a.caseId), { range: 'bytes=0-3' })
  expect(original.status).toBe(206)
  const bytes = new Uint8Array(await original.arrayBuffer())
  await f.merge(a.ticketId, [b.ticketId, c.ticketId])
  const retained = await f.get(proof(a.caseId), { range: 'bytes=0-3' })
  expect(retained.status).toBe(206)
  expect(retained.headers.get('content-range')).toBe(original.headers.get('content-range'))
  expect(new Uint8Array(await retained.arrayBuffer())).toEqual(bytes)
  const w = f.store.engine.world(), job = w.tickets[a.ticketId]
  expect(f.routes.staffJob(w.cases[a.caseId], job).reports).toMatchObject([{ mediaId: clip, workPerformed: report.workPerformed }])
  for (const other of [b, c]) {
    expect((await f.get(proof(other.caseId), { range: 'bytes=0-3' })).status).toBe(404)
    expect(f.routes.staffJob(w.cases[other.caseId], job).reports).toEqual([])
  }
  const shared = await f.grant(c.caseId, a.ticketId)
  expect((await f.get(shared + '/media/' + clip)).status).toBe(404)
  expect(await (await f.get(shared)).json()).toMatchObject({ reports: [] })
  expect((await f.uploadResponse(shared, 7)).status).toBe(409)
})

it('rejects a recording already confirmed on a losing ticket throughout its merged job lineage', async () => {
  const f = fixture(), loser = await f.job(1), middle = await f.job(2), survivor = await f.job(3), unrelated = await f.job(4)
  await f.mirror(loser.ticketId)
  const unit = await f.grant(loser.caseId, loser.ticketId), clip = await f.upload(unit, 7)
  // Two jobs can upload before either one reviews. The first confirmed recording wins.
  const groupKey = repairGroupKey([loser.caseId, middle.caseId, survivor.caseId])
  const scope = { caseId: survivor.caseId, ticketId: survivor.ticketId, contractorId: contractor, groupKey }
  const bytes = recording(7), digest = createHash('sha256').update(bytes).digest('hex')
  const { id: pending } = await f.media.put({
    bytes, caseId: survivor.caseId, origin: 'contractor', kind: 'video', mime: 'video/mp4', capturedLive: false,
  })
  f.store.repairs.stage(scope, digest, pending, {
    durationSeconds: 2, narration: 'no_audio',
    draft: { workPerformed: '', failureReason: '', part: '', nextAction: '', result: 'unknown' },
  })
  const form = { mediaId: clip, result: 'not_fixed', workPerformed: 'Examined the private apartment.', failureReason: '', part: '', nextAction: '' }
  expect((await f.post(unit + '/report', form)).status).toBe(200)
  await f.merge(middle.ticketId, [loser.ticketId])
  await f.merge(survivor.ticketId, [middle.ticketId])
  await f.mirror(survivor.ticketId)
  const shared = await f.grant(survivor.caseId, survivor.ticketId)
  const before = f.store.engine.world()
  expect(before.tickets[loser.ticketId].mergedInto).toBe(middle.ticketId)
  expect(before.tickets[middle.ticketId].mergedInto).toBe(survivor.ticketId)
  const repeat = await f.uploadResponse(shared, 7)
  expect(repeat.status).toBe(409)
  expect(await repeat.json()).toEqual({ error: 'recording_already_used' })

  expect(await (await f.get(shared)).json()).not.toHaveProperty('pending')
  expect((await f.get(shared + '/media/' + pending)).status).toBe(404)
  const confirmation = await f.post(shared + '/report', { ...form, mediaId: pending, result: 'fixed' })
  expect(confirmation.status).toBe(409)
  expect(await confirmation.json()).toEqual({ error: 'recording_already_used' })
  expect(f.store.engine.world().seq).toBe(before.seq)
  expect(f.store.engine.world().tickets[survivor.ticketId].reports).toHaveLength(0)
  expect((await f.get(f.base(loser.caseId, loser.ticketId) + '/proof/' + clip)).status).toBe(200)
  expect((await f.get(f.base(survivor.caseId, survivor.ticketId) + '/proof/' + clip)).status).toBe(404)
  expect((await f.get(shared + '/media/' + clip)).status).toBe(404)

  await f.mirror(unrelated.ticketId)
  const otherWorker = asId<ContractorId>('second-crew')
  await f.store.engine.submit([{ actor: { kind: 'contractor', contractorId: otherWorker },
    payload: { type: 'ticket.accepted', ticketId: unrelated.ticketId, contractorId: otherWorker } }])
  const independent = await f.grant(unrelated.caseId, unrelated.ticketId)
  const reused = await f.uploadResponse(independent, 7)
  expect(reused.status).toBe(409)
  expect(await reused.json()).toEqual({ error: 'recording_already_used' })
  expect((await f.get(independent + '/media/' + clip)).status).toBe(404)
  const otherClip = await f.upload(independent, 8)
  expect((await f.post(independent + '/report', { ...form, mediaId: otherClip })).status).toBe(200)
  f.store.repairs.retireMedia(otherClip)
  const expired = await f.uploadResponse(independent, 8)
  expect(expired.status).toBe(410)
  expect(await expired.json()).toEqual({error:'recording_expired'})
  expect((await f.get(independent + '/media/' + otherClip)).status).toBe(404)
})

it.skipIf(spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0)('stores sanitized narrated technician media and rejects the cleaned file as proof of another job', async () => {
  const f = fixture(), a = await f.job(1), b = await f.job(2)
  // This fixture owns a separate pilot installation, including its cross-process encoder lock.
  vi.stubEnv('DATA_DIR', f.dir)
  cleanup.push(() => vi.unstubAllEnvs())
  await f.mirror(a.ticketId)
  await f.mirror(b.ticketId)
  const first = await f.grant(a.caseId, a.ticketId), second = await f.grant(b.caseId, b.ticketId)
  const render = spawnSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=c=red:s=32x16:r=2',
    '-f','lavfi','-i','sine=frequency=440','-t','1','-c:v','libx264','-c:a','aac','-metadata','comment=Private technician device',
    '-metadata','location=+52.297+008.055/','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1'])
  expect(render.status).toBe(0)
  const raw = render.stdout
  expect(raw.includes('Private technician device')).toBe(true)
  const actual = await vi.importActual<typeof import('./repair-import')>('./repair-import')
  vi.mocked(prepareRepairImport).mockImplementationOnce(actual.prepareRepairImport)
  const upload = (url: string, bytes: Buffer) => f.routes.router.request(origin + url + '/video', {
    method:'POST', headers:{ origin, 'content-type':'video/mp4' }, body:Uint8Array.from(bytes),
  })
  const uploaded = await upload(first, raw)
  expect(uploaded.status).toBe(201)
  const { mediaId } = await uploaded.json() as { mediaId: MediaId }
  const meta = await f.media.getMeta(mediaId), stored = Buffer.from((await f.media.read(mediaId))!)
  expect(meta).toMatchObject({ origin: 'contractor', kind: 'video', mime: 'video/mp4' })
  expect(stored.includes('Private technician device')).toBe(false)
  expect(stored.includes('+52.297')).toBe(false)
  const audio = spawnSync('ffmpeg',['-v','error','-i','pipe:0','-map','0:a:0','-f','s16le','pipe:1'], { input: stored })
  expect(audio.status).toBe(0)
  expect(audio.stdout.some(byte => byte !== 0)).toBe(true)
  expect((await f.post(first + '/report', { mediaId, result: 'not_fixed', workPerformed: 'Tested',
    failureReason:'', part:'', nextAction:'' })).status).toBe(200)
  for (const bytes of [raw, stored]) {
    const retry = await upload(first, bytes)
    expect(retry.status).toBe(200)
    expect(await retry.json()).toMatchObject({ mediaId, reviewed: true })
    const rejected = await upload(second, bytes)
    expect(rejected.status).toBe(409)
    expect(await rejected.json()).toEqual({ error:'recording_already_used' })
  }
})

it('reissuing one job link revokes its previous token immediately and keeps pending work for the replacement', async () => {
  const f = fixture(), a = await f.job(1), b = await f.job(2)
  await f.mirror(a.ticketId)
  await f.mirror(b.ticketId)
  const old = await f.grant(a.caseId, a.ticketId), other = await f.grant(b.caseId, b.ticketId)
  const pending = await f.upload(old, 12), replacement = await f.grant(a.caseId, a.ticketId)
  expect((await f.get(old)).status).toBe(401)
  expect((await f.get(old + '/media/' + pending)).status).toBe(401)
  expect((await f.get(replacement + '/media/' + pending)).status).toBe(200)
  expect((await f.get(other)).status).toBe(200)
})

it.each(['whole', 'range'] as const)('withholds technician proof and its headers when ownership changes while reading %s video', async kind => {
  let mainOwns = false
  const refresh = vi.fn(async (_id: CaseId) => {}), f = fixture(refresh), job = await f.job(1)
  refresh.mockImplementation(createMainYield(f.store, () => mainOwns ? asId<CaseId>('main') : false).refresh)
  await f.mirror(job.ticketId)
  const tech = await f.grant(job.caseId, job.ticketId), id = await f.upload(tech, 13)
  if (kind === 'range') {
    const read = f.media.readRange!.bind(f.media)
    vi.spyOn(f.media, 'readRange').mockImplementationOnce(async (...args) => { const bytes = await read(...args); mainOwns = true; return bytes })
  } else {
    const read = f.media.read.bind(f.media)
    vi.spyOn(f.media, 'read').mockImplementationOnce(async mediaId => { const bytes = await read(mediaId); mainOwns = true; return bytes })
  }
  const response = await f.get(tech + '/media/' + id, kind === 'range' ? {range:'bytes=1-3'} : undefined)
  expect(mainOwns).toBe(true)
  expectEmptyDeniedProof(response)
})

function expectEmptyDeniedProof(response: Response, status = 401) {
  expect(response.status).toBe(status)
  expect(response.body).toBeNull()
  for (const header of ['content-type','content-range','content-length','accept-ranges']) expect(response.headers.has(header)).toBe(false)
  expect(response.headers.get('cache-control')).toContain('no-store')
}

it('drops bytes and file metadata when a pending recording is retired during playback', async () => {
  const f = fixture(), job = await f.job(1)
  await f.mirror(job.ticketId)
  const tech = await f.grant(job.caseId, job.ticketId), id = await f.upload(tech, 15)
  const read = f.media.read.bind(f.media)
  vi.spyOn(f.media, 'read').mockImplementationOnce(async mediaId => {
    const bytes = await read(mediaId)
    f.store.repairs.retireMedia(id)
    return bytes
  })
  const response = await f.get(tech + '/media/' + id)
  expectEmptyDeniedProof(response, 404)
})

it('withholds reviewed proof when the staff session ends during a range read', async () => {
  const f = fixture(), job = await f.job(1)
  await f.mirror(job.ticketId)
  const tech = await f.grant(job.caseId, job.ticketId), id = await f.upload(tech, 14)
  expect((await f.post(tech + '/report', { mediaId:id, result:'not_fixed', workPerformed:'Checked the fitting',
    failureReason:'', part:'', nextAction:'' })).status).toBe(200)
  const read = f.media.readRange!.bind(f.media)
  vi.spyOn(f.media, 'readRange').mockImplementationOnce(async (...args) => {
    const bytes = await read(...args)
    f.store.tokens.revokeStaffSession(f.staff)
    return bytes
  })
  const response = await f.get(f.base(job.caseId, job.ticketId) + '/proof/' + id, { range:'bytes=1-3' })
  expectEmptyDeniedProof(response)
})

it('checks every authorized shared case for main ownership and blocks the technician as soon as another guest yields', async () => {
  const refresh = vi.fn(async (_id: CaseId) => {}), f = fixture(refresh)
  const a = await f.job(1), b = await f.job(2), c = await f.job(3)
  let mainOwns: ReservationId | undefined
  const mainId = asId<CaseId>('main-case')
  refresh.mockImplementation(createMainYield(f.store, reservation => reservation === mainOwns ? mainId : false).refresh)
  await f.merge(a.ticketId, [b.ticketId,c.ticketId])
  await f.mirror(a.ticketId)
  const tech = await f.grant(a.caseId,a.ticketId)
  refresh.mockClear()
  expect((await f.get('/api/t/invalid')).status).toBe(401)
  expect(refresh).not.toHaveBeenCalled()
  expect((await f.get(tech)).status).toBe(200)
  expect(refresh.mock.calls.map(([id]) => id).sort()).toEqual([a.caseId,b.caseId,c.caseId].sort())
  mainOwns = c.reservationId
  expect((await f.get(tech)).status).toBe(401)
  expect((await f.uploadResponse(tech,15)).status).toBe(401)
  const world = f.store.engine.world()
  expect(mainCaseFor(world.cases[c.caseId])).toBe(mainId)
  expect(world.tickets[a.ticketId]).toMatchObject({status:'closed',reports:[]})
})

it('rechecks ownership after video processing and discards its staged bytes when the main system takes the guest', async () => {
  const refresh = vi.fn(async (_id: CaseId) => {}), f = fixture(refresh), a = await f.job(1)
  let owns = false
  refresh.mockImplementation(createMainYield(f.store, () => owns ? asId<CaseId>('main') : false).refresh)
  await f.mirror(a.ticketId)
  const tech = await f.grant(a.caseId,a.ticketId)
  const put = vi.spyOn(f.media, 'put')
  vi.mocked(prepareRepairImport).mockImplementationOnce(async bytes => { owns = true; return {bytes,mime:'video/mp4',durationSeconds:2} })
  const remove = vi.spyOn(f.media,'delete')
  expect((await f.uploadResponse(tech,10)).status).toBe(409)
  expect(put).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
  expect(f.store.repairs.count({caseId:a.caseId,ticketId:a.ticketId,contractorId:contractor})).toBe(0)
  expect(f.store.engine.world().tickets[a.ticketId].reports).toEqual([])
})

it('rejects report confirmation on a durable main-owner marker even while the local ticket is still open', async () => {
  const refresh = vi.fn(async (_id: CaseId) => {}), f = fixture(refresh), a = await f.job(1)
  await f.mirror(a.ticketId)
  const tech = await f.grant(a.caseId,a.ticketId), mediaId = await f.upload(tech,11)
  refresh.mockResolvedValueOnce(undefined).mockImplementationOnce(async id => {
    await f.store.engine.submit([{ actor:pilotTicketActor, payload:{type:'facts.asserted',caseId:id,source:'lookup',
      assertions:[{key:mainCaseFact,value:'main',provenance:'system',at:f.store.engine.world().cases[id].openedAt}]} }])
  })
  const response = await f.post(tech+'/report',{mediaId,workPerformed:'Checked the tap',failureReason:'',part:'',nextAction:'',result:'fixed'})
  expect(response.status).toBe(409)
  expect((await f.get(tech)).status).toBe(401)
  expect(f.store.engine.world().tickets[a.ticketId].status).not.toBe('closed')
  expect(f.store.engine.world().tickets[a.ticketId].reports).toEqual([])
  expect(f.store.repairs.get({caseId:a.caseId,ticketId:a.ticketId,contractorId:contractor},mediaId)?.reviewed).toBe(false)
})

it('denies invented case links and merged inputs without independent work approval', async () => {
  const f = fixture(),
    a = await f.job(1),
    b = await f.job(2),
    c = await f.job(3)
  await f.mirror(a.ticketId)
  await f.merge(a.ticketId, [b.ticketId])
  const link = await f.grant(b.caseId, a.ticketId)
  await f.store.engine.submit([
    { actor: service, payload: { type: 'ticket.case_linked', ticketId: a.ticketId, caseId: c.caseId } },
  ])
  expect((await f.get(link)).status).toBe(401)
  expect((await f.post(f.base(c.caseId, a.ticketId) + '/technician-link', {})).status).toBe(404)
})

it('revokes apartment access when a ticket is relabeled as building-wide without verified communal work', async () => {
  const f = fixture(), a = await f.job(1)
  await f.mirror(a.ticketId)
  const old = await f.grant(a.caseId, a.ticketId)
  await f.store.engine.submit([{ actor: service, payload: {
    type: 'ticket.updated', ticketId: a.ticketId, changes: { scope: { level: 'building', buildingId } }, reason: 'Scope correction',
  } }])
  expect((await f.get(old)).status).toBe(401)
  expect((await f.post(f.base(a.caseId, a.ticketId) + '/technician-link', {})).status).toBe(404)
})

it('migrates legacy grants and stored evidence as apartment-only, including on repeated opens', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE pilot_repair_grants(hash BLOB PRIMARY KEY,caseId TEXT,ticketId TEXT,contractorId TEXT,expires INTEGER) WITHOUT ROWID;
    CREATE TABLE pilot_repair_uploads(mediaId TEXT PRIMARY KEY,caseId TEXT,ticketId TEXT,contractorId TEXT,sha TEXT,analysis TEXT,expires INTEGER,reviewed INTEGER,UNIQUE(caseId,ticketId,contractorId,sha));`)
    const token = 'a'.repeat(43),
      caseId = asId<CaseId>('case'),
      ticketId = asId<TicketId>('ticket'),
      mediaId = asId<MediaId>('video')
    const scope = { caseId, ticketId, contractorId: contractor }
    const analysis = {
      durationSeconds: 1,
      narration: 'no_audio',
      draft: { workPerformed: '', failureReason: '', part: '', nextAction: '', result: 'unknown' },
    } as const
    const expiry = Date.now() + 3600_000
    db.prepare('INSERT INTO pilot_repair_grants VALUES(?,?,?,?,?)').run(
      createHash('sha256').update(token).digest(),
      caseId,
      ticketId,
      contractor,
      expiry,
    )
    db.prepare('INSERT INTO pilot_repair_uploads VALUES(?,?,?,?,?,?,?,?)').run(
      mediaId,
      caseId,
      ticketId,
      contractor,
      'hash',
      JSON.stringify(analysis),
      expiry,
      1,
    )
    // Older releases allowed independent tickets to confirm identical content. Preserve their authorized history.
    const other = { ...scope, caseId: asId<CaseId>('legacy-case'), ticketId: asId<TicketId>('legacy-ticket'), contractorId: asId<ContractorId>('legacy-crew') }
    const otherMedia = asId<MediaId>('legacy-independent-media')
    db.prepare('INSERT INTO pilot_repair_uploads VALUES(?,?,?,?,?,?,?,?)').run(
      otherMedia, other.caseId, other.ticketId, other.contractorId, 'hash', JSON.stringify(analysis), expiry, 1,
    )
    const rawPending = asId<MediaId>('raw-pending-before-upgrade')
    db.prepare('INSERT INTO pilot_repair_uploads VALUES(?,?,?,?,?,?,?,?)').run(
      rawPending, caseId, ticketId, contractor, 'raw-pending-digest', JSON.stringify(analysis), expiry, 0,
    )
    for (let pass = 0; pass < 2; pass++) {
      const storage = createRepairStorage(db, { now: () => new Date() })
      expect(storage.get(scope, rawPending)).toBeUndefined()
      expect(storage.confirm(scope, rawPending)).toBe(false)
      expect(storage.unlinkedPending()).toContain(rawPending)
      const replacement = asId<MediaId>('raw-now-sanitized')
      expect(storage.stage(scope, 'raw-pending-digest', replacement, analysis, 'clean-pending-digest')?.mediaId).toBe(replacement)
      expect(storage.isPrepared(replacement)).toBe(true)
      expect(storage.isPrepared(mediaId)).toBe(false)
      storage.rememberLegacyDigest(mediaId, 'served-clean-' + pass)
      expect(storage.byHash(scope, 'served-clean-' + pass)).toMatchObject({ mediaId, reviewed:true })
      expect(() => storage.byHash(other, 'served-clean-' + pass)).toThrow(RecordingAlreadyUsed)
      expect(storage.verify(token)).toMatchObject({ ...scope, groupKey: '' })
      expect(storage.get(scope, mediaId)).toMatchObject({ ...analysis, reviewed: true })
      expect(storage.byHash(scope, 'hash')).toMatchObject({ mediaId, reviewed: true })
      expect(storage.byHash(other, 'hash')).toMatchObject({ mediaId: otherMedia, reviewed: true })
      expect(storage.get(scope, otherMedia)).toBeUndefined()
      const shared = { ...scope, groupKey: repairGroupKey([caseId, asId<CaseId>('second')]) }
      expect(storage.get(shared, mediaId)).toBeUndefined()
      expect(() => storage.byHash(shared, 'hash')).toThrow(RecordingAlreadyUsed)
      const pendingId = asId<MediaId>('pending-' + pass), sameInGroup = asId<MediaId>('group-' + pass)
      const digest = 'hash-' + pass
      storage.stage(scope, digest, pendingId, analysis)
      const alternateOriginal = 'rewrapped-' + pass
      storage.stage(shared, alternateOriginal, sameInGroup, analysis, digest)
      expect(storage.confirm(shared, pendingId)).toBe(false)
      expect(storage.confirm(scope, pendingId)).toBe(true)
      expect(storage.confirm(shared, sameInGroup)).toBe(false)
      expect(() => storage.byHash(shared, alternateOriginal)).toThrow(RecordingAlreadyUsed)
      expect(storage.get(shared, sameInGroup)?.reviewed).toBe(false)
    }
  } finally {
    db.close()
  }
})

it('omits a repair reassigned while another inbox row was being refreshed', async () => {
  let transfer: ((id:CaseId) => Promise<void>) | undefined
  const f = fixture(async id => { await transfer?.(id) })
  const a = await f.job(1), b = await f.job(2)
  for (const job of [a,b]) {
    await f.mirror(job.ticketId)
    await f.store.engine.submit([{actor:{kind:'contractor',contractorId:contractor},
      payload:{type:'ticket.accepted',ticketId:job.ticketId,contractorId:contractor}}])
  }
  const replacement = asId<ContractorId>('replacement')
  transfer = async id => {
    if (id === b.caseId) await f.store.engine.submit([{actor:{kind:'contractor',contractorId:replacement},
      payload:{type:'ticket.accepted',ticketId:a.ticketId,contractorId:replacement}}])
  }
  const at = Date.now()
  const response = await f.routes.router.request(origin + repairServicePath, {
    method:'POST', headers:{'content-type':'application/json','x-crew-proof':repairProof(crewKey,contractor,'',at)},
    body:JSON.stringify({partner:contractor,ticket:'',at}),
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({jobs:[{id:b.ticketId}]})
})
