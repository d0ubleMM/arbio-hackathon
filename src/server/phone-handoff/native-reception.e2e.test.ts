import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { getRequestListener } from '@hono/node-server'
import { afterEach, expect, it, vi } from 'vitest'
import type { CaseId, LiveInspectionService, LiveSessionId, LiveSocket } from '@core/contracts'
import { signedWebhookFixture, TEST_SIGNATURE_SECRET } from '@adapters/vonage/testing'
import { encodeWav } from '@adapters/gradium/audio'
import type { RoomAudioEndpoint } from '../../../live/src/room-socket.ts'
import { createEngineWithIo } from '../engine/engine'
import { fakeCore, fakeIo, inHouseReservation, testDeps } from '../engine/test-support'
import { createApp } from '../http/app'
import { createHarness, PASSCODE } from '../http/test-support'
import { guardUpgrades } from '../http/upgrade-guard'
import { createCasePhoneHandoff } from './index'
import { attachNativeMedia, NATIVE_MEDIA_PATH } from './native-media'
import { AUDIO_TYPE } from './audio-relay'

type Peer = Parameters<RoomAudioEndpoint['acceptAudioSocket']>[1]
const ProviderSocket = createRequire(new URL('../../../live/package.json', import.meta.url))('ws') as new (
  url: string,
  options: { headers: { authorization: string } },
) => Peer
type Action = {
  action: string
  text?: string
  eventUrl?: string[]
  payload?: { ref: string; step: string }
  endpoint?: { type: string; uri: string; authorization: { type: string; value: string } }[]
}
const origin = 'https://native-guest.fixture.invalid'
const guest = '447700900171',
  desk = '447700900172'
