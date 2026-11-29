import { randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { asId, isoTime, type CaseId, type HttpDeps, type LiveInspectionService, type StaffId } from '@core/contracts'
import { testConfig } from '@adapters/vonage/testing'
import { createEngineWithIo } from '../engine/engine'
import { fakeIo, inHouseReservation, testDeps } from '../engine/test-support'
import { createHarness } from '../http/test-support'
import { createApp } from '../http/app'
import { createCasePhoneHandoff } from '../phone-handoff'
import { createTicketDraftRoutes } from '../ticketing/call-draft'
import { createRuleTicketDrafter } from '../ticketing/call-draft-rules'
import { caseCallFiling } from '../ticketing/call-filing'
import { callLifecycle } from '../voice-handover/coordinator'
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
async function fixture(audioChannel?: 'web' | 'whatsapp', pstn = true, operatorFiling?: boolean, deskIntake = false) {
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
  const caseId = await engine.openCase({ reservationId: stay.id, channel: audioChannel ?? 'whatsapp' })
  const harness = createHarness()
  const http: HttpDeps = {
    ...harness.deps,
    directory: deps.directory,
    clock,
    engine,
    redactor: deps.security.redactor,
  }
  const db = openWhatsAppStore(':memory:')
  const invites = openVideoInvites(':memory:', http.config.secrets.app, () => +clock.now())
  const video = guestVideo(http, db, testConfig({ sandbox: false }), invites)
  const transcribe = vi.fn(async (bytes: Uint8Array) => Buffer.from(bytes).toString())
  const audio =
    audioChannel &&
    createCasePhoneHandoff({
      deps: http,
      directory: ':memory:',
      resolveVideoSender: video.sender,
      resolveSender: video.sender,
      transcribe,
      operatorFiling, deskIntake,
      config: pstn
        ? {
            origin: 'https://arbio.invalid',
            number: '447700900090',
            desk: '447700900091',
            apiKey: 'fixture',
            signature: 'fixture-signature',
            applicationId: randomUUID(),
            privateKeyPath: 'unused',
          }
        : undefined,
      provider: {
        dialGuest: async () => {
          throw Error('Unexpected outbound call')
        },
        hangup: async () => {},
        transcript: async () => ({ channels: [] }),
      },
    })
  const app = guestVideoStart(http, invites, video.valid, audio?.openVideoAudio)
  if (audio) {
    app.route('/', audio.app)
    http.phoneTicketFiling = audio.ticketFiling
    app.route('/', createTicketDraftRoutes(http, deps.security.redactor, {
      drafter: createRuleTicketDrafter(),
    }))
  }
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
    await audio?.close()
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
    app,
    harness,
    http,
    audio,
    transcribe,
    delayCreation,
    engine: () => engine,
  }
}

type VideoFixture = Awaited<ReturnType<typeof fixture>>
function post(h: VideoFixture, path: string, data: unknown, headers: Record<string, string> = {}) {
  return h.app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(data),
  })
}
async function teamEntry(h: VideoFixture) {
  const attempt = randomUUID(),
    invite = h.invite()
  const team = (key = attempt) => post(h, '/api/guest-video/whatsapp/team', { invite, attempt: key })
  expect((await team()).status).toBe(403)
  expect(await (await h.start(invite, attempt)).json()).toMatchObject({ ok: true, teamAudio: true })
  expect((await team()).status).toBe(202)
  const complete = (reason: 'needs_human' | 'complete') =>
    h.engine().submit([
      {
        actor: { kind: 'agent', component: 'live' },
        payload: {
          type: 'live.session_completed',
          caseId: h.caseId,
          sessionId: 'room-1',
          endReason: reason,
          summary: ['Fixture observation.'],
          stillIds: [],
          clipIds: [],
          missingEvidence: [],
        },
      },
    ])
  return { attempt, invite, team, complete }
}

