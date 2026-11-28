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
import { createUploadValidator } from '../security/upload-validator'
import { createRepairRoutes } from './repair-routes'
import { openPilotStore } from './store'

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

function fixture() {
  const store = openPilotStore(':memory:'),
    dir = mkdtempSync(join(tmpdir(), 'grouped-repair-'))
  cleanup.push(
    () => store.close(),
    () => rmSync(dir, { recursive: true, force: true }),
  )
  const media = createFsMediaStore({ dir, clock: store.clock, ids: store.ids })
  const routes = createRepairRoutes({
    store,
    origin,
    media,
    assignee: () => contractor,
    unitLabel: (c) => 'Private apartment ' + c.unitId,
    limiter: { take: () => ({ ok: true }) },
    validator: createUploadValidator({ maxUploadBytes: 1_000_000 }),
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
  const get = (url: string, headers?: Record<string, string>) => routes.router.request(origin + url, { headers })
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
  return { store, media, routes, post, get, job, base, grant, uploadResponse, upload, merge, mirror }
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

  // A pending row created before the lineage check was deployed must also be rejected at confirmation.
  const scope = {
    caseId: survivor.caseId,
    ticketId: survivor.ticketId,
    contractorId: contractor,
    groupKey: repairGroupKey(before.tickets[survivor.ticketId].caseIds),
  }
  const bytes = recording(7), digest = createHash('sha256').update(bytes).digest('hex')
  const { id: pending } = await f.media.put({
    bytes, caseId: survivor.caseId, origin: 'contractor', kind: 'video', mime: 'video/mp4', capturedLive: false,
  })
  f.store.repairs.stage(scope, digest, pending, {
    durationSeconds: 2, narration: 'no_audio',
    draft: { workPerformed: '', failureReason: '', part: '', nextAction: '', result: 'unknown' },
  })
  expect(f.store.repairs.get(scope, pending)?.reviewed).toBe(false)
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
  const independent = await f.grant(unrelated.caseId, unrelated.ticketId), otherClip = await f.upload(independent, 7)
  expect((await f.post(independent + '/report', { ...form, mediaId: otherClip })).status).toBe(200)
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
    for (let pass = 0; pass < 2; pass++) {
      const storage = createRepairStorage(db, { now: () => new Date() })
      expect(storage.verify(token)).toMatchObject({ ...scope, groupKey: '' })
      expect(storage.get(scope, mediaId)).toMatchObject({ ...analysis, reviewed: true })
      const shared = { ...scope, groupKey: repairGroupKey([caseId, asId<CaseId>('second')]) }
      expect(storage.get(shared, mediaId)).toBeUndefined()
      expect(() => storage.byHash(shared, 'hash')).toThrow(RecordingAlreadyUsed)
      const pendingId = asId<MediaId>('pending-' + pass), sameInGroup = asId<MediaId>('group-' + pass)
      const digest = 'hash-' + pass
      storage.stage(scope, digest, pendingId, analysis)
      storage.stage(shared, digest, sameInGroup, analysis)
      expect(storage.confirm(shared, pendingId)).toBe(false)
      expect(storage.confirm(scope, pendingId)).toBe(true)
      expect(storage.confirm(shared, sameInGroup)).toBe(false)
      expect(storage.get(shared, sameInGroup)?.reviewed).toBe(false)
    }
  } finally {
    db.close()
  }
})