const native = {
  origin,
  number: desk,
  apiKey: 'a1b2c3d',
  signature: TEST_SIGNATURE_SECRET,
  applicationId: randomUUID(),
  endpoint: { type: 'app' as const, user: 'fixture-reception' },
}
const offered = 'I will send the cleaning team.'
const accepted = 'Yes, please.'
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
function pcm(samples: number, amplitude: number) {
  const bytes = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) bytes.writeInt16LE(amplitude, i * 2)
  return bytes
}
async function ok<T>(request: Promise<Response>) {
  const response = await request,
    raw = await response.text()
  expect(response.ok, String(response.status) + ' ' + raw.slice(0, 200)).toBe(true)
  return (raw ? JSON.parse(raw) : undefined) as T
}
function action(actions: Action[], name: string) {
  const found = actions.find((a) => a.action === name)
  if (!found) throw Error('Fixture expected NCCO action ' + name)
  return found
}
async function fixture() {
  const h = createHarness({ env: { PUBLIC_BASE_URL: origin } })
  let caseId!: CaseId
  let aiSocket: LiveSocket | undefined
  const heard: Uint8Array[] = []
  const token = randomUUID(),
    liveId: LiveSessionId = 'native-fixture-inspection'
  const create = vi.fn<LiveInspectionService['create']>(async () => ({
    sessionId: liveId,
    sessionToken: token,
    expiresAt: new Date(h.clock.now().valueOf() + 60_000).toISOString(),
  }))
  const live: LiveInspectionService = {
    create,
    attach(key, socket) {
      if (key !== token || aiSocket) return false
      aiSocket = socket
      socket.onMessage((message) => {
        if (message instanceof Uint8Array) heard.push(Uint8Array.from(message))
        else if (message.type === 'hello') {
          expect(message.consent).toMatchObject({ geminiLive: true, recording: false })
          expect(message.capabilities).toMatchObject({ microphone: true, camera: false })
          socket.send({ type: 'audio_format', encoding: 'pcm16', sampleRate: 24000, channels: 1 })
        }
      })
      socket.onClose(() => {
        aiSocket = undefined
      })
      return true
    },
    async end(id, reason) {
      expect(id).toBe(liveId)
      const at = h.clock.now().toISOString()
      await engine.completeLiveSession({
        caseRef: caseId,
        sessionId: id,
        startedAt: at,
        endedAt: at,
        endReason: reason,
        summary: [],
        transcript: [],
        stills: [],
        clips: [],
        facts: [],
        selfHelp: [],
        missingEvidence: [],
      })
    },
  }
  const core = fakeCore({
    absorbLiveResult: (_world, id, result) => [
      {
        actor: { kind: 'agent', component: 'live' },
        payload: {
          type: 'live.session_completed',
          caseId: id,
          sessionId: result.sessionId,
          endReason: result.endReason,
          summary: [],
          stillIds: [],
          clipIds: [],
          missingEvidence: [],
        },
      },
    ],
  })
  const { deps: engineDeps } = testDeps({ live, core, liveFeature: true })
  h.clock.set(engineDeps.clock.now().toISOString())
  const engine = createEngineWithIo({ ...engineDeps, clock: h.clock }, fakeIo())
  await engine.start()
  cleanup.push(() => engine.stop())
  const deps = {
    ...h.deps,
    engine,
    directory: engineDeps.directory,
    ids: engineDeps.ids,
    redactor: engineDeps.security.redactor,
  }
  caseId = await engine.openCase({
    reservationId: inHouseReservation(engineDeps).id,
    channel: 'whatsapp',
    language: 'en',
  })
  const transcribe = vi.fn(async (bytes: Uint8Array, mime: string) => {
    const wav = Buffer.from(bytes)
    expect(mime).toBe('audio/wav')
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.readUInt32LE(24)).toBe(24000)
    // Distinct local voice fixtures identify the staff offer and the guest's spoken reply.
    return wav.readInt16LE(44) === 7000 ? offered : accepted
  })
  const carrier = {
    dialGuest: vi.fn(async () => {
      throw Error('unexpected carrier call')
    }),
    transcript: vi.fn(async () => {
      throw Error('unexpected recording')
    }),
    hangup: vi.fn(async () => {}),
  }
  const phone = createCasePhoneHandoff({
    deps,
    directory: ':memory:',
    operatorFiling: false, // Exercise the optional automatic filing policy for native calls.
    nativeCalling: native,
    nativeLive: live,
    provider: carrier,
    resolveSender: (id) => (id === caseId ? guest : undefined),
    resolveWhatsAppCase: (number) => (number === guest ? engine.world().cases[caseId] : undefined),
    transcribe,
  })
  cleanup.push(() => phone.close())
  const app = createApp({
    ...deps,
    mount: [
      { path: '/api/phone', app: phone.app },
      { path: '/api/staff/cases/:id/phone', app: phone.app },
    ],
  })
  const server = createServer(getRequestListener(app.fetch))
  const guard = guardUpgrades(server, {
    paths: [NATIVE_MEDIA_PATH],
    rateLimiter: deps.rateLimiter,
    logger: deps.logger,
  })
  const ws = attachNativeMedia(guard, phone.nativeReception!.authorize)
  const clients = new Set<Peer>()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  cleanup.push(async () => {
    for (const c of clients) c.terminate()
    for (const c of ws.clients) c.terminate()
    await new Promise<void>((resolve) => ws.close(() => resolve()))
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const url = (path: string) => base + new URL(path, origin).pathname + new URL(path, origin).search
  const signed = (path: string, data: unknown) =>
    fetch(
      url(path),
      signedWebhookFixture(data, {
        issuedAt: h.clock.now(),
        claims: { application_id: native.applicationId, jti: randomUUID() },
      }),
    )
  const staffPath = '/api/staff/cases/' + caseId + '/phone/browser'
  const login = await fetch(base + '/api/staff/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'backoffice' },
    body: JSON.stringify({ passcode: PASSCODE }),
  })
  expect(login.status).toBe(200)
  const cookie = login.headers.get('set-cookie')!.split(';')[0]
  const auth = { cookie, origin, 'x-requested-with': 'backoffice' }
  const staff = (path: string, body?: unknown) =>
    fetch(
      base + (path ? staffPath + path : staffPath.slice(0, -'/browser'.length)),
      body === undefined
        ? { headers: auth }
        : {
            method: 'POST',
            headers: { ...auth, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          },
    )
  const leg = {
    uuid: randomUUID(),
    conversation_uuid: 'CON-' + randomUUID(),
    from: guest,
    to: desk,
    endpoint_type: 'whatsapp',
    direction: 'inbound',
  }
  function socket(actions: Action[]) {
    const endpoint = action(actions, 'connect').endpoint!
    expect(endpoint).toHaveLength(1)
    expect(endpoint[0]).toMatchObject({ type: 'websocket', authorization: { type: 'custom' } })
    const wire = new URL(endpoint[0].uri)
    expect(wire.origin).toBe(origin.replace('https:', 'wss:'))
    expect(wire.pathname).toBe(NATIVE_MEDIA_PATH)
    expect(wire.search).toBe('')
    const c = new ProviderSocket(base.replace('http:', 'ws:') + wire.pathname, {
      headers: { authorization: endpoint[0].authorization.value },
    })
    clients.add(c)
    c.on('error', () => {})
    return c
  }
  async function connect(actions: Action[]) {
    const c = socket(actions)
    await once(c, 'open')
    c.send(JSON.stringify({ event: 'websocket:connected', 'content-type': 'audio/l16;rate=16000' }))
    return c
  }
  const input = (actions: Action[], digit: string) =>
    signed(action(actions, 'input').eventUrl![0], { ...leg, dtmf: { digits: digit, timed_out: false } })
  const events = () => engine.eventsOfCase(caseId).map((e) => e.payload)
  return {
    base,
    leg,
    create,
    heard,
    carrier,
    events,
    staff,
    staffPath,
    auth,
    signed,
    input,
    socket,
    connect,
    handset(socket: Peer) {
      const active = [...ws.clients].filter((client) => client.readyState === client.OPEN)
      expect(active).toHaveLength(1)
      return streamingHandset(socket, active[0]!)
    },
    transcribe,
    ai: () => aiSocket!,
    call: () => ok<Action[]>(signed('/api/phone/answer', leg)),
  }
}

async function joinReception(f: Awaited<ReturnType<typeof fixture>>) {
  const staffSnapshot = () => ok<{ callId: string; audio: { consentRevision?: string } }>(f.staff('/call'))
  await vi.waitFor(async () =>
    expect(await ok(f.staff(''))).toMatchObject({ state: 'waiting', guestConsent: true, notes: false }),
  )
  await ok(f.staff('/consent', { transcription: true }))
  const { callId } = await staffSnapshot()
  expect(callId).toBeTruthy()
  expect(
    (
      await fetch(f.base + f.staffPath + '/call/join', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'backoffice' },
        body: JSON.stringify({ callId }),
      })
    ).status,
  ).toBe(401)
  await ok(f.staff('/call/join', { callId }))
  const connection = randomUUID()
  let cursor = 0,
    seq = 0,
    stream = ''
  const inboundFromGuest: Buffer[] = []
  async function exchange(flushed = false, outgoing = Buffer.alloc(0)): Promise<void> {
    const r = await fetch(f.base + f.staffPath + '/call/audio' + (flushed ? '?flushed=1' : ''), {
      method: 'POST',
      headers: {
        ...f.auth,
        'content-type': AUDIO_TYPE,
        'x-call-id': callId,
        'x-audio-connection': connection,
        'x-audio-sequence': String(++seq),
        'x-audio-cursor': String(cursor),
        'x-audio-stream': stream,
      },
      body: outgoing,
    })
    if (r.headers.get('x-audio-finish') === '1' && !flushed) {
      await r.arrayBuffer()
      return exchange(true)
    }
    expect(r.ok, 'staff audio HTTP ' + r.status).toBe(true)
    const next = r.headers.get('x-audio-stream') ?? ''
    if (next !== stream) cursor = 0
    stream = next
    const high = Number(r.headers.get('x-audio-cursor')) || 0
    const bytes = Buffer.from(await r.arrayBuffer())
    if (high > cursor && bytes.length) inboundFromGuest.push(bytes)
    cursor = Math.max(cursor, high)
  }
  await vi.waitFor(async () => {
    await exchange()
    expect(stream).toBeTruthy()
  })
  await sleep(120)
  const revision = (await staffSnapshot()).audio.consentRevision
  expect(revision).toBeTruthy()
  return { callId, revision, exchange, inboundFromGuest }
}