it.each([
  { channel: 'web', operatorFiling: false, deskIntake:false },
  { channel: 'whatsapp', operatorFiling: false, deskIntake:false },
  { channel: 'web', operatorFiling: true, deskIntake:false },
  { channel: 'whatsapp', operatorFiling: true, deskIntake:false },
  { channel: 'whatsapp', operatorFiling: true, deskIntake:true },
] as const)(
  'continues a long $channel-origin video with separate consent (operator $operatorFiling, desk $deskIntake)',
  async ({ channel, operatorFiling, deskIntake }) => {
    const h = await fixture(channel, true, operatorFiling, deskIntake)
    const { attempt, invite, team, complete } = await teamEntry(h)
    const cookie = await h.harness.staffCookie()
    const operator = h.harness.deps.tokens.verifyStaffSession(cookie.split('=')[1]!)!
    const staffId = asId<StaffId>(operator.sessionRef ?? operator.staffId)
    await h
      .engine()
      .submit([
        {
          actor: { kind: 'staff', staffId },
          payload: { type: 'case.taken_over', caseId: h.caseId, staffId },
        },
      ])
    h.clock.set(new Date(+h.clock.now() + 16 * 60_000))
    h.invite()
    expect((await h.start(invite, attempt)).status).toBe(403)
    const calls = () => h.audio!.callsWaiting().map(call => [call.kind, call.state])
    expect(calls()).toEqual([])
    await complete('needs_human')
    expect((await team(randomUUID())).status).toBe(403)
    const replies = await Promise.all([team(), team()])
    expect(replies.map((r) => r.status)).toEqual([200, 200])
    const [first, retry] = await Promise.all(replies.map(async (r) => (await r.json()) as { token: string }))
    expect(first).toEqual(retry)
    expect.soft(calls()).toEqual([['browser', 'waiting']])
    const guest = '/api/phone/web/' + first!.token
    const desk = '/api/staff/cases/' + h.caseId + '/phone'
    const staff = { cookie, 'x-requested-with': 'backoffice' }
    expect(await (await h.app.request(guest)).json()).toMatchObject({
      caseId: h.caseId,
      notes: false,
      guestConsent: null,
      staffConsent: null,
    })
    expect((await h.app.request(desk)).status).toBe(401)
    expect(await (await h.app.request(desk, { headers: staff })).json()).toMatchObject({
      mode: 'browser',
      mine: true,
      state: 'waiting',
    })
    const colleague = { cookie: await h.harness.staffCookie(), 'x-requested-with': 'backoffice' }
    expect((await post(h, desk + '/browser/consent', { transcription: true }, colleague)).status).toBe(409)
    const callId = callLifecycle(h.engine().eventsOfCase(h.caseId)).callId!
    const update = { callId, key: randomUUID(), text: 'I will send the cleaning team.' }
    expect((await post(h, desk + '/browser/consent', { transcription: true }, staff)).status).toBe(200)
    expect.soft(calls()).toEqual([['browser', 'waiting']])
    // This operator already owns the case and their UI can open audio directly.
    expect((await post(h, guest + '/consent', { transcription: false })).status).toBe(200)
    const audioHeaders = {
      ...staff, 'content-type': 'audio/l16;rate=24000;channels=1', 'x-call-id': callId,
      'x-audio-connection': randomUUID(), 'x-audio-sequence': '1', 'x-audio-cursor': '0',
    }
    const audioPath = desk + '/browser/call/audio'
    const packet = () => ({ method: 'POST', headers: audioHeaders, body: new Uint8Array(2) })
    expect((await h.app.request(audioPath, packet())).status).toBe(204)
    expect(calls()).toEqual([['browser', 'connected']])
    expect((await h.app.request(audioPath + '?leave=1', packet())).status).toBe(204)
    expect(calls()).toEqual([['browser', 'waiting']])

    expect((await post(h, desk + '/browser/call/join', { callId }, staff)).status).toBe(200)
    expect.soft(calls()).toEqual([['browser', 'waiting']])
    expect((await h.app.request(audioPath, packet())).status).toBe(204)
    expect(calls()).toEqual([['browser', 'connected']])
    expect((await post(h, desk + '/browser/call/turn', update, staff)).status).toBe(403)
    expect((await post(h, guest + '/consent', { transcription: true })).status).toBe(200)
    const { audio } = (await (await h.app.request(guest + '/call')).json()) as {
      audio: { consentRevision: string }
    }
    const before = Date.now() - 3000
    const capture = (ms: number) => ({
      'x-transcription-revision': audio.consentRevision,
      'x-turn-capture-from': String(before + ms),
      'x-turn-capture-until': String(before + ms + 200),
    })
    expect((await post(h, desk + '/browser/call/turn', update, staff)).status).toBe(403)
    expect((await post(h, desk + '/browser/call/turn', update, { ...staff, ...capture(0) })).status).toBe(200)
    if (channel === 'web') {
      expect((await post(h, guest + '/consent', { transcription: false })).status).toBe(200)
      expect((await post(h, guest + '/consent', { transcription: true })).status).toBe(200)
      expect(
        (
          await post(
            h,
            guest + '/call/turn',
            { callId, key: randomUUID(), text: 'Yes, please.' },
            capture(400),
          )
        ).status,
      ).toBe(403)
      const fresh = (await (await h.app.request(guest + '/call')).json()) as {
        audio: { consentRevision: string }
      }
      audio.consentRevision = fresh.audio.consentRevision
    }
    expect(
      (await post(h, guest + '/call/turn', { callId, key: randomUUID(), text: 'Yes, please.' }, capture(400)))
        .status,
    ).toBe(200)
    expect(caseCallFiling(h.http, h.caseId)?.draftReady).toBeUndefined()
    expect((await post(h, desk + '/browser/call/return', { callId }, staff)).status).toBe(200)
    expect(calls()).toEqual([])
    expect((await team()).status).toBe(409)
    const jobs = Object.values(h.engine().world().tickets).filter((t) => t.team === 'cleaning')
    if (deskIntake) {
      expect(jobs).toHaveLength(0)
      expect(Object.values(h.engine().world().tickets)).toMatchObject([{team:'guest_comms',status:'open',caseIds:[h.caseId]}])
      expect(caseCallFiling(h.http, h.caseId)).toMatchObject({status:'filed'})
    } else if (operatorFiling) {
      expect(jobs).toHaveLength(0)
      const ref = first!.token.split('.')[0]
      expect(caseCallFiling(h.http, h.caseId)).toEqual({
        ref, status: 'operator', ticketIds: [],
        ...(channel === 'whatsapp' && { draftReady: true }),
      })
      const draft = await post(h, '/api/staff/cases/' + h.caseId + '/ticket-draft', { conversation: { ref }, automatic: true }, staff)
      if (channel === 'web') {
        expect(draft.status).toBe(409)
      } else {
        expect(draft.status).toBe(200)
        expect(await draft.json()).toMatchObject({
          basis: 'call', draft: { team: 'cleaning' }, heard: [{ speaker: 'staff' }, { speaker: 'guest' }],
        })
        expect(Object.values(h.engine().world().tickets).filter(t => t.team === 'cleaning')).toHaveLength(0)
      }
    } else if (channel === 'whatsapp') expect(jobs).toMatchObject([{ caseIds: [h.caseId] }])
    else expect(jobs).toHaveLength(0)
  },
)

