import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { asId, isoTime, type CaseId, type HttpDeps, type LiveInspectionService } from '@core/contracts'
import { testConfig } from '@adapters/vonage/testing'
import { createEngineWithIo } from '../engine/engine'
import { fakeIo, inHouseReservation, testDeps } from '../engine/test-support'
import { createHarness } from '../http/test-support'
import { guestVideo, guestVideoStart } from './guest-video'
import { openWhatsAppStore } from './store'
import { openVideoInvites } from './video-invites'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** Public camera HTTP boundary, real engine and both SQLite stores, with a controllable offline video provider. */
async function fixture() {
  const running = new Set<string>(),
    finishing = new Set<string>(),
    ended: string[] = []
  let serial = 0
  const create = vi.fn<LiveInspectionService['create']>(async () => {
    const id = 'room-' + ++serial
    running.add(id)
    return { sessionId: id, sessionToken: 'fixture-token-' + id, expiresAt: '2026-11-28T22:00:00Z' }
  })
  const live: LiveInspectionService = {
    create,
    hasSession: (id, includeFinishing) => running.has(id) || (!!includeFinishing && finishing.has(id)),
    end: async (id) => {
      ended.push(id)
      running.delete(id)
    },
    attach: () => false,
  }
  const test = testDeps({ live, liveFeature: true })
  const { deps, clock } = test
  const stay = inHouseReservation(deps)
  let engine = createEngineWithIo(deps, fakeIo())
  await engine.start()
  const caseId = await engine.openCase({ reservationId: stay.id, channel: 'whatsapp' })
  const http: HttpDeps = { ...createHarness().deps, directory: deps.directory, clock, engine }
  const db = openWhatsAppStore(':memory:')
  const invites = openVideoInvites(':memory:', http.config.secrets.app, () => +clock.now())
  const video = guestVideo(http, db, testConfig({ sandbox: false }), invites)
  const app = guestVideoStart(http, invites, video.valid)
  const phone = '447700900041'
  const pair = (number: string) => {
    const code = db.invite(stay.id, stay.guestId, +clock.now())
    expect(db.bind(code, number, +clock.now(), () => true, engine.world().seq)).toBe(true)
  }
  pair(phone)
  function invite(id: CaseId = caseId) {
    const url = video.invite(engine.world().cases[id], phone, randomUUID())
    if (!url) throw Error('Fixture could not issue a camera invitation')
    return new URLSearchParams(new URL(url).hash.slice(1)).get('invite')!
  }
  const start = (token: string, attempt = randomUUID()) =>
    app.request('/api/guest-video/whatsapp/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invite: token, attempt }),
    })
  const restart = async () => {
    await engine.stop()
    running.clear()
    engine = createEngineWithIo(deps, fakeIo())
    await engine.start()
    http.engine = engine
  }
  const delayCreation = () => {
    const entered = gate(),
      resume = gate()
    const original = create.getMockImplementation()!
    create.mockImplementationOnce(async (...args) => {
      entered.resolve()
      await resume.promise
      return original(...args)
    })
    return { entered: entered.promise, resume: resume.resolve }
  }
  cleanup.push(async () => {
    await engine.stop()
    invites.close()
    db.close()
  })
  return {
    caseId,
    stay,
    create,
    ended,
    running,
    finishing,
    invites,
    invite,
    start,
    pair,
    restart,
    clock,
    deps,
    delayCreation,
    engine: () => engine,
  }
}

it('keeps the active room and its original browser credentials when a guest follows a second WhatsApp invitation', async () => {
  const h = await fixture(),
    first = h.invite(),
    attempt = randomUUID()
  const opened = await h.start(first, attempt)
  expect(opened.status).toBe(200)
  const credentials = await opened.json()
  const second = await h.start(h.invite())
  expect(second.status).toBe(409)
  expect(await second.json()).toEqual({ ok: false })
  expect(await (await h.start(first, attempt)).json()).toEqual(credentials)
  expect(h.create).toHaveBeenCalledTimes(1)
  expect(h.ended).toEqual([])
  expect([...h.running]).toEqual(['room-1'])
})