interface HandsetSegment {
  from: number
  until: number
  amplitude: number
  resolve: () => void
  reject: (reason: Error) => void
}

/** This scenario specifies an uninterrupted carrier stream. Advance the fixture's media clock
 * on actual binary delivery, before the gateway reads the packet. Host scheduling controls
 * test duration; the simulated utterance, silence and capture windows follow the sample count. */
function streamingHandset(socket: Peer, gateway: Peer) {
  const frameMs = 20,
    samplesPerFrame = 320
  const wallBase = Date.now(),
    monotonicBase = performance.now()
  let receivedFrames = 0,
    sentFrames = 0
  let segment: HandsetSegment | undefined
  const wall = vi.spyOn(Date, 'now').mockImplementation(() => wallBase + receivedFrames * frameMs)
  const monotonic = vi
    .spyOn(performance, 'now')
    .mockImplementation(() => monotonicBase + receivedFrames * frameMs)
  const observed = (bytes: Buffer, binary: boolean) => {
    if (!binary) return
    receivedFrames += bytes.byteLength / (samplesPerFrame * 2)
    if (segment && receivedFrames >= segment.until) {
      segment.resolve()
      segment = undefined
    }
  }
  gateway.prependListener('message', observed)
  const microphone = setInterval(() => {
    if (socket.readyState !== socket.OPEN || sentFrames - receivedFrames >= 4) return
    const frames = []
    for (let i = 0; i < 2; i++) {
      const amplitude =
        segment && sentFrames >= segment.from && sentFrames < segment.until ? segment.amplitude : 0
      frames.push(pcm(samplesPerFrame, amplitude))
      sentFrames++
    }
    socket.send(Buffer.concat(frames))
  }, 45) // Two complete 20ms frames per packet; no unbounded queue if the reader is paused.
  let closed = false
  const stop = () => {
    if (closed) return
    closed = true
    clearInterval(microphone)
    segment?.reject(new Error('Handset disconnected before the expected fixture audio arrived'))
    segment = undefined
    gateway.removeListener('message', observed)
    wall.mockRestore()
    monotonic.mockRestore()
  }
  socket.once('close', stop)
  cleanup.push(async () => {
    stop()
  })
  return (duration: number, amplitude = 0) => {
    if (segment || closed) throw Error('The test handset is busy or disconnected')
    return new Promise<void>((resolve, reject) => {
      segment = {
        from: sentFrames,
        until: sentFrames + Math.ceil(duration / frameMs),
        amplitude,
        resolve,
        reject,
      }
    })
  }
}

