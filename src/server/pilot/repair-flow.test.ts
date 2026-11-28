import { repairProof, repairServicePath } from '../crew/repair-bridge'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { asId, type TicketId } from '../../core/contracts/ids'
import { createPilotApp } from './app'
import { openPilotStore } from './store'

vi.mock('./repair-import', async (load) => ({
  ...await load<typeof import('./repair-import')>(),
  prepareRepairImport: vi.fn(async (bytes: Buffer) => ({ bytes, mime: 'video/mp4' as const, durationSeconds: 2 })),
}))

const visual = {status:'observed', observations:[{atSeconds:2, label:'Detached component visible'}]}

vi.mock('./repair-video', async (importOriginal) => {
  const original = await importOriginal<typeof import('./repair-video')>()
  return {
    ...original,
    processRepairVideo: vi.fn(async () => ({
      durationSeconds: 4, visual,
      narration: 'no_audio',
      draft: { workPerformed: '', failureReason: '', part: '', nextAction: '', result: 'unknown' },
    })),
  }
})

const origin = 'http://127.0.0.1:8801'
it('binds repair evidence, retries, guest updates and reviewed lessons to the authorized job across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-repair-flow-')),
    path = join(dir, 'cases.sqlite')
  const now = new Date('2026-11-28T14:00:00Z'),
    clock = { now: () => now }
  let store = openPilotStore(path, { clock })
  const crewKey = 'crew-test-bridge-key-for-local-fixture-only'
  const boot = () =>
    createPilotApp({simulateJobs:true, store, origin, loginProxyKey:crewKey, mediaDir: join(dir, 'media'), passcode: 'repair-flow-test-access' })
  let pilot = boot()
  const headers = { origin, 'content-type': 'application/json' }
  const staff = { ...headers, cookie: '', 'x-requested-with': 'backoffice' }
  const post = (url: string, data: unknown, h: Record<string, string> = headers) =>
    pilot.app.request(origin + url, { method: 'POST', headers: h, body: JSON.stringify(data) })
  const get = (url: string, h: Record<string, string> = {}) => pilot.app.request(origin + url, { headers: h })
  try {
    const login = await post('/api/pilot/login', { passcode: 'repair-flow-test-access' }, staff)
    staff.cookie = login.headers.get('set-cookie')!.split(';')[0]
    const { reservations } = (await (await get('/api/pilot/desk', staff)).json()) as {
      reservations: { id: string }[]
    }
    async function openJob() {
      const opened = (await (
        await post('/api/pilot/cases', { reservationId: reservations[0].id, language: 'en' }, staff)
      ).json()) as { caseId: string; guestUrl: string }
      const guest =
        '/api' + new URL(opened.guestUrl).pathname.replace('/' + opened.caseId, '/cases/' + opened.caseId)
      expect(
        (await post(guest + '/call/turn', { key: randomUUID(), text: 'The bed linen is dirty.' })).status,
      ).toBe(200)
      const { plan } = (await (await get(guest + '/pilot')).json()) as {
        plan: { id: string; version: number }
      }
      expect((await post(guest + '/plan-confirm', { id: plan.id, version: plan.version })).status).toBe(200)
      await pilot.bridge.sync()
      const casePath = '/api/pilot/cases/' + opened.caseId
      const { jobs } = (await (await get(casePath, staff)).json()) as {
        jobs: { id: string; canInviteTechnician: boolean }[]
      }
      expect(jobs[0].canInviteTechnician).toBe(true)
      const link = casePath + '/jobs/' + jobs[0].id + '/technician-link'
      expect((await post(link, {})).status).toBe(401)
      const invitation = await post(link, {}, staff)
      expect(invitation.status).toBe(201)
      const { technicianUrl } = (await invitation.json()) as { technicianUrl: string }
      return {
        guest,
        casePath,
        tech: '/api' + new URL(technicianUrl).pathname,
        ticketId: asId<TicketId>(jobs[0].id),
      }
    }
    const a = await openJob(),
      b = await openJob()
    const assigned = pilot.bridge.assignee(store.engine.world().tickets[a.ticketId])
    const crewRequest = (partner:string,ticket:string) => {
      const at = Date.now()
      return post(repairServicePath,{partner,ticket,at},{...headers,'x-crew-proof':repairProof(crewKey,partner,ticket,at)})
    }
    expect((await post(repairServicePath,{partner:assigned,ticket:a.ticketId,at:Date.now()})).status).toBe(403)
    expect((await crewRequest('other-partner',a.ticketId)).status).toBe(404)
    if (!store.engine.world().tickets[a.ticketId].contractorId) {
      expect((await crewRequest(assigned,a.ticketId)).status).toBe(404)
      await store.engine.submit([{actor:{kind:'contractor',contractorId:assigned},payload:{type:'ticket.accepted',ticketId:a.ticketId,contractorId:assigned}}])
    }
    expect(((await (await crewRequest(assigned,'')).json()) as {jobs:{id:string}[]}).jobs).toEqual(expect.arrayContaining([expect.objectContaining({id:a.ticketId})]))
    const crewReport = await (await crewRequest(assigned,a.ticketId)).json() as {path:string}
    expect(crewReport.path).toMatch(/^\/t\/[a-zA-Z0-9_-]+$/)
    expect((await get('/api'+crewReport.path)).status).toBe(200)
    const bytes = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex')
    const upload = (tech: string, bytes_: Uint8Array) =>
      pilot.app.request(origin + tech + '/video', {
        method: 'POST',
        headers: { origin, 'content-type': 'video/mp4' },
        body: Uint8Array.from(bytes_),
      })
    expect((await upload('/api/t/invalid', bytes)).status).toBe(401)
    expect((await get(a.tech)).status).toBe(200)
    expect((await upload(a.tech, Buffer.from('invalid'))).status).toBe(415)
    const created = await upload(a.tech, bytes)
    expect(created.status).toBe(201)
    const { mediaId } = (await created.json()) as { mediaId: string }
    expect(await (await upload(a.tech, bytes)).json()).toMatchObject({ mediaId })
    const form = {
      mediaId,
      result: 'not_fixed',
      workPerformed: 'Changed the bed linen.',
      failureReason: 'The stain remained.',
      part: '',
      nextAction: 'Inspect the fabric.',
    }
    expect((await post(b.tech + '/report', form)).status).toBe(404)
    expect((await get(b.tech + '/media/' + mediaId)).status).toBe(404)
    expect((await get(a.tech + '/media/' + mediaId, { range: 'bytes=0-3' })).status).toBe(206)
    expect(
      (await post(a.tech + '/report', form, { ...headers, origin: 'https://unrelated.example' })).status,
    ).toBe(403)
    expect((await post(a.tech + '/report', { ...form, result: 'unknown' })).status).toBe(400)
    store.close()
    store = openPilotStore(path, { clock })
    pilot = boot()
    expect(await (await get(a.tech)).json()).toMatchObject({ pending: { mediaId, visual } })
    const results = await Promise.all([post(a.tech + '/report', form), post(a.tech + '/report', form)])
    expect(results.map((r) => r.status)).toEqual([200, 200])
    expect((await post(a.tech + '/report', { ...form, result: 'fixed' })).status).toBe(409)
    now.setUTCMinutes(21)
    await pilot.bridge.sync()
    expect(store.engine.world().tickets[a.ticketId].status).toBe('open')
    const staffView = (await (await get(a.casePath, staff)).json()) as {
      jobs: { reports: { videoUrl: string }[] }[]
    }
    expect(staffView.jobs[0].reports).toMatchObject([
      { mediaId, result: 'not_fixed', workPerformed: form.workPerformed, visual },
    ])
    const proof = staffView.jobs[0].reports[0].videoUrl
    expect((await get(proof)).status).toBe(401)
    expect((await get(proof, staff)).status).toBe(200)
    const guest = await (await get(a.guest + '/pilot')).text()
    expect(guest).not.toContain(mediaId)
    expect(guest).not.toContain(visual.observations[0].label)
    expect(guest).toContain('remains open')
    const later = await openJob()
    expect(await (await get(later.tech)).json()).toMatchObject({
      lessons: [{ en: expect.stringContaining('unsuccessful') }],
    })
    const success = await upload(a.tech, Buffer.concat([bytes, Buffer.from([1])]))
    const id = ((await success.json()) as { mediaId: string }).mediaId
    expect(
      (await post(a.tech + '/report', { ...form, mediaId: id, result: 'fixed', failureReason: '' })).status,
    ).toBe(200)
    expect(store.engine.world().tickets[a.ticketId].status).toBe('done_unconfirmed')
    expect((await post(a.guest + '/resolution', { worked: true })).status).toBe(200)
    expect((await get(a.tech)).status).toBe(401)
    expect((await get(proof, staff)).status).toBe(200)
    now.setUTCDate(now.getUTCDate() + 2)
    expect((await get(later.tech)).status).toBe(401)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