it('denies a non-escalated camera report and a changed WhatsApp pairing', async () => {
  const h = await fixture('whatsapp')
  const { team, complete } = await teamEntry(h)
  await complete('complete')
  expect((await team()).status).toBe(409)
  expect(callLifecycle(h.engine().eventsOfCase(h.caseId)).callId).toBeUndefined()
  h.pair('447700900042')
  expect((await team()).status).toBe(403)
})

it('an unopened audio handoff yields to a newly selected call and a late video retry preserves it', async () => {
  const h = await fixture('whatsapp')
  const { team, complete } = await teamEntry(h)
  await complete('needs_human')
  const { token } = (await (await team()).json()) as { token: string }
  const guest = '/api/phone/web/' + token
  expect(await (await h.app.request(guest)).json()).toMatchObject({ state: 'waiting' })
  expect(await h.audio!.invite(h.caseId, '+447700900041', { requestId: randomUUID() })).toBeTruthy()
  expect((await team()).status).toBe(409)
  const staff = { cookie: await h.harness.staffCookie() }
  expect(
    await (await h.app.request('/api/staff/cases/' + h.caseId + '/phone', { headers: staff })).json(),
  ).toMatchObject({ mode: 'callback', state: 'requested' })
  expect((await post(h, guest + '/consent', { transcription: true })).status).toBe(401)
})

it('an old video retry keeps the newer ordinary room usable on a browser-only desk', async () => {
  const h = await fixture('whatsapp', false),
    { complete, team } = await teamEntry(h)
  await complete('needs_human')
  const { token } = (await (await team()).json()) as { token: string }
  const ordinary = await h.audio!.invite(h.caseId, '+447700900041')
  const newer = ordinary?.match(/\/phone\/([a-f0-9-]{36}\.[\w-]{43})/)?.[1]
  expect(newer).toBeTruthy()
  expect(newer).not.toBe(token)
  expect((await team()).status).toBe(409)
  expect((await post(h, '/api/phone/web/' + newer + '/consent', { transcription: false })).status).toBe(200)
})