async function postStaffOffer(
  f: Awaited<ReturnType<typeof fixture>>,
  seat: Awaited<ReturnType<typeof joinReception>>,
  handset: ReturnType<typeof streamingHandset>,
) {
  const from = Date.now()
  for (let i = 0; i < 5; i++) {
    await handset(40)
    await seat.exchange(false, pcm(960, 7000).swap16())
  }
  const until = Date.now()
  const turn = await fetch(f.base + f.staffPath + '/call/turn', {
    method: 'POST',
    headers: {
      ...f.auth,
      'content-type': 'audio/wav',
      'x-call-id': seat.callId,
      'x-turn-id': randomUUID(),
      'x-transcription-revision': seat.revision!,
      'x-turn-capture-from': String(from),
      'x-turn-capture-until': String(until),
    },
    body: Buffer.from(encodeWav(pcm(4800, 7000), 24000)),
  })
  expect(turn.ok, await turn.text()).toBe(true)
}

it.each(['user', 'platform', 'user after media loss'] as const)(
  'hands a signed WhatsApp call to reception and checks filing against a %s disconnect',
  async (disconnectedBy) => {
    const f = await fixture(),
      welcome = await f.call()
    expect(welcome.map((a) => a.action)).toEqual(['talk', 'input'])
    expect(f.create).not.toHaveBeenCalled()
    expect(
      (
        await fetch(f.base + '/api/phone/answer', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(f.leg),
        })
      ).status,
    ).toBe(401)
    const agent = await ok<Action[]>(f.input(welcome, '1'))
    expect(f.create).not.toHaveBeenCalled()
    const ai = await f.connect(agent)
    await vi.waitFor(() => expect(f.ai()).toBeDefined())
    expect(f.create).toHaveBeenCalledTimes(1)
    expect(f.create.mock.calls[0][1]).toMatchObject({ audioOnly: true })
    expect(await ok(f.staff(''))).toMatchObject({whatsAppCall:{state:'connected',agentReception:true}})
    ai.send(pcm(320, 1200))
    await vi.waitFor(() => expect(f.heard).toHaveLength(1))
    expect(Buffer.from(f.heard[0])).toEqual(pcm(320, 1200))
    const played = once(ai, 'message')
    f.ai().send(pcm(480, 2300))
    const [heard, binary] = await played
    expect(binary).toBe(true)
    expect(heard).toEqual(pcm(320, 2300))
    const stale = f.socket(agent),
      [req, res] = await once(stale, 'unexpected-response')
    expect(res.statusCode).toBe(401)
    res.resume()
    req.destroy()
    const transferred = once(ai, 'close')
    f.ai().send({
      type: 'caption',
      final: true,
      speaker: 'guest',
      text: 'There is water near the outlet on the bathroom floor. I have stepped out and need urgent help.',
    })
    await transferred
    const notify = action(agent, 'notify')
    const notice = { payload: notify.payload, conversation_uuid: f.leg.conversation_uuid, uuid: f.leg.uuid }
    await vi.waitFor(() => expect(f.events()).toContainEqual(expect.objectContaining({type:'case.handed_over',reason:'safety'})))
    const team = await ok<Action[]>(f.signed(notify.eventUrl![0], notice))
    expect(team.map(a=>a.action)).not.toContain('input')
    expect(team[0].text).toMatch(/allow notes/i)
    expect(f.transcribe).not.toHaveBeenCalled()
    const staffMedia = await f.connect(team)
    staffMedia.send(JSON.stringify({event:'websocket:dtmf',digit:'1',duration:180}))
    const handset = f.handset(staffMedia)
    const seat = await joinReception(f)
    const { exchange } = seat
    await postStaffOffer(f, seat, handset)
    await handset(480) // A separate guest utterance after the staff offer finishes.
    await handset(200, 1800)
    for (let n = 0; n < 10; n++) {
      await handset(80)
      await exchange()
    }
    await vi.waitFor(() =>
      expect(f.events()).toContainEqual(
        expect.objectContaining({ type: 'guest.message_received', via: 'voice', text: accepted }),
      ),
    )
    const staffTurn = f.events().find((e) => e.type === 'staff.message_sent' && e.text === offered)
    const guestTurn = f.events().find((e) => e.type === 'guest.message_received' && e.text === accepted)
    expect(staffTurn).toMatchObject({ captureWindow: { until: expect.any(Number) } })
    expect(guestTurn).toMatchObject({ captureWindow: { from: expect.any(Number) } })
    if (staffTurn?.type === 'staff.message_sent' && guestTurn?.type === 'guest.message_received')
      expect(guestTurn.captureWindow!.from).toBeGreaterThan(staffTurn.captureWindow!.until)
    expect(f.events()).toContainEqual(expect.objectContaining({ type: 'case.handed_over', reason: 'safety' }))
    expect(f.transcribe).toHaveBeenCalledTimes(2)
    expect(f.events().filter((e) => e.type === 'ticket.created')).toHaveLength(0)
    const completion = {
      ...f.leg,
      status: 'completed',
      disconnected_by: disconnectedBy === 'platform' ? 'platform' : 'user',
    }
    const ended = once(staffMedia, 'close')
    // Only a signed caller hang-up on the still-connected staff leg can authorize automatic filing.
    if (disconnectedBy !== 'user') {
      staffMedia.close(1000)
      await ended
      if (disconnectedBy === 'user after media loss') await sleep(3400)
    }
    expect((await f.signed('/api/phone/events', completion)).status).toBe(204)
    const outcome = disconnectedBy === 'user' ? 'ticket.created' : 'question.asked'
    await vi.waitFor(
      async () => {
        // Once the handover is closed, report the actual filing result; another audio poll
        // would only return an expired-seat error and hide the recorded disposition.
        if (!f.events().some((e) => e.type === outcome || e.type === 'case.returned_to_agent')) await exchange()
        expect(f.events()).toContainEqual(
          expect.objectContaining({
            type: outcome,
            team: disconnectedBy === 'user' ? 'cleaning' : 'guest_comms',
          }),
        )
      },
      { timeout: 3500, interval: 70 },
    )
    await ended
    expect(f.events().filter((e) => e.type === 'case.taken_over')).toHaveLength(1)
    expect((await f.signed('/api/phone/events', completion)).status).toBe(204)
    expect(f.events().filter((e) => e.type === 'ticket.created')).toHaveLength(
      disconnectedBy === 'user' ? 1 : 0,
    )
    expect(f.carrier.dialGuest).not.toHaveBeenCalled()
    expect(f.carrier.transcript).not.toHaveBeenCalled()
  },
)

