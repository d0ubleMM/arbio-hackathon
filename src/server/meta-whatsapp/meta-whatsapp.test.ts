import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import wrtc from '@roamhq/wrtc'
import { expect, it, vi } from 'vitest'
import type { LiveInspectionService, HttpDeps } from '@core/contracts'
import { visibilityApi } from '@core/visibility'
import { createEngine, createIdGenerator } from '../engine'
import { testDeps, fakeCore } from '../engine/test-support'
import { createHarness } from '../http/test-support'
import { createApp } from '../http/app'
import { createSqliteEventStore } from '../store'
import { openMetaWhatsApp } from './index'
import { createMetaGraph, metaConfig, metaMessageId, metaWebhookPath, type MetaConfig } from './graph'
import { createMetaMedia } from './media'
import { callBinding, enrollment } from './binding'
import { openWhatsAppStore } from '../whatsapp/store'

const cfg: MetaConfig = {
  number: '447700900011',
  testPhone: '447700900012',
  accountId: '100001',
  phoneId: '100002',
  language: 'de',
  appSecret: 'fixture-app-secret',
  verifyToken: 'test-verification-value',
  token: 'fixture',
  version: 'v27.0',
  testStay: 'stub',
  iceServers: [],
}
const response = (value: object) => Response.json(value)
const noCall = {
  live: {} as LiveInspectionService,
  local: { ref: { provider: 'whisper.cpp', model: 'local' }, transcribe: vi.fn() },
  prompt: vi.fn(async () => {}),
  human: vi.fn(),
  busy: () => false,
  revokeNotes: vi.fn(),
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(check: () => boolean) {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: 7000, interval: 20 })
}

it('requires explicit opt in and only accepts a provider-confirmed call action or message id', async () => {
  expect(metaConfig({})).toBeUndefined()
  expect(() => metaConfig({ ARBIO_META_WHATSAPP: '1' })).toThrow()
  const request = vi.fn(async () => response({ success: false }))
  const graph = createMetaGraph(cfg, request)
  await expect(graph.call('test', 'accept', 'sdp')).rejects.toThrow()
  await expect(graph.send('447700900099', 'x', 'ref')).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(1)
  expect(metaMessageId('wamid.a')).not.toBe(metaMessageId('wamid.b'))
})