it('lets the original tab retry a slow start and refuses to replay credentials once the room has ended', async () => {
  const h = await fixture(),
    invite = h.invite(),
    attempt = randomUUID()
  const slow = h.delayCreation()
  const first = h.start(invite, attempt)
  await slow.entered
  const same = await h.start(invite, attempt)
  const other = await h.start(invite)
  slow.resume()
  expect(same.status).toBe(503)
  expect(other.status).toBe(403)
  const response = await first
  expect(response.status).toBe(200)
  expect(await (await h.start(invite, attempt)).json()).toEqual(await response.json())
  h.running.delete('room-1')
  const afterEnd = await h.start(invite, attempt)
  expect(afterEnd.status).toBe(409)
  expect(await afterEnd.json()).toEqual({ ok: false })
  expect(h.create).toHaveBeenCalledTimes(1)
})

it('refuses the old session replay after runtime restart but accepts a fresh WhatsApp invitation despite the orphaned ledger entry', async () => {
  const h = await fixture(),
    old = h.invite(),
    attempt = randomUUID()
  expect((await h.start(old, attempt)).status).toBe(200)
  await h.restart()
  expect(h.engine().world().cases[h.caseId].liveSession).toMatchObject({
    status: 'started',
    sessionId: 'room-1',
  })
  expect((await h.start(old, attempt)).status).toBe(409)
  const fresh = await h.start(h.invite())
  expect(fresh.status).toBe(200)
  expect(await fresh.json()).toEqual({ ok: true, sessionToken: 'fixture-token-room-2' })
  expect(h.ended).toEqual([])
  expect([...h.running]).toEqual(['room-2'])
  expect(h.engine().world().cases[h.caseId].liveSession).toMatchObject({
    status: 'started',
    sessionId: 'room-2',
  })
})

it.each(['handset', 'booking'] as const)(
  'revokes the just-created room when the %s changes while the provider is opening it',
  async (change) => {
    const h = await fixture()
    const unaffected = await h.engine().openCase({ reservationId: h.stay.id, channel: 'web' })
    await h.engine().startLiveSession({ caseId: unaffected })
    const pending = h.delayCreation()
    const token = h.invite(),
      attempt = randomUUID(),
      response = h.start(token, attempt)
    await pending.entered
    if (change === 'handset') h.pair('447700900042')
    else
      h.deps.directory.applyEvent({
        id: asId('fixture-checkout'),
        seq: h.engine().world().seq + 1,
        at: isoTime(h.clock.now()),
        actor: { kind: 'system', component: 'fixture-pms' },
        payload: { type: 'stay.changed', reservationId: h.stay.id, change: 'departed' },
      })
    pending.resume()
    const result = await response
    expect(result.status).toBe(403)
    expect(await result.json()).toEqual({ ok: false })
    expect(h.ended).toEqual(['room-2'])
    expect([...h.running]).toEqual(['room-1'])
    expect(h.engine().world().cases[h.caseId].liveSession?.status).not.toBe('started')
    expect((await h.start(token, attempt)).status).toBe(403)
  },
)

it('releases the new room when its WhatsApp invitation expires while the provider is creating it', async () => {
  const h = await fixture(),
    pending = h.delayCreation(),
    invite = h.invite()
  h.clock.set(new Date(+h.clock.now() + 15 * 60_000 - 1000))
  const response = h.start(invite)
  await pending.entered
  h.clock.set(new Date(+h.clock.now() + 1001))
  pending.resume()
  const result = await response
  expect(result.status).toBe(403)
  expect(await result.json()).toEqual({ ok: false })
  expect([...h.running]).toEqual([])
  expect(h.engine().world().cases[h.caseId].liveSession?.status).not.toBe('started')
})

