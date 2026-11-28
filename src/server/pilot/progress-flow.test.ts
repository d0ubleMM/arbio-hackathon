import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createPilotApp } from './app'
import { openPilotStore } from './store'

const origin = 'http://127.0.0.1:8801'
const twoHours = 2 * 60 * 60 * 1000
const textMessage = z.object({ id: z.string(), at: z.string(), text: z.string() })
const source = z.object({ label: z.string(), value: z.string() })
const guestDetails = z.object({ status: z.string(), canConfirmResolution: z.boolean(), messages: z.array(textMessage) })
const staffDetails = z.object({ transcript: z.array(textMessage), jobs: z.array(z.object({ status: z.string() })) })
const guestCall = z.object({ phase: z.literal('waiting'), callId: z.string() })
const liveCall = z.object({ phase: z.literal('staff'), copilot: z.object({ listening: z.literal(true), sources: z.array(source) }) })
const pendingPlan = z.object({ proposal: z.object({ status: z.literal('review'), revision: z.string() }) })

it('hands an internal call back to the agent, posts timed and immediate updates, and reuses only the confirmed result for the same apartment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-progress-flow-'))
  const start = Date.parse('2026-11-28T12:00:00Z')
  let now = start
  const store = openPilotStore(join(dir, 'pilot.sqlite'), { clock: { now: () => new Date(now) } })
  const externalId = 'external-maintenance-14'
  const webhookToken = 'integration-test-partner-token'
  const connector = {
    name: 'fixture-partner',
    create: vi.fn(async () => ({ externalId })),
    update: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }
  try {
    const pilot = createPilotApp({simulateJobs:true,
      origin, store, mediaDir: join(dir, 'media'), passcode: 'local-test-operator',
      external: { connector, webhookToken },
    })
    const get = (path: string, headers: Record<string, string> = {}) => pilot.app.request(origin + path, { headers })
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => pilot.app.request(origin + path, {
      method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body),
    })
    async function json(response: Response | Promise<Response>, expectedStatus = 200): Promise<unknown> {
      const result = await response
      expect(result.status).toBe(expectedStatus)
      return result.json()
    }
    const login = await post('/api/pilot/login', { passcode: 'local-test-operator' }, { 'x-requested-with': 'backoffice' })
    expect(login.status).toBe(200)
    const staff = { cookie: login.headers.get('set-cookie')!.split(';')[0], 'x-requested-with': 'backoffice' }
    const { reservations } = z.object({
      reservations: z.array(z.object({ id: z.string(), unitLabel: z.string(), buildingLabel: z.string() })),
    }).parse(await json(get('/api/pilot/desk', staff)))
    const first = reservations[0]
    const same = reservations.find(r => r.id !== first.id && r.unitLabel === first.unitLabel && r.buildingLabel === first.buildingLabel)
    const other = reservations.find(r => r.unitLabel !== first.unitLabel)
    expect(same).toBeDefined()
    expect(other).toBeDefined()

    async function openCall(reservationId: string, report: string) {
      const opened = await json(post('/api/pilot/cases', { reservationId, language: 'en' }, staff), 201)
      const { caseId, guestUrl } = z.object({ caseId: z.string(), guestUrl: z.string() }).parse(opened)
      const token = new URL(guestUrl).pathname.split('/')[2]
      const guestPath = '/api/g/' + token + '/cases/' + caseId
      const callPath = '/api/staff/cases/' + caseId + '/call'
      const { callId } = guestCall.parse(await json(post(guestPath + '/call/turn', { text: report, key: randomUUID() })))
      const joined = liveCall.parse(await json(post(callPath + '/join', { callId }, staff)))
      return { caseId, guestPath, callPath, callId, sources: joined.copilot.sources }
    }

    const topic = 'The bathroom tap is dripping. I am extremely upset.'
    const marker = 'blue suitcase'
    const original = await openCall(first.id, topic + ' My ' + marker + ' is next to the sink.')
    const guestView = async () => guestDetails.parse(await json(get(original.guestPath + '/pilot')))
    const teamView = async () => staffDetails.parse(await json(get('/api/pilot/cases/' + original.caseId, staff)))
    const webhook = (receiptId: string, status: string) => json(post('/api/pilot/integrations/jobs',
      { externalId, receiptId, status }, { authorization: 'Bearer ' + webhookToken }))

    await json(post(original.callPath + '/turn', { key: randomUUID(), callId: original.callId, text: 'Please send maintenance.' }, staff))
    const { proposal } = pendingPlan.parse(await json(post(original.callPath + '/return', { callId: original.callId }, staff)))
    await pilot.bridge.sync()
    expect(connector.create).not.toHaveBeenCalled()
    await json(post(original.callPath + '/approve', { callId: original.callId, revision: proposal.revision }, staff))
    await pilot.bridge.sync()
    expect(connector.create).toHaveBeenCalledOnce()
    const dispatched = await guestView()
    expect(dispatched.messages.at(-1)?.text).toContain('new job in the ticket system')

    now = start + twoHours - 1
    await pilot.bridge.sync()
    expect((await guestView()).messages).toEqual(dispatched.messages)
    now++
    await pilot.bridge.sync()
    const atTwoHours = (await guestView()).messages
    expect(atTwoHours).toHaveLength(dispatched.messages.length + 1)
    expect(atTwoHours.at(-1)).toMatchObject({ at: new Date(now).toISOString(), text: expect.stringMatching(/maintenance.*waiting/is) })
    expect((await teamView()).transcript.at(-1)).toEqual(atTwoHours.at(-1))

    now += 60_000
    const reportedAt = now
    expect(await webhook('part-request', 'needs_part')).toEqual({ result: 'applied' })
    const withPart = (await guestView()).messages
    expect(withPart).toHaveLength(atTwoHours.length + 1)
    expect(withPart.at(-1)).toMatchObject({ at: new Date(now).toISOString(), text: expect.stringContaining('replacement part') })
    expect((await teamView()).transcript.at(-1)).toEqual(withPart.at(-1))
    expect(await webhook('part-request', 'needs_part')).toEqual({ result: 'duplicate' })
    now = reportedAt + twoHours - 1
    await pilot.bridge.sync()
    expect((await guestView()).messages).toEqual(withPart)
    now++
    await pilot.bridge.sync()
    expect((await guestView()).messages.at(-1)).toMatchObject({
      at: new Date(now).toISOString(), text: expect.stringMatching(/replacement part.*waiting/is),
    })

    expect(await webhook('work-finished', 'done')).toEqual({ result: 'applied' })
    expect((await guestView()).canConfirmResolution).toBe(true)
    const resolved = guestDetails.parse(await json(post(original.guestPath + '/resolution', { worked: true })))
    expect(resolved.status).toBe('resolved')
    await pilot.bridge.sync()
    expect(connector.close).toHaveBeenCalledOnce()
    expect((await teamView()).jobs).toEqual([{ status: 'closed' }])

    const next = await openCall(same!.id, topic)
    const previousLabel = 'Previous case in this apartment'
    expect(next.sources.find(s => s.label === previousLabel)).toMatchObject({
      value: expect.stringMatching(/Maintenance.*guest confirmed/i),
    })
    const otherApartment = await openCall(other!.id, topic)
    expect(otherApartment.sources.some(s => s.label === previousLabel)).toBe(false)
    const differentIssue = await openCall(same!.id, 'The Wi-Fi keeps dropping. I am extremely upset.')
    expect(differentIssue.sources.some(s => s.label === previousLabel)).toBe(false)
    for (const visible of [
      next.sources, await json(get(next.guestPath + '/pilot')), await json(get(next.guestPath + '/call')),
    ]) {
      const serialized = JSON.stringify(visible)
      expect(serialized).not.toContain(marker)
      expect(serialized).not.toContain(externalId)
      expect(serialized).not.toContain(original.caseId)
    }
    const nextGuest = JSON.stringify(await json(get(next.guestPath + '/pilot')))
    expect(nextGuest).not.toContain(previousLabel)
    expect(nextGuest).not.toContain('replacement part')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