it('keeps a newer explicit browser choice even on the first delayed video handoff', async () => {
  const h = await fixture('whatsapp', false)
  const { complete, team } = await teamEntry(h)
  await complete('needs_human')
  const link = await h.audio!.invite(h.caseId, '+447700900041')
  const token = link?.match(/\/phone\/([a-f0-9-]{36}\.[\w-]{43})/)?.[1]
  expect(token).toBeTruthy()
  expect(
    h.create.mock.calls[0]?.[1]?.requestsTeamAudio?.('Ich möchte jetzt mit einem Mitarbeiter sprechen.'),
  ).toBe(false)
  expect((await team()).status).toBe(409)
  expect((await post(h, '/api/phone/web/' + token + '/consent', { transcription: false })).status).toBe(200)
})

it('keeps a pre-existing accepted audio call and does not arm camera handoff intent', async () => {
  const h = await fixture('whatsapp', false)
  const link = await h.audio!.invite(h.caseId, '+447700900041')
  const token = link?.match(/\/phone\/([a-f0-9-]{36}\.[\w-]{43})/)?.[1]
  expect((await post(h, '/api/phone/web/' + token + '/consent', { transcription: false })).status).toBe(200)
  const invite = h.invite(),
    attempt = randomUUID()
  expect(await (await h.start(invite, attempt)).json()).toEqual({
    ok: true,
    sessionToken: 'fixture-token-room-1',
  })
  expect(h.create.mock.calls[0]?.[1]?.requestsTeamAudio).toBeUndefined()
  expect((await post(h, '/api/guest-video/whatsapp/team', { invite, attempt })).status).toBe(403)
})

it('keeps the host intent and guest controls off when another call opens during camera startup', async () => {
  const h = await fixture('whatsapp', false),
    slow = h.delayCreation()
  const token = h.invite(),
    attempt = randomUUID(),
    started = h.start(token, attempt)
  await slow.entered
  const newer = h.audio!.invite(h.caseId, '+447700900041')
  expect(h.audio!.openVideoAudio.selection(h.caseId)).not.toBeNull()
  slow.resume()
  await newer
  expect(await (await started).json()).toEqual({ ok: true, sessionToken: 'fixture-token-room-1' })
  expect(
    h.create.mock.calls[0]?.[1]?.requestsTeamAudio?.('Ich möchte jetzt mit einem Mitarbeiter sprechen.'),
  ).toBe(false)
  expect(await (await h.start(token, attempt)).json()).toEqual({
    ok: true,
    sessionToken: 'fixture-token-room-1',
  })
})

it('ends a video room and its note consents when the desk returns the case, including a later claim by the same operator', async () => {
  const h = await fixture('web'),
    { complete, team } = await teamEntry(h)
  await complete('needs_human')
  const { token } = (await (await team()).json()) as { token: string }
  const guest = '/api/phone/web/' + token,
    desk = '/api/staff/cases/' + h.caseId
  const staff = { cookie: await h.harness.staffCookie(), 'x-requested-with': 'backoffice' }
  const callId = callLifecycle(h.engine().eventsOfCase(h.caseId)).callId!
  expect((await post(h, guest + '/consent', { transcription: true })).status).toBe(200)
  expect((await post(h, desk + '/phone/browser/consent', { transcription: true }, staff)).status).toBe(200)
  expect((await post(h, desk + '/phone/browser/call/join', { callId }, staff)).status).toBe(200)
  const main = createApp(h.http)
  const action = (name: string) =>
    main.request(desk + '/' + name, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...staff },
      body: '{}',
    })
  expect((await action('return')).status).toBe(200)
  expect(h.audio!.isNativeBridge(h.caseId)).toBe(false)
  expect((await action('takeover')).status).toBe(200)
  expect(callLifecycle(h.engine().eventsOfCase(h.caseId)).callId).not.toBe(callId)
  expect((await h.app.request(guest + '/call')).status).toBe(401)
  expect((await team()).status).toBe(409)
})