it('withholds credentials and releases the new room when its session-start event cannot be persisted', async () => {
  const h = await fixture(),
    append = h.deps.store.append.bind(h.deps.store)
  vi.spyOn(h.deps.store, 'append').mockImplementation(async (events, at) => {
    if (events.some((e) => e.payload.type === 'live.session_started')) throw Error('fixture write failure')
    return append(events, at)
  })
  const response = await h.start(h.invite())
  expect(response.status).toBeGreaterThanOrEqual(400)
  expect(await response.json()).toEqual({ ok: false })
  expect([...h.running]).toEqual([])
  expect(h.engine().world().cases[h.caseId].liveSession?.status).not.toBe('started')
})

it.each(['refused', 'failed'] as const)(
  'closes only the just-started room and persists its terminal state when saving the browser receipt is %s',
  async (failure) => {
    const h = await fixture()
    const other = await h.engine().openCase({ reservationId: h.stay.id, channel: 'web' })
    await h.engine().startLiveSession({ caseId: other })
    const settle = vi.spyOn(h.invites, 'settle').mockImplementationOnce(() => {
      expect(h.engine().world().cases[h.caseId].liveSession).toMatchObject({
        status: 'started',
        sessionId: 'room-2',
      })
      if (failure === 'failed') throw new Error('fixture receipt storage unavailable')
      return false
    })
    const token = h.invite(),
      attempt = randomUUID()
    const response = await h.start(token, attempt)
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(await response.json()).toEqual({ ok: false })
    expect(settle).toHaveBeenCalledTimes(1)
    expect(h.engine().world().cases[h.caseId].liveSession).toMatchObject({
      status: 'completed',
      sessionId: 'room-2',
      endReason: 'error',
    })
    expect(h.ended).toEqual(['room-2'])
    expect([...h.running]).toEqual(['room-1'])
    expect((await h.start(token, attempt)).status).toBeGreaterThanOrEqual(400)
    expect(h.create).toHaveBeenCalledTimes(2)
  },
)

it('checks invitation lifetime only at admission and continues checking the booked guest during the camera session', async () => {
  const h = await fixture()
  expect((await h.start(h.invite())).status).toBe(200)
  const active = h.create.mock.calls[0][1]?.active
  expect(active?.()).toBe(true)
  h.clock.set(new Date(+h.clock.now() + 16 * 60_000))
  expect(active?.()).toBe(true)
  h.pair('447700900043')
  expect(active?.()).toBe(false)
})

it('leaves the current room untouched when an ordinary replacement attempt loses authorization', async () => {
  const h = await fixture()
  expect((await h.start(h.invite())).status).toBe(200)
  const denied = await h.engine().startLiveSession({ caseId: h.caseId, authorized: () => false })
  expect(denied).toEqual({ ok: false, reason: 'not_available' })
  expect(h.ended).toEqual([])
  expect([...h.running]).toEqual(['room-1'])
})

it('withholds a replay and waits for the previous room’s outstanding report before granting a new invitation', async () => {
  const h = await fixture(),
    old = h.invite(),
    attempt = randomUUID()
  expect((await h.start(old, attempt)).status).toBe(200)
  h.running.delete('room-1')
  h.finishing.add('room-1')
  expect((await h.start(old, attempt)).status).toBe(409)
  expect((await h.start(h.invite())).status).toBe(409)
  await h.engine().submit([
    {
      actor: { kind: 'agent', component: 'live' },
      payload: {
        type: 'live.session_completed',
        caseId: h.caseId,
        sessionId: 'room-1',
        endReason: 'guest_ended',
        summary: [],
        stillIds: [],
        clipIds: [],
        missingEvidence: [],
      },
    },
  ])
  h.finishing.delete('room-1')
  expect((await h.start(h.invite())).status).toBe(200)
  expect(h.ended).toEqual([])
  expect([...h.running]).toEqual(['room-2'])
})

it('releases a room and withholds credentials when the invitation store closes during start', async () => {
  const h = await fixture()
  const invite = h.invite()
  const pending = h.delayCreation()
  const response = h.start(invite)
  await pending.entered
  h.invites.close()
  pending.resume()
  expect((await response).status).toBe(403)
  expect(h.running.size).toBe(0)
  expect(h.ended).toEqual(['room-1'])
  expect((await h.start(invite)).status).toBe(403)
})