it('receives the authorized chat and answers its native call once, after authenticated WebRTC connects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-direct-whatsapp-'))
  const ids = createIdGenerator()
  const store = createSqliteEventStore({ path: join(dir, 'events.sqlite'), ids })
  const core = { ...fakeCore(), visibility: visibilityApi }
  const { deps } = testDeps({ store, core })
  deps.ids = ids
  delete deps.sinks.tickets
  const engine = createEngine(deps)
  await engine.start()
  const stay = deps.directory
    .listReservations()
    .find((r) => r.status === 'in_house' && Date.parse(r.checkOut) > +deps.clock.now())!
  const harness = createHarness({ demo: false, env: { DATA_DIR: dir, PUBLIC_BASE_URL: 'https://desk.test' } })
  const http: HttpDeps = {
    ...harness.deps,
    engine,
    clock: deps.clock,
    directory: deps.directory,
    ids,
    tokens: deps.security.tokens,
    redactor: deps.security.redactor,
    core: { visibility: visibilityApi, knowledge: core.knowledge },
  }
  const guest = new wrtc.RTCPeerConnection({ iceServers: [] })
  const source = new wrtc.nonstandard.RTCAudioSource()
  const track = source.createTrack()
  guest.addTrack(track)
  const actions: Array<{ action: string; session?: { sdp: string } }> = []
  const messages: Array<{ to: string; text: { body: string } }> = []
  const provider: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body))
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture')
    if (String(url).endsWith('/calls')) {
      actions.push(body)
      if (body.action === 'pre_accept')
        await guest.setRemoteDescription({ type: 'answer', sdp: body.session.sdp })
      return response({ success: true })
    }
    messages.push(body)
    return response({ messages: [{ id: 'wamid.out.' + messages.length }] })
  }
  const prompt = vi.fn(async () => {})
  const channel = openMetaWhatsApp(
    http,
    store,
    { ...cfg, testStay: stay.id },
    { ...noCall, prompt },
    provider,
  )
  const app = createApp({ ...http, mount: [{ path: metaWebhookPath, app: channel.app }] })
  function post(
    field: string,
    value: object,
    opts: { account?: string; phoneId?: string; secret?: string } = {},
  ) {
    const payload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: opts.account ?? cfg.accountId,
          changes: [
            {
              field,
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  phone_number_id: opts.phoneId ?? cfg.phoneId,
                  display_phone_number: '+' + cfg.number,
                },
                ...value,
              },
            },
          ],
        },
      ],
    })
    const sig = createHmac('sha256', opts.secret ?? cfg.appSecret)
      .update(payload)
      .digest('hex')
    return app.request(metaWebhookPath, {
      method: 'POST',
      headers: { 'x-hub-signature-256': 'sha256=' + sig, 'content-type': 'application/json' },
      body: payload,
    })
  }
  const m = {
    id: 'wamid.in.a',
    timestamp: String(Math.floor(+deps.clock.now() / 1000)),
    from: cfg.testPhone,
    type: 'text',
    text: { body: 'Das Licht im Wohnzimmer funktioniert nicht.' },
  }
  try {
    channel.start()
    const verify = metaWebhookPath + '?hub.mode=subscribe&hub.challenge=1905&hub.verify_token='
    expect((await app.request(verify + 'wrong')).status).toBe(403)
    expect(await (await app.request(verify + cfg.verifyToken)).text()).toBe('1905')
    expect(await (await app.request(verify.replace('1905', 'Meta-Alpha-18') + cfg.verifyToken)).text()).toBe(
      'Meta-Alpha-18',
    )
    expect((await post('messages', { unused: 'a'.repeat(600_000) })).status).toBe(200)
    expect((await post('messages', { messages: [m] }, { secret: 'other' })).status).toBe(401)
    await post('messages', { messages: [m] }, { account: '880001' })
    await post('messages', { messages: [m] }, { phoneId: '880002' })
    await post('messages', { messages: [{ ...m, from: '447700900099' }] })
    expect(Object.values(engine.world().cases)).toHaveLength(0)
    await post('messages', { messages: [m, m] })
    await until(() => Object.values(engine.world().cases).length === 1)
    const cs = Object.values(engine.world().cases)[0]!
    await until(() => channel.senderForCase(cs.id) === cfg.testPhone)
    expect(channel.guestWhatsApp.invite(stay.id)).toBe('https://wa.me/' + cfg.number)
    await post('messages', {
      messages: [{ ...m, id: 'wamid.in.b', text: { body: 'Ich möchte die KI anrufen' } }],
    })
    await until(() =>
      messages.some((m) => m.to === cfg.testPhone && /Hörer|Telefonsymbol/i.test(m.text.body)),
    )
    await guest.setLocalDescription(await guest.createOffer())
    await until(() => guest.iceGatheringState === 'complete')
    const call = {
      id: 'wacid.one',
      from: cfg.testPhone,
      to: cfg.number,
      event: 'connect',
      timestamp: String(Math.floor(Date.now() / 1000)),
      session: { sdp_type: 'offer', sdp: guest.localDescription.sdp },
    }
    const hangup = { ...call, event: 'terminate', status: 'COMPLETED', session: undefined }
    await post('calls', {
      calls: [
        { ...call, from: '447700900099' },
        { ...call, direction: 'BUSINESS_INITIATED' },
      ],
    })
    await post('calls', {
      calls: [
        { ...hangup, id: 'wacid.stale' },
        { ...call, id: 'wacid.stale' },
      ],
    })
    expect(actions).toHaveLength(0)
    await post('calls', { calls: [call, call] })
    await until(() => prompt.mock.calls.length === 1)
    expect(actions.map((a) => a.action)).toEqual(['pre_accept', 'accept'])
    expect(actions[0]!.session?.sdp).toEqual(actions[1]!.session?.sdp)
    expect(guest.connectionState).toBe('connected')
    expect(channel.busy(cs.id)).toBe(true)
    expect(channel.status(cs.id)).toMatchObject({ state: 'connected', handler: 'consent' })
    await post('calls', { calls: [hangup, hangup, call] })
    await until(() => !channel.busy(cs.id))
    expect(actions).toHaveLength(2)
    expect(channel.status(cs.id)?.state).toBe('ended')
  } finally {
    await channel.stop()
    track.stop()
    guest.close()
    await engine.stop()
    await store.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
}, 20000)