it('lets the guest reach a human directly and withdraw notes with the hash key while their WhatsApp audio continues', async () => {
  const f = await fixture(),
    welcome = await f.call()
  const notes = await ok<Action[]>(f.input(welcome, '2'))
  const human = await ok<Action[]>(f.input(notes, '1'))
  const c = await f.connect(human)
  const seat = await joinReception(f)
  expect(f.create).not.toHaveBeenCalled()
  c.send(JSON.stringify({ event: 'websocket:dtmf', digit: '#', duration: 190 }))
  await vi.waitFor(async () =>
    expect(await ok(f.staff(''))).toMatchObject({ state: 'waiting', guestConsent: false, notes: false }),
  )
  const teamAudio: Buffer[] = []
  c.on('message', (data, binary) => {
    if (binary && Buffer.isBuffer(data)) teamAudio.push(data)
  })
  await seat.exchange(false, pcm(480, 2600).swap16())
  await vi.waitFor(() => expect(teamAudio).toContainEqual(pcm(320, 2600)))
  for (let i = 0; i < 40; i++) {
    c.send(pcm(320, i < 8 ? 1800 : 0))
    await sleep(20)
    if (i % 4 === 0) await seat.exchange()
  }
  expect(seat.inboundFromGuest.some((frame) => frame.includes(pcm(12, 1800).swap16()))).toBe(true)
  expect(f.transcribe).not.toHaveBeenCalled()
  const completion = { ...f.leg, status: 'completed', disconnected_by: 'user' }
  expect((await f.signed('/api/phone/events', completion)).status).toBe(204)
  await vi.waitFor(
    async () => {
      if (!f.events().some((e) => e.type === 'question.asked')) await seat.exchange()
      expect(f.events()).toContainEqual(
        expect.objectContaining({ type: 'question.asked', team: 'guest_comms' }),
      )
    },
    { timeout: 3500, interval: 70 },
  )
  expect(f.events().filter((e) => e.type === 'ticket.created')).toEqual([])
  expect(f.events().filter((e) => e.type === 'guest.message_received' && e.via === 'voice')).toEqual([])
  expect(f.carrier.dialGuest).not.toHaveBeenCalled()
})