it.each(['failed speech', 'successful retry', 'guest discard', 'staff discard', 'changed owner'] as const)(
  'uses only a complete record when the call has %s',
  async (condition) => {
    const h = await fixture('web', true, false),
      { complete, team } = await teamEntry(h)
    await complete('needs_human')
    const { token } = (await (await team()).json()) as { token: string }
    const guest = '/api/phone/web/' + token,
      desk = '/api/staff/cases/' + h.caseId + '/phone/browser'
    const staff = { cookie: await h.harness.staffCookie(), 'x-requested-with': 'backoffice' }
    const callId = callLifecycle(h.engine().eventsOfCase(h.caseId)).callId!
    await post(h, guest + '/consent', { transcription: true })
    await post(h, desk + '/consent', { transcription: true }, staff)
    await post(h, desk + '/call/join', { callId }, staff)
    const { audio } = (await (await h.app.request(guest + '/call')).json()) as {
      audio: { consentRevision: string }
    }
    const from = Date.now() - 3000
    const stamp = (ms: number) => ({
      'x-transcription-revision': audio.consentRevision,
      'x-turn-capture-from': String(from + ms),
      'x-turn-capture-until': String(from + ms + 150),
    })
    expect(
      (
        await post(
          h,
          desk + '/call/turn',
          { callId, key: randomUUID(), text: 'I will send the cleaning team.' },
          { ...staff, ...stamp(0) },
        )
      ).status,
    ).toBe(200)
    expect(
      (await post(h, guest + '/call/turn', { callId, key: randomUUID(), text: 'Yes, please.' }, stamp(500)))
        .status,
    ).toBe(200)
    if (condition === 'failed speech' || condition === 'successful retry') {
      const key = randomUUID()
      const speech = () =>
        h.app.request(guest + '/call/turn', {
          method: 'POST',
          headers: { ...stamp(900), 'content-type': 'audio/wav', 'x-turn-id': key, 'x-call-id': callId },
          body: Uint8Array.of(1, 0),
        })
      h.transcribe.mockRejectedValueOnce(Error('Offline transcriber unavailable'))
      expect((await speech()).status).toBe(503)
      if (condition === 'successful retry') {
        h.transcribe.mockResolvedValueOnce('')
        expect((await speech()).status).toBe(204)
      }
    } else if (condition === 'changed owner') {
      const cookie = await h.harness.staffCookie(),
        principal = h.harness.deps.tokens.verifyStaffSession(cookie.split('=')[1]!)!
      const staffId = asId<StaffId>(principal.sessionRef ?? principal.staffId)
      await h
        .engine()
        .submit([
          {
            actor: { kind: 'staff', staffId },
            payload: { type: 'case.taken_over', caseId: h.caseId, staffId },
          },
        ])
      expect(callLifecycle(h.engine().eventsOfCase(h.caseId)).callId).toBe(callId)
      expect(await (await h.app.request(guest)).json()).toMatchObject({
        guestConsent: null,
        staffConsent: null,
        notes: false,
      })
      expect(
        (
          await post(
            h,
            desk + '/call/turn',
            { callId, key: randomUUID(), text: 'Another proposal.' },
            { ...staff, ...stamp(1000) },
          )
        ).status,
      ).toBe(403)
    } else {
      const data = { callId, consentRevision: audio.consentRevision }
      expect(
        (await post(h, desk + '/call/incomplete', data, { 'x-requested-with': 'backoffice' })).status,
      ).toBe(401)
      expect(
        (await post(h, guest + '/call/incomplete', { ...data, consentRevision: 'expired' })).status,
      ).toBe(409)
      const source = condition === 'guest discard' ? guest : desk
      expect((await post(h, source + '/call/incomplete', data, source === desk ? staff : {})).status).toBe(
        204,
      )
    }
    expect((await post(h, guest + '/end', {})).status).toBe(204)
    const tickets = Object.values(h.engine().world().tickets).filter((ticket) => ticket.team === 'cleaning')
    expect(tickets).toHaveLength(condition === 'successful retry' ? 1 : 0)
    const review = h
      .engine()
      .eventsOfCase(h.caseId)
      .filter(
        (e) =>
          e.payload.type === 'question.asked' &&
          e.payload.bundleKey === 'phone-review/' + token.split('.')[0],
      )
    expect(review).toHaveLength(condition === 'successful retry' ? 0 : 1)
  },
)

it('withdraws an issued audio grant if the handset is reassigned', async () => {
  const h = await fixture('web'),
    { complete, team } = await teamEntry(h)
  await complete('needs_human')
  const { token } = (await (await team()).json()) as { token: string }
  h.pair('447700900042')
  expect((await team()).status).toBe(403)
  expect((await h.app.request('/api/phone/web/' + token)).status).toBe(401)
})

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