it('begins duplex audio after accept and requires a connected DTLS session', async () => {
  const guest = new wrtc.RTCPeerConnection({ iceServers: [] })
  const source = new wrtc.nonstandard.RTCAudioSource()
  const track = source.createTrack()
  guest.addTrack(track)
  const desk = createMetaMedia([])
  let guestHeard = false,
    deskHeard = false
  let sink: InstanceType<typeof wrtc.nonstandard.RTCAudioSink> | undefined
  guest.ontrack = (e: { track: typeof track }) => {
    sink = new wrtc.nonstandard.RTCAudioSink(e.track)
    sink.ondata = (e: { samples: Int16Array }) => {
      if (e.samples.some((s) => Math.abs(s) > 300)) guestHeard = true
    }
  }
  const heard = (pcm: Uint8Array) => {
    expect(pcm.length).toBe(640)
    if (new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2).some((s) => Math.abs(s) > 300))
      deskHeard = true
  }
  desk.media.onAudio(heard)
  const tone = Int16Array.from({ length: 480 }, (_, i) => Math.round(6500 * Math.sin((2 * Math.PI * i) / 48)))
  const timer = setInterval(() => {
    source.onData({ samples: tone, sampleRate: 48000, channelCount: 1, numberOfFrames: 480 })
    desk.media.write(new Uint8Array(tone.buffer), 48000)
  }, 10)
  try {
    await guest.setLocalDescription(await guest.createOffer())
    await until(() => guest.iceGatheringState === 'complete')
    const answer = await desk.answer(guest.localDescription.sdp)
    await guest.setRemoteDescription({ type: 'answer', sdp: answer })
    await desk.connected()
    await wait(150)
    expect([guestHeard, deskHeard]).toEqual([false, false])
    desk.accepted()
    await until(() => guestHeard && deskHeard)
  } finally {
    clearInterval(timer)
    sink?.stop()
    track.stop()
    desk.media.close()
    guest.close()
  }
})

it('isolates changed test enrollments and opens a real case for a consented first call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-call-enrollment-'))
  const { deps } = testDeps()
  const engine = createEngine(deps)
  await engine.start()
  const h = createHarness()
  const http = { ...h.deps, clock: deps.clock, engine, directory: deps.directory }
  const stay = deps.directory
    .listReservations()
    .find((r) => r.status === 'in_house' && Date.parse(r.checkOut) > +deps.clock.now())!
  const configuration = { ...cfg, testStay: stay.id }
  const now = +deps.clock.now()
  const scope = enrollment(dir, configuration, now)
  const db = openWhatsAppStore(scope.chatFile)
  try {
    const binding = callBinding(http, db, configuration, () => false)
    expect(binding.resolve(cfg.testPhone)).toBeUndefined()
    expect(await binding.open(cfg.testPhone, 'wacid.first', () => false)).toBeUndefined()
    const first = await binding.open(cfg.testPhone, 'wacid.first', () => true)
    expect(first?.reservationId).toBe(stay.id)
    expect(first?.channel).toBe('whatsapp')
    expect(db.peer(cfg.testPhone)?.seen).toBe(0)
    expect(binding.resolve(cfg.testPhone, first!.id)?.id).toBe(first?.id)
    expect(binding.resolve('447700900099', first!.id)).toBeUndefined()
    expect((await binding.open(cfg.testPhone, 'wacid.first', () => true))?.id).toBe(first?.id)
    expect(enrollment(dir, configuration, now + 10)).toEqual(scope)
    const changed = enrollment(dir, { ...configuration, testStay: 'another-stay' }, now + 2333)
    expect(changed.chatFile).not.toBe(scope.chatFile)
    expect(changed.since).toBeGreaterThan(now + 2333)
    expect(enrollment(dir, configuration, now + 3700).chatFile).not.toBe(scope.chatFile)
  } finally {
    db.close()
    await engine.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