it('keeps an older yes out of a later cleaning offer across the actual carrier socket, staff seat and signed guest hangup', async () => {
  const f = await fixture(),
    welcome = await f.call()
  const notes = await ok<Action[]>(f.input(welcome, '2'))
  const human = await ok<Action[]>(f.input(notes, '1'))
  const socket = await f.connect(human),
    handset = f.handset(socket)
  const seat = await joinReception(f)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  f.transcribe.mockImplementationOnce(async () => {
    await gate
    return accepted
  })
  try {
    await handset(200, 1800)
    await vi.waitFor(() => expect(f.transcribe).toHaveBeenCalledOnce(), { timeout: 1800 })
    // The entire guest WAV has reached STT. Only now does reception make the offer.
    await postStaffOffer(f, seat, handset)
    expect(f.events().filter((e) => e.type === 'guest.message_received')).toHaveLength(0)
    release()
    await vi.waitFor(() =>
      expect(f.events()).toContainEqual(
        expect.objectContaining({ type: 'guest.message_received', text: accepted }),
      ),
    )
    const ended = once(socket, 'close')
    expect(
      (await f.signed('/api/phone/events', { ...f.leg, status: 'completed', disconnected_by: 'user' }))
        .status,
    ).toBe(204)
    await vi.waitFor(
      async () => {
        if (!f.events().some((e) => e.type === 'case.returned_to_agent')) await seat.exchange()
        expect(f.events()).toContainEqual(
          expect.objectContaining({ type: 'question.asked', team: 'guest_comms' }),
        )
      },
      { timeout: 3500, interval: 70 },
    )
    await ended
    expect(f.events().filter((e) => e.type === 'ticket.created')).toHaveLength(0)
    expect(f.transcribe).toHaveBeenCalledTimes(2)
  } finally {
    release()
  }
})
