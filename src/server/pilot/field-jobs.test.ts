import { randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { asId, type CaseId, type TicketId } from '../../core/contracts/ids'
import { repairProof, repairServicePath } from '../crew/repair-bridge'
import { createPilotApp, type PilotConfig } from './app'
import { openPilotStore } from './store'

const origin = 'http://127.0.0.1:8801'
const crewKey = 'local-field-jobs-regression-proof-key'
const releases: (() => void)[] = []
afterEach(() => {
  for (const f of releases.splice(0)) f()
})
interface FieldJob {
  revision: number
  status: string
  assignee?: string
  queue: boolean
  candidates?: { id: string; name: string }[]
  latestReport?: string
  recordedBy?: { kind: 'staff'; staffId: string }
}
interface Job {
  id: string
  externalId: string
  ticketSource: string
  status: string
  fieldJob: FieldJob
  canInviteTechnician: boolean
}
async function desk() {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-field-jobs-')),
    db = join(dir, 'jobs.sqlite')
  let time = Date.parse('2026-11-28T14:00:00Z')
  const clock = { now: () => new Date(time) }
  let store = openPilotStore(db, { clock })
  const start = (extra: Partial<PilotConfig> = {}) =>
    createPilotApp({
      origin,
      store,
      mediaDir: dir,
      passcode: 'field-operator-test',
      loginProxyKey: crewKey,
      ...extra,
    })
  let pilot = start()
  releases.push(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const get = (path: string, headers: Record<string, string> = {}) =>
    pilot.app.request(origin + path, { headers })
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    pilot.app.request(origin + path, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  async function json<T>(response: Promise<Response> | Response) {
    const r = await response
    if (!r.ok) throw new Error(r.status + ' ' + (await r.text()))
    return r.json() as Promise<T>
  }
  const login = await post(
    '/api/pilot/login',
    { passcode: 'field-operator-test' },
    { 'x-requested-with': 'backoffice' },
  )
  const staff = { cookie: login.headers.get('set-cookie')!.split(';')[0], 'x-requested-with': 'backoffice' }
  const bookings = pilot.reference.reservations.filter(
    (r) =>
      r.status === 'in_house' &&
      Date.parse(r.checkIn) <= time &&
      Date.parse(r.checkOut) > time + 8 * 3600_000,
  )
  async function open(index = 0) {
    const { caseId, guestUrl } = await json<{ caseId: CaseId; guestUrl: string }>(
      post('/api/pilot/cases', { reservationId: bookings[index].id, language: 'en' }, staff),
    )
    const guest = '/api/g/' + new URL(guestUrl).pathname.split('/')[2] + '/cases/' + caseId
    const staffCase = '/api/pilot/cases/' + caseId
    return {
      caseId,
      guest,
      staffCase,
      booking: bookings[index],
      job: async () => (await json<{ jobs: Job[] }>(get(staffCase, staff))).jobs[0],
    }
  }
  const crew = (partner: string, ticket = '') => {
    const at = Date.now()
    return post(
      repairServicePath,
      { partner, ticket, at },
      { 'x-crew-proof': repairProof(crewKey, partner, ticket, at) },
    )
  }
  return {
    dir,
    upload: (path: string, bytes: Uint8Array<ArrayBuffer>) => pilot.app.request(origin + path, {
      method: 'POST', headers: { origin, 'content-type': 'video/mp4' }, body: bytes,
    }),
    open,
    json,
    post,
    get,
    crew,
    staff,
    step: (ms: number) => {
      time += ms
    },
    sync: () => pilot.bridge.sync(),
    world: () => store.engine.world(),
    events: (id: CaseId) => store.engine.eventsOfCase(id),
    at: (minutes: number) => new Date(time + minutes * 60_000).toISOString(),
    restart(extra?: Partial<PilotConfig>) {
      store.close()
      store = openPilotStore(db, { clock })
      pilot = start(extra)
    },
  }
}

it('runs a cleaning request through the assigned crew, a blocked visit, a retry and guest-confirmed closure', async () => {
  const f = await desk(),
    cs = await f.open(),
    other = await f.open(1)
  await f.json(f.post(cs.guest + '/call/turn', { key: randomUUID(), text: 'The bed linen is dirty.' }))
  const guest = () =>
    f.json<{
      plan?: { id: string; version: number }
      canConfirmResolution: boolean
      status: string
      messages: { text: string }[]
    }>(f.get(cs.guest + '/pilot'))
  expect(await cs.job()).toBeUndefined()
  const plan = (await guest()).plan!
  await f.json(f.post(cs.guest + '/plan-confirm', { id: plan.id, version: plan.version }))
  await f.sync()
  const job = await cs.job(),
    raw = () => f.world().tickets[asId<TicketId>(job.id)]
  expect(job).toMatchObject({
    ticketSource: 'operational',
    externalId: expect.stringMatching(/^ARB-/),
    status: 'dispatched',
    fieldJob: { queue: false },
  })
  const who = raw().contractorId!
  expect(await f.json(f.crew(who))).toMatchObject({ jobs: [{ id: job.id }] })
  expect((await f.crew('another-partner', job.id)).status).toBe(404)
  const openCrewJob = async () => '/api' + (await f.json<{ path: string }>(f.crew(who, job.id))).path
  let tech = await openCrewJob()
  const current = () =>
    f.json<{ fieldJob: FieldJob; address: string; description: string; mayEnter: boolean }>(f.get(tech))
  expect(await current()).toMatchObject({
    fieldJob: { revision: job.fieldJob.revision },
    description: expect.stringContaining('linen'),
    address: expect.any(String),
    mayEnter: false,
  })
  f.step(85 * 60000)
  await f.sync()
  expect((await cs.job()).status).toBe('dispatched')
  expect((await f.get(tech)).status).toBe(401)
  tech = await openCrewJob()
  const action = (body: unknown, id = randomUUID()) =>
    f.post(tech + '/actions', body, { 'idempotency-key': id })
  expect(
    (
      await f.post(
        other.staffCase + '/jobs/' + job.id + '/actions',
        { action: 'accepted', revision: job.fieldJob.revision },
        { ...f.staff, 'idempotency-key': randomUUID() },
      )
    ).status,
  ).toBe(404)
  const take = { action: 'accepted', revision: job.fieldJob.revision },
    key = randomUUID()
  expect(await f.json(action(take, key))).toEqual({ result: 'applied' })
  expect(await f.json(action(take, key))).toEqual({ result: 'duplicate' })
  expect((await action({ ...take, action: 'done' }, key)).status).toBe(409)
  expect((await action(take)).status).toBe(409)
  const first = (await current()).fieldJob
  expect(
    (
      await action({
        action: 'scheduled',
        revision: first.revision,
        window: { from: f.at(10), to: new Date(Date.parse(cs.booking.checkOut) + 60000).toISOString() },
      })
    ).status,
  ).toBe(409)
  expect(
    (
      await action({
        action: 'scheduled',
        revision: first.revision,
        window: { from: f.at(10), to: f.at(30) },
      })
    ).status,
  ).toBe(200)
  f.step(40 * 60000)
  await f.sync()
  expect((await cs.job()).status).toBe('scheduled')
  expect((await guest()).canConfirmResolution).toBe(false)
  tech = await openCrewJob()
  const revision = (await current()).fieldJob.revision
  expect((await action({ action: 'no_access', revision, note: 'Partner called dispatch.' })).status).toBe(200)
  expect((await cs.job()).fieldJob.latestReport).toBe('Partner called dispatch.')
  expect(JSON.stringify(await guest())).not.toContain('Partner called dispatch.')
  f.restart()
  expect((await cs.job()).externalId).toBe(job.externalId)
  expect((await current()).fieldJob.status).toBe('awaiting_follow_up')
  await f.json(
    action({
      action: 'scheduled',
      revision: (await current()).fieldJob.revision,
      window: { from: f.at(15), to: f.at(30) },
    }),
  )
  const completed = {
      action: 'done',
      revision: (await current()).fieldJob.revision,
      note: 'Replaced bed linen.',
    },
    doneKey = randomUUID()
  await f.json(action(completed, doneKey))
  expect((await guest()).canConfirmResolution).toBe(true)
  expect((await cs.job()).status).toBe('done_unconfirmed')
  expect((await f.get(cs.guest.replace(cs.caseId, other.caseId) + '/pilot')).status).toBe(404)
  await f.json(f.post(cs.guest + '/resolution', { worked: true }))
  expect((await guest()).status).toBe('resolved')
  expect((await cs.job()).status).toBe('closed')
  expect((await f.get(tech)).status).toBe(401)
  expect(await f.json(action(completed, doneKey))).toEqual({ result: 'duplicate' })
  expect((await action({ ...completed, note: 'Change the completed report' }, doneKey)).status).toBe(409)
  expect((await action(completed)).status).toBe(404)
  const accepted = f.events(cs.caseId).filter((e) => e.payload.type === 'ticket.accepted')
  expect(accepted).toHaveLength(1)
  expect(accepted[0].actor).toEqual({ kind: 'contractor', contractorId: who })
})

async function maintenance(f: Awaited<ReturnType<typeof desk>>, cs: Awaited<ReturnType<typeof f.open>>) {
  const { callId } = await f.json<{ callId: string }>(
    f.post(cs.guest + '/call/turn', {
      key: randomUUID(),
      text: 'Der Wasserhahn tropft. Ich bin extrem sauer.',
    }),
  )
  const call = '/api/staff/cases/' + cs.caseId + '/call'
  await f.json(f.post(call + '/join', { callId }, f.staff))
  await f.json(
    f.post(call + '/turn', { callId, key: randomUUID(), text: 'Bitte rufe die Haustechnik an.' }, f.staff),
  )
  const { proposal } = await f.json<{ proposal: { revision: string } }>(
    f.post(call + '/return', { callId }, f.staff),
  )
  await f.sync()
  expect(await cs.job()).toBeUndefined()
  await f.json(f.post(call + '/approve', { callId, revision: proposal.revision }, f.staff))
  await f.sync()
}

it('holds an outside maintenance assignment for staff, validates trade and territory, and preserves the recipient across a connector change', async () => {
  const f = await desk(),
    cs = await f.open()
  await maintenance(f, cs)
  const job = await cs.job(),
    path = cs.staffCase + '/jobs/' + job.id
  expect(job.status).toBe('dispatched')
  expect(job).toMatchObject({ fieldJob: { queue: true }, canInviteTechnician: false })
  expect((await f.post(path + '/technician-link', {}, f.staff)).status).toBe(404)
  expect((await f.json<{ jobs: unknown[] }>(f.crew(job.fieldJob.candidates![0].id))).jobs).toHaveLength(0)
  const assign = (contractorId: string) =>
    f.post(
      path + '/actions',
      { action: 'assign', revision: job.fieldJob.revision, contractorId },
      { ...f.staff, 'idempotency-key': randomUUID() },
    )
  expect((await assign('unqualified-staff')).status).toBe(409)
  const member = job.fieldJob.candidates![0]
  await f.json(assign(member.id))
  expect((await cs.job()).fieldJob).toMatchObject({ queue: false, assignee: member.name })
  expect((await f.json<{ jobs: { id: string }[] }>(f.crew(member.id))).jobs).toContainEqual(
    expect.objectContaining({ id: job.id }),
  )
  const tech = '/api' + (await f.json<{ path: string }>(f.crew(member.id, job.id))).path
  const connector = { name: 'partner', create: vi.fn(), update: vi.fn(), close: vi.fn() }
  f.restart({ external: { connector, webhookToken: 'operational-test-partner-webhook' }, simulateJobs: true })
  const detail = await f.json<{ fieldJob: FieldJob }>(f.get(tech))
  expect(
    (
      await f.post(
        tech + '/actions',
        { action: 'accepted', revision: detail.fieldJob.revision },
        { 'idempotency-key': randomUUID() },
      )
    ).status,
  ).toBe(200)
  const accepted = await cs.job(),
    staffReport = { action: 'needs_part', revision: accepted.fieldJob.revision, note: 'Replacement ordered.' }
  const send = (body: unknown) =>
    f.post(path + '/actions', body, { ...f.staff, 'idempotency-key': randomUUID() })
  expect((await send(staffReport)).status).toBe(409)
  expect((await cs.job()).status).toBe('accepted')
  expect((await send({ ...staffReport, confirmedByTeam: true })).status).toBe(200)
  expect((await cs.job()).fieldJob.recordedBy).toMatchObject({ kind: 'staff' })
  expect(f.events(cs.caseId).findLast((e) => e.payload.type === 'contractor.message_received')).toMatchObject(
    {
      actor: { kind: 'staff' },
      payload: { text: 'Team confirmed: needs_part' },
    },
  )
  await f.sync()
  expect(connector.create).not.toHaveBeenCalled()
  expect((await cs.job()).ticketSource).toBe('operational')
  f.restart({ simulateJobs: true })
  expect((await f.get(tech)).status).toBe(401)
})

const canPrepareVideo = ['ffmpeg', 'ffprobe'].every(bin => spawnSync(bin, ['-version'], {stdio: 'ignore'}).status === 0)
it.skipIf(!canPrepareVideo)('requires an accepted job and a reviewed video for technician completion through the job link', async () => {
  const f = await desk(), cs = await f.open()
  vi.stubEnv('DATA_DIR', f.dir)
  releases.push(() => vi.unstubAllEnvs())
  await maintenance(f, cs)
  const job = await cs.job(), member = job.fieldJob.candidates![0]
  await f.json(f.post(cs.staffCase + '/jobs/' + job.id + '/actions', {
    action: 'assign', revision: job.fieldJob.revision, contractorId: member.id,
  }, {...f.staff, 'idempotency-key': randomUUID()}))
  const tech = '/api' + (await f.json<{path: string}>(f.crew(member.id, job.id))).path
  const read = () => f.json<{canReport: boolean; fieldJob: FieldJob}>(f.get(tech))
  const current = await read()
  expect(current).toMatchObject({canReport: false, fieldJob: {requireCompletionVideo: true}})
  const bytes = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=32x32:d=0.5',
    '-c:v', 'libx264', '-threads', '1', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'])
  const video = await f.json<{mediaId: string}>(f.upload(tech + '/video', Uint8Array.from(bytes)))
  const report = {mediaId: video.mediaId, workPerformed: 'Dichtung geprüft.', failureReason: '', part: '', nextAction: '', result: 'fixed'}
  expect((await f.post(tech + '/report', report)).status).toBe(409)
  const update = (action: string, revision: number) => f.post(tech + '/actions', {action, revision}, {'idempotency-key': randomUUID()})
  await f.json(update('accepted', current.fieldJob.revision))
  const accepted = await read()
  expect(accepted.canReport).toBe(true)
  expect((await update('done', accepted.fieldJob.revision)).status).toBe(409)
  expect((await cs.job()).status).toBe('accepted')
  await f.json(f.post(tech + '/report', report))
  await f.json(f.post(tech + '/report', report))
  const reports = f.world().tickets[asId<TicketId>(job.id)].reports
  expect(reports).toHaveLength(1)
  expect(reports[0].details.proofMediaIds).toEqual([video.mediaId])
  expect((await cs.job()).status).toBe('done_unconfirmed')
}, 20_000)

it('lets the responsible team queue accept and report with the staff actor recorded', async () => {
  const f = await desk(),
    cs = await f.open()
  await maintenance(f, cs)
  const initial = await cs.job(),
    path = cs.staffCase + '/jobs/' + initial.id + '/actions'
  const send = (body: unknown, key = randomUUID()) =>
    f.post(path, body, { ...f.staff, 'idempotency-key': key })
  expect(initial.fieldJob.queue).toBe(true)
  const take = { action: 'accepted', revision: initial.fieldJob.revision },
    key = randomUUID()
  await f.json(send(take, key))
  const accepted = await cs.job()
  expect(accepted.fieldJob.recordedBy).toMatchObject({ kind: 'staff' })
  await f.json(send({ action: 'done', note: 'Confirmed on site.', revision: accepted.fieldJob.revision }))
  expect((await cs.job()).fieldJob.latestReport).toBe('Confirmed on site.')
  await f.json(f.post(cs.guest + '/resolution', { worked: true }))
  expect(await f.json(send(take, key))).toEqual({ result: 'duplicate' })
  const receipts = f
    .events(cs.caseId)
    .filter((e) => e.payload.type === 'ticket.accepted' || e.payload.type === 'ticket.work_reported')
  expect(receipts).toHaveLength(2)
  for (const e of receipts) expect(e.actor).toEqual(accepted.fieldJob.recordedBy)
})
