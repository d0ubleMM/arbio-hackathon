import { createHash, createHmac, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { asId, type RedactedText, type ReservationId, type StaffCaseView, type StaffId, type StaffInboxView } from '@core/contracts'
import { createHarness, json } from '../http/test-support'
import { createApp } from '../http/app'
import { deferred, testDeps } from '../engine/test-support'
import { createEngine } from '../engine'
import { coreModules } from '../engine/core-modules'
import { deskRevision } from '@core/ticket-desk'
import { buildTinyReference } from '../directory/test-support'
import { createDirectory } from '../directory'
import { createSqliteEventStore } from '../store'
import { caseCallFiling } from '../ticketing/call-filing'
import { createCallTicketStore } from '../../../web/src/staff/components/callTicketLogic'
import { callLifecycle } from '../voice-handover/coordinator'
import { createCasePhoneHandoff } from './index'
import { CallbackRejected, phoneProvider, type PhoneConfig } from './provider'
import { testKeys } from '@adapters/vonage/testing'
import { fileAgreedTurns, filePhoneAgreements, type CallTurn } from './filing'

const origin = 'https://test.arbio.invalid'
const cfg: PhoneConfig = {
  origin,
  number: '491555550199',
  desk: '491555550198',
  extension: '12',
  apiKey: 'test-key',
  signature: 'a-fixture-signature-for-testing-only',
  applicationId: randomUUID(),
  privateKeyPath: 'unused',
}
const phone = '491555552222'
const transcript = (staff = 'I will send the cleaning team.', guest = 'Yes, please.', confidence = 0.99) => ({
  channels: [
    { transcript: [{ sentence: guest, timestamp: 200, words: [{ confidence }] }] },
    { transcript: [{ sentence: staff, timestamp: 100, words: [{ confidence }] }] },
  ],
})
async function fixture(pstn = true, native = false, agentCalling = false, operatorFiling?: boolean, persistent = false, deskIntake?: boolean) {
  const h = createHarness({ env: { PUBLIC_BASE_URL: origin } }),
    deps = h.deps
  deps.redactor = { generic: (s) => s as RedactedText, forReservation: () => (s) => s as RedactedText }
  const dir = mkdtempSync(join(tmpdir(), 'arbio-phone-test-'))
  if (deskIntake !== undefined) {
    const reference = buildTinyReference()
    for (const partner of reference.contractors)
      partner.workingHours = Object.fromEntries([0,1,2,3,4,5,6].map(day => [day,[{from:'00:00',to:'23:59'}]]))
    deps.directory = createDirectory(reference)
    deps.core = coreModules()
    deps.config.dataDir = dir
  }
  const real = persistent ? testDeps({ core:deskIntake === undefined ? undefined : coreModules(), store: createSqliteEventStore({path:join(dir,'events.sqlite'), ids:deps.ids}) }).deps : undefined
  if (real) {
    Object.assign(real,{directory:deps.directory, clock:deps.clock, ids:deps.ids})
    if (deskIntake === undefined) delete real.sinks.tickets
  }
  const engine = real && createEngine(real)
  if (engine) {
    await engine.start()
    deps.engine = engine
  }
  const id = await deps.engine.openCase({
    reservationId: asId<ReservationId>('r_now'),
    channel: 'whatsapp',
    language: 'en',
  })
  const provider = {
    transcript: vi.fn(async () => transcript()),
    hangup: vi.fn(async () => {}),
    dialGuest: vi.fn(async (_number: string, _id: string): Promise<string> => randomUUID()),
  }
  const stt = vi.fn(async (bytes: Uint8Array) => Buffer.from(bytes).toString())
  let verified = phone
  const start = () =>
    createCasePhoneHandoff({
      deps,
      directory: dir,
      config: pstn ? cfg : undefined,
      agentCalling,
      operatorFiling,
      deskIntake,
      nativeCalling: native ? { ...cfg, endpoint: { type: 'sip', uri: 'sip:guestdesk@example.invalid' } } : undefined,
      resolveWhatsAppCase: sender => sender === verified ? deps.engine.world().cases[id] : undefined,
      provider,
      resolveSender: () => verified,
      transcribe: stt,
    })
  let svc = start()
  deps.phoneTicketFiling = (...args) => svc.ticketFiling(...args)
  const staff = { cookie: await h.staffCookie(), 'x-requested-with': 'backoffice' }
  function sign(raw: string) {
    const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(
      JSON.stringify({
        iss: 'Vonage',
        api_key: cfg.apiKey,
        application_id: cfg.applicationId,
        iat: Math.floor(h.clock.now().valueOf() / 1000),
        jti: randomUUID(),
        payload_hash: createHash('sha256').update(raw).digest('hex'),
      }),
    ).toString('base64url')
    return (
      'Bearer ' +
      head +
      '.' +
      payload +
      '.' +
      createHmac('sha256', cfg.signature)
        .update(head + '.' + payload)
        .digest('base64url')
    )
  }
  const get = (path: string, headers: Record<string, string> = {}) =>
    svc.app.request(new URL(path, origin), { headers })
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    svc.app.request(new URL(path, origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  const signed = (path: string, body: unknown) =>
    post(path, body, { authorization: sign(JSON.stringify(body)) })
  const parse = async <T>(res: Response | Promise<Response>) => {
    const r = await res
    expect(r.ok, r.status + ' ' + r.url).toBe(true)
    return r.json() as Promise<T>
  }
  return {
    id,
    mainApp: h.app,
    advance: h.clock.advance,
    provider,
    stt,
    staff,
    post,
    get,
    signed,
    parse,
    deps,
    svc: () => svc,
    setSender: (s: string) => {
      verified = s
    },
    restart: async (filingMode = operatorFiling) => {
      await svc.close()
      operatorFiling = filingMode
      svc = start()
    },
    close: async () => {
      await svc.close()
      await engine?.stop()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
async function panelView(f: Awaited<ReturnType<typeof fixture>>) {
  return f.parse<StaffCaseView>(f.mainApp.fetch(new Request(origin + '/api/staff/cases/' + f.id, {headers:f.staff})))
}

function fillPanel(f: Awaited<ReturnType<typeof fixture>>, ref: string | null, independent = false, title = 'Send cleaning', brief = 'I will send the cleaning team.') {
  const panel = createCallTicketStore({
    caseId:f.id, conversation:{ref}, independent, uuid:randomUUID, onCreated:() => {},
    fetch:async (path,init) => f.mainApp.fetch(new Request(new URL(path,origin),{...init,headers:{...init?.headers,...f.staff}})),
  })
  panel.edit('title', title)
  panel.edit('brief', brief)
  panel.edit('team','cleaning')
  return panel
}

type Action = {
  action: string
  text?: string
  channels?: number
  eventUrl?: string[]
  transcription?: { eventUrl: string[] }
  endpoint?: { number: string; dtmfAnswer?: string; onAnswer: { url: string } }[]
}
it('keeps carrier and WhatsApp calls separate on the shared signed Voice webhook URLs', async () => {
  const leg = { uuid: randomUUID(), conversation_uuid: 'CON-' + randomUUID(), from: phone, to: cfg.number }
  const nativeLeg = { ...leg, endpoint_type: 'whatsapp' }
  const carrierOnly = await fixture()
  try {
    expect((await carrierOnly.signed('/api/phone/answer', nativeLeg)).status).toBe(404)
    const carrier = await carrierOnly.parse<Action[]>(carrierOnly.signed('/api/phone/answer', { ...leg, endpoint_type: 'phone' }))
    expect(carrier.some(a => a.action === 'input')).toBe(true)
  } finally {
    await carrierOnly.close()
  }
  const both = await fixture(true, true)
  try {
    const native = await both.parse<Action[]>(both.signed('/api/phone/answer', nativeLeg))
    const connect = native.find(a => a.action === 'connect')!
    expect(connect.endpoint).toEqual([{ type: 'sip', uri: 'sip:guestdesk@example.invalid' }])
    const connection = new URL(connect.eventUrl![0]!).pathname
    const agent = { uuid: randomUUID(), conversation_uuid: leg.conversation_uuid, direction: 'outbound',
      endpoint_type: 'sip', to: 'sip:guestdesk@example.invalid', status: 'answered' }
    expect((await both.post(connection, agent)).status).toBe(401)
    expect((await both.signed(connection, agent)).status).toBe(204)
    expect((await both.signed('/api/phone/events', { ...agent, status:'completed' })).status).toBe(204)
    expect(await both.parse(both.get('/api/staff/cases/' + both.id + '/phone', both.staff))).toMatchObject({
      whatsAppCall:{ state:'ended' },
    })
    const regular = await both.parse<Action[]>(both.signed('/api/phone/answer', {
      ...leg, uuid: randomUUID(), endpoint_type:'phone',
    }))
    expect(regular.some(a => a.action === 'input')).toBe(true)
    expect(both.provider.dialGuest).not.toHaveBeenCalled()
  } finally {
    await both.close()
  }
})
async function pstnSetup(guestConsent = '1') {
  const f = await fixture(),
    { id } = f
  const invitation = await f.svc().invite(id, phone)
  const key = invitation!.match(/\b\d{7}\b/)![0]
  expect(await f.svc().invite(id, '491555550101')).toBeUndefined()
  const desk = '/api/staff/cases/' + id + '/phone'
  expect((await f.get(desk)).status).toBe(401)
  const { staffCode } = await f.parse<{ staffCode: string }>(f.post(desk, { transcription: true }, f.staff))
  const guestLeg = {
    uuid: randomUUID(),
    from: phone,
    to: cfg.number,
    conversation_uuid: 'CON-' + randomUUID(),
  }
  const teamLeg = {
    uuid: randomUUID(),
    from: cfg.number,
    to: cfg.desk,
    conversation_uuid: 'CON-' + randomUUID(),
  }
  const answer = '/api/phone/answer'
  expect((await f.post(answer, guestLeg)).status).toBe(401)
  const welcome = await f.parse<Action[]>(f.signed(answer, guestLeg))
  const identify = welcome[1].eventUrl![0]
  const more = await f.parse<Action[]>(f.signed(identify, { ...guestLeg, dtmf: { digits: key } }))
  const bridge = await f.parse<Action[]>(
    f.signed(more[1].eventUrl![0], { ...guestLeg, dtmf: { digits: guestConsent } }),
  )
  const connect = bridge.find((a) => a.action === 'connect')!
  expect(connect.endpoint![0]).toMatchObject({ number: cfg.desk, dtmfAnswer: 'pp12' })
  const prompt = await f.parse<Action[]>(f.get(connect.endpoint![0].onAnswer.url))
  const pin = prompt[1].eventUrl![0]
  const choice = async (code: string) => f.signed(pin, { ...teamLeg, dtmf: { digits: code } })
  return { ...f, desk, bridge, connect, choice, staffCode, teamLeg, guestLeg }
}
it('authenticates both phones, rings the selected extension and files an agreed cleaning ticket exactly once after restart', async () => {
  const f = await pstnSetup()
  try {
    expect(f.bridge.find((a) => a.action === 'record')).toMatchObject({ channels: 2 })
    const accepted = await f.parse<Action[]>(f.choice(f.staffCode))
    expect(accepted[0].text).toContain('Recording enabled')
    const recording = f.bridge.find((a) => a.action === 'record')!,
      path = recording.transcription!.eventUrl[0]
    const update = {
      conversation_uuid: f.guestLeg.conversation_uuid,
      recording_uuid: randomUUID(),
      status: 'transcribed',
      transcription_url: 'https://api-eu.nexmo.com/v1/files/' + randomUUID(),
    }
    expect((await f.signed(path, { ...update, conversation_uuid: 'CON-' + randomUUID() })).status).toBe(404)
    expect(
      (await f.signed(path, { ...update, transcription_url: 'https://untrusted.example/file' })).status,
    ).toBe(400)
    await f.signed(f.connect.eventUrl![0], {
      ...f.teamLeg,
      conversation_uuid: f.guestLeg.conversation_uuid,
      status: 'completed',
    })
    expect(await f.parse(f.get(f.desk, f.staff))).toMatchObject({ state: 'awaiting_transcript' })
    f.provider.transcript.mockRejectedValueOnce(new Error('Transient provider outage'))
    expect((await f.signed(path, update)).status).toBe(503)
    await f.restart()
    await f.svc().sync()
    expect(await f.parse(f.get(f.desk, f.staff))).toMatchObject({ state: 'filed' })
    expect((await f.signed(path, update)).status).toBe(204)
    const jobs = Object.values(f.deps.engine.world().tickets)
    const view = (await panelView(f)).callTicketFiling!
    expect(view).toMatchObject({status:'filed',ticketIds:[jobs[0]!.id]})
    const repeat = fillPanel(f, view.ref)
    await repeat.create()
    expect(repeat.getState().notice).toBe('filed')
    expect(Object.values(f.deps.engine.world().tickets)).toHaveLength(1)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ caseIds: [f.id], team: 'cleaning' })
    expect(f.provider.hangup).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})
it('connects without recording after a guest opts out and rejects the wrong team PIN', async () => {
  const f = await pstnSetup('2')
  try {
    expect(f.bridge.some((a) => a.action === 'record')).toBe(false)
    await f.choice('0000000' === f.staffCode ? '1111111' : '0000000')
    expect(f.provider.hangup).toHaveBeenCalledWith(f.teamLeg.uuid)
    expect(await f.parse(f.get(f.desk, f.staff))).toMatchObject({ state: 'failed' })
    expect(Object.keys(f.deps.engine.world().tickets)).toHaveLength(0)
  } finally {
    await f.close()
  }
})
it.each([
  ['I will send a plumber.', 'No, please cancel.'],
  ['I will refund you.', 'Yes, please.'],
  ['Maybe we should call maintenance.', 'That works.'],
  ['I will send the cleaning team.', 'Yes, but only if they can come tomorrow.'],
])('sends an unconfirmed or policy-sensitive phone commitment to staff review', async (staff, guest) => {
  const f = await fixture()
  try {
    const result = await filePhoneAgreements(
      f.deps,
      f.id,
      asId('operator'),
      randomUUID(),
      transcript(staff, guest),
    )
    expect(result.state).toBe('review')
    expect(Object.keys(f.deps.engine.world().tickets)).toHaveLength(0)
    expect(Object.keys(f.deps.engine.world().questions)).toHaveLength(1)
  } finally {
    await f.close()
  }
})
it('uses a case-scoped audio link with independent opt-in, two authenticated audio turns and automatic filing when staff hangs up', async () => {
  const f = await fixture(false, false, false, false, true)
  try {
    const message = await f.svc().invite(f.id, phone)
    const token = message!.match(/\/phone\/([\w.-]+)/)![1]
    const guest = '/api/phone/web/' + token,
      staff = '/api/staff/cases/' + f.id + '/phone/browser'
    const callId = callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId
    expect(await f.parse(f.get(guest))).toMatchObject({ caseId: f.id, mode: 'browser', notes: false })
    await f.parse(f.post(staff + '/consent', { transcription: true }, f.staff))
    await f.parse(f.post(staff + '/call/join', { callId }, f.staff))
    const turn = (path: string, text: string, headers: Record<string, string> = {}) => {
      const metadata = new URLSearchParams({ key: randomUUID(), callId: callId! })
      return f.svc().app.request(new URL(path + '/call/turn?' + metadata, origin), {
        method: 'POST',
        headers: {
          ...headers,
          'x-turn-id': randomUUID(),
          'x-call-id': callId!,
          'content-type': 'audio/wav',
        },
        body: Buffer.from(text),
      })
    }
    const audioOnly = await turn(guest, 'This is private')
    expect(audioOnly.status).toBe(403)
    expect(await audioOnly.json()).toEqual({ error: 'transcription_disabled' })
    expect(f.stt).not.toHaveBeenCalled()
    await f.parse(f.post(guest + '/consent', { transcription: true }))
    expect(await f.parse(f.get(guest))).toMatchObject({ notes: true })
    const peerA = randomUUID(),
      peerB = randomUUID()
    const join = (path: string, connection: string, headers: Record<string, string> = {}) =>
      f.post(path + '/call/signal', { op: 'join', connection }, { ...headers, 'x-call-id': callId! })
    expect((await join(guest, peerA)).status).toBe(200)
    expect((await join(staff, peerB, f.staff)).status).toBe(200)
    expect((await turn(staff, 'I will send the cleaning team.', f.staff)).status).toBe(200)
    expect((await turn(guest, 'Yes, please.')).status).toBe(200)
    const ref = token.split('.')[0]!
    expect(ref).not.toBe(callId)
    expect((await panelView(f)).callTicketFiling).toEqual({ref,status:'automatic',ticketIds:[]})
    const panel = fillPanel(f, ref)
    await panel.create()
    expect(panel.getState().error?.kind).toBe('conflict')
    expect(Object.keys(f.deps.engine.world().tickets)).toHaveLength(0)
    await Promise.all([f.parse(f.post(staff + '/call/return', { callId }, f.staff)), panel.create()])
    expect(Object.values(f.deps.engine.world().tickets)).toMatchObject([
      { caseIds: [f.id], team: 'cleaning' },
    ])
    const [first] = Object.values(f.deps.engine.world().tickets)
    expect((await panelView(f)).callTicketFiling).toEqual({ref,status:'filed',ticketIds:[first!.id]})
    const unbound = await f.mainApp.fetch(json('POST','/api/staff/ticket-desk',{
      requestId:randomUUID(),caseId:f.id,title:'Unrelated work',brief:'An older tab did not identify a conversation.',
      team:'cleaning',priority:'normal',scope:'reservation',needsAccess:false,purpose:'service',
    },f.staff))
    expect(unbound.status).toBe(409)
    const replay = fillPanel(f, ref, false, first!.title, first!.brief.problem[0])
    await replay.create()
    expect(replay.getState().notice).toBe('filed')
    const stale = fillPanel(f, callId!)
    await stale.create()
    expect(stale.getState().error?.kind).toBe('conflict')
    expect(Object.keys(f.deps.engine.world().tickets)).toHaveLength(1)
    // A separate task for the same team is allowed, including while this call's receipt is visible.
    const extra = fillPanel(f, ref, true, 'Collect spare linens', 'Pick up the spare linens from storage.')
    await extra.create()
    expect(extra.getState().notice).toBe('created')
    expect(Object.values(f.deps.engine.world().tickets)).toHaveLength(2)
    expect((await panelView(f)).callTicketFiling?.ticketIds).toEqual([first!.id])
    const nextToken = (await f.svc().invite(f.id, phone))!.match(/\/phone\/([\w.-]+)/)![1]!
    expect((await panelView(f)).callTicketFiling).toEqual({ref:nextToken.split('.')[0],status:'automatic',ticketIds:[]})
    const old = fillPanel(f, ref)
    await old.create()
    expect(old.getState().error?.kind).toBe('conflict')
    expect(Object.keys(f.deps.engine.world().tickets)).toHaveLength(2)
    const receipt = await f.parse<Record<string, unknown>>(f.get(guest))
    expect(receipt).toMatchObject({ state: 'filed' })
    expect(receipt).not.toHaveProperty('tickets')
    expect((await f.get(guest + '/call')).status).toBe(401)
    expect(f.stt).toHaveBeenCalledTimes(2)
    expect((await f.get('/api/g/' + token + '/cases/' + f.id + '/call')).status).toBe(404)
  } finally {
    await f.close()
  }
})

it.each(['unopened', 'guest only', 'staff only', 'both'] as const)('honors earlier consent choices when moving a browser invitation into operator mode (%s)', async (earlier) => {
  const f = await fixture(false, false, false, false)
  try {
    const invitation = (await f.svc().invite(f.id, phone))!
    const token = invitation.match(/\/phone\/([\w.-]+)/)![1]
    const ref = token.split('.')[0]
    const guest = '/api/phone/web/' + token, staff = '/api/staff/cases/' + f.id + '/phone/browser'
    const callId = callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId!
    if (earlier === 'guest only' || earlier === 'both') await f.parse(f.post(guest + '/consent', { transcription: true }))
    if (earlier === 'staff only' || earlier === 'both') await f.parse(f.post(staff + '/consent', { transcription: true }, f.staff))
    expect((await panelView(f)).callTicketFiling?.status).toBe('automatic')
    await f.restart(true)
    expect((await panelView(f)).callTicketFiling).toEqual({ ref, status: 'operator', ticketIds: [] })
    await f.parse(f.post(guest + '/consent', { transcription: true }))
    await f.parse(f.post(staff + '/consent', { transcription: true }, f.staff))
    await f.parse(f.post(staff + '/call/join', { callId }, f.staff))
    await f.parse(f.post(staff + '/call/turn', { callId, key: randomUUID(), text: 'I will send housekeeping.' }, f.staff))
    await f.parse(f.post(guest + '/call/turn', { callId, key: randomUUID(), text: 'Yes, please.' }))
    expect((await f.post(guest + '/end', {})).status).toBe(204)
    expect((await panelView(f)).callTicketFiling).toEqual({
      ref, status: 'operator', ticketIds: [], ...(earlier !== 'both' && { draftReady: true }),
    })
    expect(Object.values(f.deps.engine.world().tickets)).toHaveLength(0)
  } finally {
    await f.close()
  }
})

it.each(['automatic', 'operator', 'withdrawn'] as const)('keeps ordinary messages outside the browser call (%s)', async (mode) => {
  const f = await fixture(false, false, false, mode !== 'automatic')
  try {
    const token = (await f.svc().invite(f.id, phone))!.match(/\/phone\/([\w.-]+)/)![1]
    const guest = '/api/phone/web/' + token, staff = '/api/staff/cases/' + f.id
    const phoneCall = staff + '/phone/browser'
    const callId = callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId!
    await f.parse(f.post(phoneCall + '/consent', {transcription:true}, f.staff))
    await f.parse(f.post(phoneCall + '/call/join', {callId}, f.staff))
    const update = {callId, key:randomUUID(), text:'I will send the cleaning team.'}
    const turn = () => f.post(phoneCall + '/call/turn', update, f.staff)
    await f.parse(f.post(guest + '/consent', {transcription:false}))
    expect((await turn()).status).toBe(403)
    const guestTurnBeforeConsent = await f.post(guest + '/call/turn', {callId, key:randomUUID(), text:'Yes, please.'})
    expect(guestTurnBeforeConsent.status).toBe(403)
    expect(f.deps.engine.eventsOfCase(f.id).some(e => e.payload.type === 'guest.message_received' &&
      e.payload.messageId.startsWith('call-web-'))).toBe(false)
    expect((await f.mainApp.fetch(json('POST', staff + '/messages', {text:'I will send maintenance.'}, f.staff))).status).toBe(200)
    await f.parse(f.post(guest + '/consent', {transcription:true}))
    // This case message was sent beside the call; only the explicitly routed turn is call evidence.
    expect((await f.mainApp.fetch(json('POST', staff + '/messages', {text:'I will contact the local team.'}, f.staff))).status).toBe(200)
    expect((await turn()).status).toBe(200)
    expect((await turn()).status).toBe(200)
    const turns = f.deps.engine.eventsOfCase(f.id).filter(e => e.payload.type === 'staff.message_sent')
    expect(turns.filter(e => e.payload.type === 'staff.message_sent' && e.payload.messageId.startsWith('call-web-'))).toHaveLength(1)
    await f.parse(f.post(guest + '/call/turn', {callId,key:randomUUID(),text:'Yes, please.'}))
    const guestTurn = f.deps.engine.eventsOfCase(f.id).findLast(e => e.payload.type === 'guest.message_received')
    expect(guestTurn?.payload).toMatchObject({
      via: 'chat', text: 'Yes, please.', messageId: expect.stringContaining('call-web-' + token.split('.')[0] + '-'),
    })
    if (mode === 'withdrawn') {
      await f.parse(f.post(guest + '/consent', { transcription: false }))
      await f.parse(f.post(guest + '/consent', { transcription: true }))
    }
    expect((await panelView(f)).callTicketFiling?.draftReady).toBeUndefined()
    await f.parse(f.post(phoneCall + '/call/return', {callId}, f.staff))
    if (mode !== 'automatic') {
      expect(Object.values(f.deps.engine.world().tickets)).toHaveLength(0)
      expect((await panelView(f)).callTicketFiling).toEqual({
        ref: token.split('.')[0], status: 'operator', ticketIds: [], ...(mode === 'operator' && { draftReady: true }),
      })
    } else {
      expect(Object.values(f.deps.engine.world().tickets)).toMatchObject([{caseIds:[f.id], team:'cleaning'}])
    }
  } finally {
    await f.close()
  }
})

it.each(['room', 'ordinary chat', 'previous room', 'different reservation'] as const)(
  'files a guest confirmation only when typed in the current browser call (%s)',
  async (source) => {
    const f = await fixture(false, false, false, false)
    try {
      const token = (await f.svc().invite(f.id, phone))!.match(/\/phone\/([\w.-]+)/)![1]
      const guest = '/api/phone/web/' + token
      const staff = '/api/staff/cases/' + f.id + '/phone/browser'
      const callId = callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId!
      const reservationId = f.deps.engine.world().cases[f.id]!.reservationId
      await f.parse(f.post(staff + '/consent', { transcription: true }, f.staff))
      await f.parse(f.post(staff + '/call/join', { callId }, f.staff))
      await f.parse(f.post(guest + '/consent', { transcription: true }))
      await f.parse(
        f.post(
          staff + '/call/turn',
          { callId, key: randomUUID(), text: 'I will send the cleaning team.' },
          f.staff,
        ),
      )
      if (source === 'ordinary chat') {
        const booking = f.deps.tokens.issueGuestToken(reservationId).token
        const ordinary = json('POST', '/api/g/' + booking + '/cases/' + f.id + '/messages', { text: 'Yes, please.' })
        ordinary.headers.set('Idempotency-Key', randomUUID())
        expect((await f.mainApp.fetch(ordinary)).status).toBe(200)
        const saved = f.deps.engine.eventsOfCase(f.id).findLast(e => e.payload.type === 'guest.message_received')
        expect(saved?.payload).toMatchObject({
          via: 'chat', text: 'Yes, please.', messageId: expect.not.stringMatching(/^call-web-/),
        })
      } else {
        // JSON turns from the call coordinator retain the room's server-generated ID and use via: 'chat'.
        const room = source === 'previous room' ? randomUUID() : token.split('.')[0]
        const key = createHash('sha256')
          .update([f.id, 'guest', randomUUID()].join('/'))
          .digest('hex')
          .slice(0, 32)
        await f.deps.engine.submit([
          {
            actor: {
              kind: 'guest',
              reservationId:
                source === 'different reservation' ? asId<ReservationId>('r_elsewhere') : reservationId,
            },
            payload: {
              type: 'guest.message_received',
              caseId: f.id,
              messageId: asId('call-web-' + room + '-' + key),
              via: 'chat',
              text: 'Yes, please.',
              mediaIds: [],
            },
          },
        ])
      }
      await f.parse(f.post(staff + '/call/return', { callId }, f.staff))
      const tickets = Object.values(f.deps.engine.world().tickets)
      if (source === 'room') {
        expect(tickets).toMatchObject([{ caseIds: [f.id], team: 'cleaning' }])
        expect(await f.parse(f.get(guest))).toMatchObject({ state: 'filed' })
      } else {
        expect(tickets).toHaveLength(0)
        expect(await f.parse(f.get(guest))).toMatchObject({ state: 'review' })
      }
    } finally {
      await f.close()
    }
  },
)

const offer = 'I will send the cleaning team.'
const staffTurn = (text: string, reliable = true) => ({ speaker: 'staff' as const, text, reliable })
const guestTurn = (text: string, reliable = true) => ({ speaker: 'guest' as const, text, reliable })
const yesTurn = guestTurn('Yes.')
it.each<{
  example: string
  turns: Omit<CallTurn, 'at'>[]
  tickets: number
}>([
  {
    example: 'an unrelated staff question',
    turns: [staffTurn(offer), staffTurn('Can you hear me?'), yesTurn],
    tickets: 0,
  },
  {
    example: 'an unrelated question in the same turn',
    turns: [staffTurn(offer + ' Is the window open?'), yesTurn],
    tickets: 0,
  },
  {
    example: 'a transcribed question with a full stop',
    turns: [staffTurn('Ich schicke die Reinigung, ist das Fenster offen.'), guestTurn('Ja.')],
    tickets: 0,
  },
  {
    example: 'a confirmation prompt after a comma-separated question',
    turns: [staffTurn('I will send the cleaner, is the door open, is that okay?'), yesTurn],
    tickets: 0,
  },
  {
    example: 'a question transcribed without punctuation',
    turns: [staffTurn('Ich schicke die Reinigung ist das Fenster offen'), guestTurn('Ja.')],
    tickets: 0,
  },
  {
    example: 'a visit availability question after a commitment',
    turns: [staffTurn('I will send the cleaner. Will you be home.'), yesTurn],
    tickets: 0,
  },
  {
    example: 'the guest changing subject',
    turns: [staffTurn(offer), guestTurn('When is checkout?'), yesTurn],
    tickets: 0,
  },
  {
    example: 'an unreliable intervening turn',
    turns: [staffTurn(offer), guestTurn('Yes.', false), yesTurn],
    tickets: 0,
  },
  {
    example: 'a confirmation prompt following a different question',
    turns: [staffTurn(offer), staffTurn('Ist das Fenster offen'), staffTurn('Passt das für dich?'), guestTurn('Ja.')],
    tickets: 0,
  },
  {
    example: 'two questions in one turn',
    turns: [staffTurn(offer + ' Is the window open? Is that okay?'), yesTurn],
    tickets: 0,
  },
  { example: 'direct agreement', turns: [staffTurn(offer), yesTurn], tickets: 1 },
  {
    example: 'a commitment including the time',
    turns: [staffTurn('I will send the cleaner at 2 p.m. tomorrow.'), yesTurn],
    tickets: 1,
  },
  {
    example: 'a separate confirmation prompt',
    turns: [staffTurn('Ich schicke die Reinigung.'), staffTurn('Passt das für dich?'), guestTurn('Ja, bitte.')],
    tickets: 1,
  },
  {
    example: 'a confirmation prompt in the same turn',
    turns: [staffTurn(offer + ' Does that work for you?'), yesTurn],
    tickets: 1,
  },
  {
    example: 'a confirmed offer involving two teams',
    turns: [staffTurn('I will send the cleaning team and contact maintenance. Is that okay?'), yesTurn],
    tickets: 2,
  },
])('checks what the guest agreed to in the case of $example', async ({ turns, tickets }) => {
  const f = await fixture(false)
  try {
    const call = randomUUID()
    const ordered = turns.map((turn, at) => ({ ...turn, at }))
    const file = () => fileAgreedTurns(f.deps, f.id, asId('operator'), call, ordered)
    const result = await file()
    expect(result.state).toBe(tickets ? 'filed' : 'review')
    expect(await file()).toEqual(result)
    const ledger = f.deps.engine.eventsOfCase(f.id).map(event => event.payload)
    expect(ledger.filter(event => event.type === 'ticket.created')).toHaveLength(tickets)
    expect(ledger.filter(event => event.type === 'question.asked' && event.bundleKey === 'phone-review/' + call))
      .toHaveLength(tickets ? 0 : 1)
  } finally {
    await f.close()
  }
})

it('respects an intervening staff question when combining the two provider transcript channels', async () => {
  const f = await fixture()
  try {
    const raw = transcript(offer, 'Yes.')
    raw.channels[1].transcript.push({ sentence: 'Can you hear me?', timestamp: 150, words: [{ confidence: 1 }] })
    expect(await filePhoneAgreements(f.deps, f.id, asId('operator'), randomUUID(), raw))
      .toEqual({ state: 'review', tickets: [] })
  } finally {
    await f.close()
  }
})

it('a second phone agreement for the same work preserves one job, while a different scope reaches staff', async () => {
  const f = await fixture()
  try {
    const file = (work: string) =>
      filePhoneAgreements(f.deps, f.id, asId('operator'), randomUUID(), transcript(work))
    const first = await file('I will send the cleaning team.')
    expect(first.state).toBe('filed')
    expect(await file('I will send the cleaning team.')).toEqual(first)
    expect(await file('I will send the cleaning team to a different apartment.')).toMatchObject({
      state: 'review',
    })
    expect(Object.values(f.deps.engine.world().tickets)).toHaveLength(1)
  } finally {
    await f.close()
  }
})
it('records only the verified caller’s own explicit refund request and withdrawal without authorizing payment', async () => {
  const f = await fixture()
  try {
    const file = (staff: string, guest: string) =>
      filePhoneAgreements(f.deps, f.id, asId('operator'), randomUUID(), transcript(staff, guest))
    await file('I will refund you.', 'Yes, please.')
    const guests = () =>
      f.deps.engine
        .world()
        .cases[f.id].transcript.filter((m) => m.from === 'guest')
        .map((m) => m.text)
    expect(guests()).toEqual([])
    await file('I will check with my team.', 'Can I get a refund?')
    await file('I will check with my team.', "I don't want a refund.")
    expect(guests()).toEqual(['Can I get a refund?', "I don't want a refund."])
    expect(f.deps.engine.world().cases[f.id].compensation).toEqual([])
  } finally {
    await f.close()
  }
})

it('relays audio without recording on the private call, rejects another operator and stops after scope revocation', async () => {
  const f = await fixture(false)
  try {
    const token = (await f.svc().invite(f.id, phone))!.match(/\/phone\/([\w.-]+)/)![1]
    const guest = '/api/phone/web/' + token,
      staff = '/api/staff/cases/' + f.id + '/phone/browser'
    const callId = callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId!
    const connection = { guest: randomUUID(), staff: randomUUID() }
    const mounted = createApp({ ...f.deps, mount: [
      { path: '/api/phone', app: f.svc().app },
      { path: '/api/staff/cases/:id/phone', app: f.svc().app },
    ] })
    const packet = (
      role: 'guest' | 'staff',
      n: number,
      bytes: Uint8Array,
      extra: Record<string, string> = {},
    ) =>
      mounted.request(new URL((role === 'guest' ? guest : staff) + '/call/audio', 'http://127.0.0.1'), {
        method: 'POST',
        headers: {
          ...(role === 'staff' ? f.staff : {}),
          origin,
          'x-requested-with': 'backoffice',
          'content-type': 'audio/l16;rate=24000;channels=1',
          'x-call-id': callId,
          'x-audio-connection': connection[role],
          'x-audio-sequence': String(n),
          'x-audio-cursor': '0',
          ...extra,
        },
        body: Buffer.from(bytes),
      })
    await f.parse(f.post(staff + '/consent', { transcription: false }, f.staff))
    await f.parse(f.post(guest + '/consent', { transcription: false }))
    await f.parse(f.post(staff + '/call/join', { callId }, f.staff))
    const empty = Buffer.alloc(0)
    expect((await packet('guest', 1, empty)).status).toBe(204)
    expect((await packet('staff', 1, Uint8Array.of(1, 2))).status).toBe(204)
    expect((await packet('staff', 2, empty, { cookie: '' })).status).toBe(401)
    const foreign = f.deps.tokens.issueStaffSession(asId('other')).sessionId
    expect((await packet('staff', 2, empty, { cookie: 'arbio_staff=' + foreign })).status).toBe(401)
    expect((await packet('guest', 2, empty, { 'x-call-id': 'wrong' })).status).toBe(401)
    expect((await packet('guest', 2, empty, { origin: 'https://other.invalid' })).status).toBe(403)
    expect((await packet('staff', 2, empty, { origin: 'https://other.invalid' })).status).toBe(403)
    await new Promise((resolve) => setTimeout(resolve, 35))
    const receive = await packet('guest', 2, Uint8Array.of(3, 4))
    expect(await receive.arrayBuffer()).toEqual(Uint8Array.of(1, 2).buffer)
    const before = f.deps.engine.eventsOfCase(f.id)
    expect(
      before.some(
        (e) =>
          e.payload.type === 'guest.media_received' ||
          e.payload.type === 'guest.message_received' ||
          e.payload.type === 'staff.message_sent',
      ),
    ).toBe(false)
    expect(f.stt).not.toHaveBeenCalled()
    f.setSender('447700900098')
    expect((await packet('guest', 3, empty)).status).toBe(401)
    expect((await packet('staff', 3, empty)).status).toBe(401)
    expect(f.deps.engine.eventsOfCase(f.id)).toEqual(before)
  } finally {
    await f.close()
  }
})

function audioClients(f: Awaited<ReturnType<typeof fixture>>, guest: string, staff: string, callId: string) {
  const connection = { guest: randomUUID(), staff: randomUUID() }
  return (side: 'guest' | 'staff', query = '', conn = connection[side]) =>
    f.svc().app.request(new URL((side === 'staff' ? staff : guest) + '/call/audio' + query, origin), {
      method: 'POST',
      headers: {
        ...(side === 'staff' ? f.staff : {}),
        'x-requested-with': 'backoffice',
        'content-type': 'audio/l16;rate=24000;channels=1',
        'x-call-id': callId,
        'x-audio-sequence': '1',
        'x-audio-cursor': '0',
        'x-audio-connection': conn,
      },
      body: Buffer.alloc(0),
    })
}

it.each([true, false])('remembers whether microphones were connected across a service restart (connected=%s)', async (connected) => {
  const f = await fixture(false, false, false, true)
  try {
    const token = (await f.svc().invite(f.id, phone))!.match(/\/phone\/([\w.-]+)/)![1]
    const guest = '/api/phone/web/' + token, staff = '/api/staff/cases/' + f.id + '/phone/browser'
    const callId = callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId!
    await f.parse(f.post(staff + '/consent', { transcription: true }, f.staff))
    await f.parse(f.post(guest + '/consent', { transcription: true }))
    await f.parse(f.post(staff + '/call/join', { callId }, f.staff))
    await f.parse(f.post(staff + '/call/turn', { callId, key: randomUUID(), text: 'I will send housekeeping.' }, f.staff))
    await f.parse(f.post(guest + '/call/turn', { callId, key: randomUUID(), text: 'Yes, please.' }))
    if (connected) {
      const packet = audioClients(f, guest, staff, callId)
      expect((await packet('guest')).status).toBe(204)
      expect((await packet('staff')).headers.get('x-audio-peer')).toBe('1')
      expect((await packet('staff', '?leave=1')).status).toBe(204)
    }
    await f.restart()
    expect((await f.post(guest + '/end', {})).status).toBe(204)
    expect((await panelView(f)).callTicketFiling).toEqual({
      ref: token.split('.')[0], status: 'operator', ticketIds: [], ...(!connected && { draftReady: true }),
    })
    expect(Object.values(f.deps.engine.world().tickets)).toHaveLength(0)
  } finally {
    await f.close()
  }
})

it('waits for the other microphone’s final authenticated turn before automatic filing', async () => {
  const f = await fixture(false, false, false, false)
  try {
    const token = (await f.svc().invite(f.id, phone))!.match(/\/phone\/([\w.-]+)/)![1]
    const guest = '/api/phone/web/' + token,
      staff = '/api/staff/cases/' + f.id + '/phone/browser'
    const callId = callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId!
    await f.parse(f.post(staff + '/consent', { transcription: true }, f.staff))
    await f.parse(f.post(guest + '/consent', { transcription: true }))
    await f.parse(f.post(staff + '/call/join', { callId }, f.staff))
    const packet = audioClients(f, guest, staff, callId)
    await packet('guest')
    await packet('staff')
    await f.parse(
      f.post(
        staff + '/call/turn',
        { callId, key: randomUUID(), text: 'I will send the cleaning team.' },
        f.staff,
      ),
    )
    const ending = f.post(staff + '/call/return', { callId }, f.staff)
    await vi.waitFor(async () => expect((await packet('guest')).headers.get('x-audio-finish')).toBe('1'))
    expect((await packet('guest', '?flushed=1', randomUUID())).status).toBe(409)
    expect(Object.keys(f.deps.engine.world().tickets)).toHaveLength(0)
    await f.parse(f.post(guest + '/call/turn', { callId, key: randomUUID(), text: 'Yes, please.' }))
    expect((await packet('guest', '?flushed=1')).status).toBe(204)
    expect((await ending).status).toBe(200)
    expect(Object.values(f.deps.engine.world().tickets)).toMatchObject([{ team: 'cleaning' }])
  } finally {
    await f.close()
  }
})

it('reclaims a waiting room after operator logout and service restart, requiring renewed guest consent and current ownership', async () => {
  const f = await fixture(false, false, false, false)
  try {
    const invite = await f.svc().invite(f.id, phone),
      guest = '/api/phone/web/' + invite!.match(/\/phone\/([\w.-]+)/)![1]
    const desk = '/api/staff/cases/' + f.id + '/phone',
      staff = desk + '/browser',
      callId = callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId!
    const second = () => ({
      ...f.staff,
      cookie: 'arbio_staff=' + f.deps.tokens.issueStaffSession(asId('operator-two')).sessionId,
    })
    const inc = second()
    await f.parse(f.post(staff + '/consent', { transcription: true }, f.staff))
    await f.parse(f.post(guest + '/consent', { transcription: true }))
    await f.parse(f.post(staff + '/call/join', { callId }, f.staff))
    expect(f.svc().callsWaiting().map(c => c.state)).toEqual(['waiting'])
    const audio = audioClients(f, guest, staff, callId)
    expect((await audio('staff')).status).toBe(204)
    expect(f.svc().callsWaiting().map(c => c.state)).toEqual(['connected'])
    const previous = callLifecycle(f.deps.engine.eventsOfCase(f.id)).owner!
    expect(await f.parse(f.get(desk, inc))).toMatchObject({
      canClaim: false,
      mine: false,
      staffConsent: null,
    })
    expect((await f.post(staff + '/consent', { transcription: true }, inc)).status).toBe(409)
    f.deps.tokens.revokeStaffSession(f.staff.cookie.split('=')[1]!)
    expect(f.svc().callsWaiting().map(c => c.state)).toEqual(['waiting'])
    await f.restart()
    expect(f.svc().callsWaiting().map(c => c.state)).toEqual(['waiting'])
    const next = second()
    expect(await f.parse(f.get(desk, next))).toMatchObject({
      canClaim: true,
      mine: false,
      staffConsent: null,
    })
    expect((await f.post(staff + '/consent', { transcription: true }, f.staff)).status).toBe(401)
    expect(await f.parse(f.post(staff + '/consent', { transcription: true }, next))).toMatchObject({
      guestConsent: null,
      notes: false,
    })
    expect(await f.svc().invite(f.id, phone)).toBe(invite)
    expect(await f.parse(f.get(guest))).toMatchObject({ guestConsent: null, notes: false })
    const turn = () => f.post(guest + '/call/turn', { callId, key: randomUUID(), text: 'Yes, please.' })
    expect((await turn()).status).toBe(403)
    await f.parse(f.post(guest + '/consent', { transcription: true }))
    expect((await turn()).status).toBe(403)
    expect(f.svc().callsWaiting().map(c => c.state)).toEqual(['waiting'])
    await f.parse(f.post(staff + '/call/join', { callId }, next))
    expect(f.svc().callsWaiting().map(c => c.state)).toEqual(['waiting'])
    const owner = callLifecycle(f.deps.engine.eventsOfCase(f.id)).owner
    expect(owner).not.toBe(previous)
    await f.parse(
      f.post(
        staff + '/call/turn',
        { callId, key: randomUUID(), text: 'I will send the cleaning team.' },
        next,
      ),
    )
    expect((await turn()).status).toBe(200)
    expect((await f.post(staff + '/call/return', { callId }, next)).status).toBe(200)
    expect(Object.values(f.deps.engine.world().tickets)).toMatchObject([{ team: 'cleaning' }])
  } finally {
    await f.close()
  }
})

it('an older active browser invitation stays unusable after the binding switches away and later returns', async () => {
  const f = await fixture(false)
  try {
    const link = async (n: string) => (await f.svc().invite(f.id, n))!.match(/\/phone\/([\w.-]+)/)![1]
    const old = await link(phone)
    f.setSender('491555550777')
    expect(await link('491555550777')).not.toBe(old)
    f.setSender(phone)
    expect((await f.get('/api/phone/web/' + old + '/call')).status).toBe(401)
    expect((await f.post('/api/phone/web/' + old + '/consent', { transcription: true })).status).toBe(401)
    expect(await link(phone)).not.toBe(old)
  } finally {
    await f.close()
  }
})

it('rotates the staff PIN when a new authenticated operator takes a pending carrier request after logout and restart', async () => {
  const f = await fixture()
  try {
    await f.svc().invite(f.id, phone)
    const desk = '/api/staff/cases/' + f.id + '/phone'
    const old = await f.parse<{ staffCode: string }>(f.post(desk, { transcription: true }, f.staff))
    const next = {
      ...f.staff,
      cookie: 'arbio_staff=' + f.deps.tokens.issueStaffSession(asId('next')).sessionId,
    }
    expect((await f.post(desk, { transcription: true }, next)).status).toBe(409)
    f.deps.tokens.revokeStaffSession(f.staff.cookie.split('=')[1]!)
    await f.restart()
    expect(await f.parse(f.get(desk, next))).toMatchObject({ canClaim: true, mine: false })
    const fresh = await f.parse<{ staffCode: string }>(f.post(desk, { transcription: false }, next))
    expect(fresh.staffCode).not.toBe(old.staffCode)
    expect(await f.parse(f.get(desk, next))).toMatchObject({
      staffCode: fresh.staffCode,
      mine: true,
      transcription: false,
    })
    expect((await f.get(desk, f.staff)).status).toBe(401)
  } finally {
    await f.close()
  }
})

it('dials the paired guest once on explicit staff claim, verifies guest PIN and connects with both recording choices', async () => {
  const f = await fixture()
  try {
    const request = { requestId: 'wa-test-callback' },
      desk = '/api/staff/cases/' + f.id + '/phone'
    const msg = await f.svc().invite(f.id, phone, request)
    const pin = msg!.match(/\b\d{7}\b/)![0]
    expect(msg).toContain('callback')
    expect(await f.svc().invite(f.id, phone, request)).toBe(msg)
    const info = await f.parse<{ callbackId: string }>(f.get(desk, f.staff)),
      id = info.callbackId
    expect(f.provider.dialGuest).not.toHaveBeenCalled()
    expect((await f.post(desk, { transcription: true }, f.staff)).status).toBe(409)
    expect((await f.post(desk, { transcription: true, callbackId: randomUUID() }, f.staff)).status).toBe(409)
    const leg = randomUUID(),
      convo = 'CON-' + randomUUID(),
      body = { callbackId: id, transcription: true }
    expect((await f.post(desk, body, f.staff)).status).toBe(409)
    const control = (code: string) =>
      f.svc().callbackControl(f.id, phone, { pin: code, requestId: randomUUID(), at: +f.deps.clock.now() })
    expect(control('wrong')).toBe('unavailable')
    expect(control(pin)).toBe('confirmed')
    f.provider.dialGuest.mockResolvedValue(leg)
    await f.parse(f.post(desk, body, f.staff))
    await f.restart()
    await f.parse(f.post(desk, body, f.staff))
    expect(f.provider.dialGuest.mock.calls).toEqual([[phone, id]])
    const other = {
      cookie: 'arbio_staff=' + f.deps.tokens.issueStaffSession(asId('second-staff')).sessionId,
      'x-requested-with': 'backoffice',
    }
    expect((await f.post(desk, body, other)).status).toBe(409)
    const cb = '/api/phone/' + id,
      details = { uuid: leg, conversation_uuid: convo, from: cfg.number, to: phone }
    expect((await f.post(cb + '/callback-answer', details)).status).toBe(401)
    const answer = await f.parse<Action[]>(f.signed(cb + '/callback-answer', details))
    expect(answer.at(-1)?.eventUrl).toEqual([origin + cb + '/callback-pin'])
    const digits = (s: string) => ({ ...details, dtmf: { digits: s } })
    expect(
      (await f.parse<Action[]>(f.signed(cb + '/callback-pin', digits('wrong')))).some(
        (a) => a.action === 'input',
      ),
    ).toBe(false)
    expect((await f.parse<Action[]>(f.signed(cb + '/callback-pin', digits(pin)))).at(-1)?.eventUrl).toEqual([
      origin + cb + '/consent',
    ])
    const ncco = await f.parse<Action[]>(f.signed(cb + '/consent', digits('2')))
    expect(ncco.some((a) => a.action === 'record')).toBe(false)
    expect(ncco.find((a) => a.action === 'connect')?.endpoint?.[0]?.number).toBe(cfg.desk)
    expect(await f.parse(f.get(desk, f.staff))).toMatchObject({ state: 'ringing', mine: true })
  } finally {
    await f.close()
  }
})
it('holds an ambiguous outbound call across restart and reconciles a signed delivery to the original handset and case', async () => {
  const f = await fixture()
  try {
    const request = { requestId: 'wa-ambiguous' },
      desk = '/api/staff/cases/' + f.id + '/phone'
    const msg = await f.svc().invite(f.id, phone, request)
    const { callbackId } = await f.parse<{ callbackId: string }>(f.get(desk, f.staff)),
      body = { callbackId, transcription: false }
    expect(
      f
        .svc()
        .callbackControl(f.id, phone, {
          pin: msg!.match(/\b\d{7}\b/)![0],
          requestId: randomUUID(),
          at: +f.deps.clock.now(),
        }),
    ).toBe('confirmed')
    f.provider.dialGuest.mockRejectedValueOnce(Error('connection lost after submission'))
    await f.parse(f.post(desk, body, f.staff))
    expect(await f.parse(f.get(desk, f.staff))).toMatchObject({ state: 'callback_uncertain' })
    await f.restart()
    await f.parse(f.post(desk, body, f.staff))
    expect(f.provider.dialGuest).toHaveBeenCalledTimes(1)
    const data = { uuid: randomUUID(), conversation_uuid: 'CON-' + randomUUID(), from: cfg.number, to: phone }
    const url = '/api/phone/' + callbackId + '/callback-event'
    expect((await f.signed(url, { ...data, to: '491555552223', status: 'busy' })).status).toBe(204)
    expect(await f.parse(f.get(desk, f.staff))).toMatchObject({ state: 'callback_uncertain' })
    await f.signed(url, { ...data, status: 'busy' })
    expect(await f.parse(f.get(desk, f.staff))).toMatchObject({ state: 'guest_unavailable' })
    await f.svc().sync()
    await f.svc().sync()
    expect(
      f.deps.engine
        .eventsOfCase(f.id)
        .filter(
          (e) =>
            e.payload.type === 'agent.message_sent' && e.payload.text.includes('no confirmed connection'),
        ),
    ).toHaveLength(1)
    expect(await f.svc().invite(f.id, phone, request)).not.toBe(msg)
    expect(await f.parse(f.get(desk, f.staff))).toMatchObject({ state: 'guest_unavailable' })
    await f.svc().invite(f.id, phone, { requestId: 'wa-retry' })
    expect(await f.parse(f.get(desk, f.staff))).toMatchObject({ state: 'requested' })
    f.setSender('491555552224')
    expect((await f.post(desk, body, f.staff)).status).toBe(404)
    expect(f.provider.dialGuest).toHaveBeenCalledTimes(1)
  } finally {
    await f.close()
  }
})
it('offers browser audio when a WhatsApp guest requests a callback without Voice API configuration', async () => {
  const f = await fixture(false)
  try {
    const reply = await f.svc().invite(f.id, phone, { requestId: 'wa-sandbox-only' })
    expect(reply).toContain('Telephone callbacks are unavailable')
    expect(reply).toContain(origin)
    expect(f.provider.dialGuest).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

it('uses application JWT authentication and fixed case hooks for Voice API submissions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-voice-callback-key-'))
  try {
    const path = join(dir, 'fixture.key')
    writeFileSync(path, testKeys().privatePem, { mode: 0o600 })
    const f = createHarness(),
      leg = randomUUID(),
      id = randomUUID()
    const send = vi.fn<typeof fetch>(async () => Response.json({ uuid: leg }))
    const provider = phoneProvider({ ...cfg, privateKeyPath: path }, f.deps, send)
    expect(await provider.dialGuest(phone, id)).toBe(leg)
    expect(send).toHaveBeenCalledTimes(1)
    const [endpoint, init] = send.mock.calls[0]!
    expect(endpoint).toBe('https://api.nexmo.com/v1/calls')
    expect(init?.method).toBe('POST')
    expect(new Headers(init?.headers).get('authorization')).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/)
    expect(JSON.parse(String(init?.body))).toMatchObject({
      to: [{ type: 'phone', number: phone }],
      from: { type: 'phone', number: cfg.number },
      answer_url: [origin + '/api/phone/' + id + '/callback-answer'],
      answer_method: 'POST',
      event_url: [origin + '/api/phone/' + id + '/callback-event'],
      event_method: 'POST',
    })
    await expect(provider.dialGuest(cfg.number, id)).rejects.toThrow(CallbackRejected)
    send.mockResolvedValueOnce(new Response('', { status: 403 }))
    await expect(provider.dialGuest(phone, id)).rejects.toThrow(CallbackRejected)
    expect(send).toHaveBeenCalledTimes(2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each(['confirmed', 'desk confirmed', 'staff withdraws', 'guest withdraws', 'operator confirmed', 'operator unclear', 'operator guest withdraws'] as const)(
  'keeps a WhatsApp caller on the same call and scopes the ticket to both consents (%s)',
  async (scenario) => {
    const manual = scenario.startsWith('operator')
    const deskMode = scenario === 'desk confirmed'
    const withdrew = scenario.endsWith('withdraws')
    const withCarrier = scenario === 'operator confirmed'
    // A confirmed conversation with the default desk settings still requires a staff submission.
    const f = await fixture(withCarrier, false, true, scenario === 'operator confirmed' ? undefined : manual, manual || deskMode, deskMode || undefined)
    try {
      let older: string | undefined
      if (scenario === 'confirmed') {
        older = await f.svc().invite(f.id, phone)
        expect(older).toContain('/phone/')
      }
      const desk = '/api/staff/cases/' + f.id + '/phone'
      const base = desk + '/agent',
        attempt = randomUUID()
      const link = 'https://call.whatsapp.com/voice/abcdefghijklmnopqrstuv'
      const model = vi.spyOn(f.deps.engine, 'startLiveSession').mockImplementation(async (req) => {
        expect(req.authorized?.()).toBe(true)
        expect(req.onlyIfIdle).toBe(true)
        expect(req.audioOnly).toBe(true)
        expect(req.finalizeStart?.({ sessionId: 'live_test', sessionToken: 'model-fixture' })).toBe(true)
        return { ok: true, sessionId: 'live_test', sessionToken: 'model-fixture' }
      })
      expect((await f.get(base)).status).toBe(401)
      const registered = await f.parse<{ rooms: { ref: string }[] }>(f.post(base, { link }, f.staff))
      const ref = registered.rooms[0]!.ref,
        bridge = base + '/' + ref,
        input = bridge + '/guest'
      expect((await f.post(bridge + '/start', { attempt, consent: true }, f.staff)).status).toBe(404)
      expect(f.svc().agentRooms.offer(f.id, phone, 'voice')).toBe(ref)
      expect(f.svc().agentRooms.invitation(f.id, phone, ref)).toContain(link)
      expect(f.svc().agentRooms.invitation(f.id, '491555559111', ref)).toBeUndefined()
      expect(await f.parse(f.post(bridge + '/start', { attempt, consent: true }, f.staff))).toEqual({
        token: 'model-fixture',
      })
      expect((await f.post(bridge + '/start', { attempt: randomUUID(), consent: true }, f.staff)).status).toBe(
        409,
      )
      if (older) {
        const token=older.match(/\/phone\/([^\s]+)/)?.[1]
        expect(await f.parse(f.get(bridge+'/presence',{...f.staff,'x-bridge-attempt':attempt}))).toMatchObject({needsTeam:false})
        expect((await f.post('/api/phone/web/'+token+'/consent',{transcription:false})).ok).toBe(false)
      }
      const { callId } = await f.parse<{ callId: string }>(f.post(bridge + '/handover', { attempt }, f.staff))
      expect(model).toHaveBeenCalledTimes(1)
      expect(model.mock.calls[0]![0].authorized?.()).toBe(false)
      if (!manual) expect(await f.svc().invite(f.id, phone)).toBeUndefined()
      const h = { ...f.staff, 'x-bridge-attempt': attempt }
      expect(await f.parse(f.get(input + '/state', h))).toMatchObject({ notes: false })
      const decisions = f.svc().agentRooms
      decisions.consent(f.id, phone, ref, true, 3)
      decisions.consent(f.id, phone, ref, false, 6)
      decisions.consent(f.id, phone, ref, true, 5)
      decisions.consent(f.id, phone, ref, true, 6)
      const staff = desk + '/browser'
      await f.parse(f.post(staff + '/consent', { transcription: true }, f.staff))
      await f.parse(f.post(staff + '/call/join', { callId }, f.staff))
      const offerTime = Date.now() - 3_000
      let revision: string | undefined
      async function say(path: string, text: string, staffSide: boolean, atRevision = revision) {
        return f.svc().app.request(new URL(path, origin), {
          method: 'POST',
          headers: {
            ...h,
            'content-type': 'audio/wav',
            'x-turn-id': randomUUID(),
            'x-call-id': callId,
            'x-turn-capture-from': String(offerTime + (staffSide ? 0 : 1_000)),
            'x-turn-capture-until': String(offerTime + (staffSide ? 500 : 1_300)),
            ...(atRevision ? { 'x-transcription-revision': atRevision } : {}),
            ...(staffSide ? {} : { 'x-bridge-attempt': attempt }),
          },
          body: Buffer.from(text),
        })
      }
      expect(await f.parse(f.get(input + '/state', h))).toMatchObject({ notes: false })
      expect((await say(input + '/turn', 'unconsented words', false)).status).toBe(403)
      expect(f.svc().agentRooms.consent(f.id, '491555559111', ref, true, 10)).toBe(false)
      expect(f.svc().agentRooms.consent(f.id, phone, ref, true, 10)).toBe(true)
      const granted = await f.parse<{ notes: boolean; consentRevision: string }>(f.get(input + '/state', h))
      expect(granted.notes).toBe(true)
      revision = granted.consentRevision
      expect((await f.post(input + '/turn', { key: randomUUID(), text: 'Yes.' }, h)).status).toBe(415)
      expect((await say(staff + '/call/turn', 'I will send the cleaning team.', true)).status).toBe(200)
      if (withdrew) {
        const started = deferred(),
          resume = deferred()
        f.stt.mockImplementationOnce(async (bytes) => {
          started.resolve()
          await resume.promise
          return Buffer.from(bytes).toString()
        })
        const delayed = say(input + '/turn', 'This must never be saved.', false)
        await started.promise
        if (scenario === 'staff withdraws') {
          for (const allowed of [false, true])
            await f.parse(f.post(staff + '/consent', { transcription: allowed }, f.staff))
        } else {
          for (const allowed of [false, true])
            expect(f.svc().agentRooms.consent(f.id, phone, ref, allowed, allowed ? 12 : 11)).toBe(true)
        }
        resume.resolve()
        expect((await delayed).status).toBe(403)
        expect((await say(staff + '/call/turn', 'Stale staff recording', true)).status).toBe(403)
        expect((await say(input + '/turn', 'Stale guest recording', false)).status).toBe(403)
        revision = (await f.parse<{ consentRevision: string }>(f.get(input + '/state', h))).consentRevision
        expect(
          f.deps.engine
            .eventsOfCase(f.id)
            .some((e) => JSON.stringify(e.payload).includes('must never be saved')),
        ).toBe(false)
      }
      const answer = scenario === 'operator unclear' ? 'Can you hear me?' : 'Yes, please.'
      expect((await say(input + '/turn', answer, false)).status).toBe(200)
      expect((await panelView(f)).callTicketFiling?.draftReady).toBeUndefined()
      expect((await f.post(input + '/end', {}, h)).status).toBe(204)
      const expected = scenario === 'confirmed' || deskMode ? 1 : 0
      if (expected)
        expect(Object.values(f.deps.engine.world().tickets)).toMatchObject([
          { caseIds: [f.id], team: deskMode ? 'guest_comms' : 'cleaning', ...(deskMode && {status:'open'}) },
        ])
      await f.post(input + '/end', {}, h)
      expect(Object.values(f.deps.engine.world().tickets)).toHaveLength(expected)
      expect(f.stt).toHaveBeenCalledTimes(withdrew ? 3 : 2)
      if (manual) {
        expect(await f.parse(f.get(desk, f.staff))).toMatchObject({ state: 'operator_review', ticketFiling: 'operator' })
        expect((await panelView(f)).callTicketFiling).toEqual({ref,status:'operator',ticketIds:[],...(!withdrew && {draftReady:true})})
        f.advance(1000)
        const invitation = await f.svc().invite(f.id,phone)
        expect(invitation).toMatch(withCarrier ? /\b\d{7}\b/ : /\/phone\//)
        expect((await panelView(f)).callTicketFiling).toEqual({ref,status:'operator',ticketIds:[]})
        if (!withCarrier) {
          const token = invitation!.match(/\/phone\/([\w.-]+)/)![1]!
          await f.parse(f.post('/api/phone/web/'+token+'/consent',{transcription:false}))
          expect((await panelView(f)).callTicketFiling?.ref).toBe(ref)
        }
        const otherSession = f.deps.tokens.issueStaffSession(asId<StaffId>('stf-second'))
        const other = {...f, staff:{...f.staff,cookie:f.staff.cookie.split('=')[0]+'='+otherSession.sessionId}}
        const firstTab = fillPanel(f,ref), otherTab = fillPanel(other,ref)
        await Promise.all([firstTab.create(),otherTab.create()])
        expect([firstTab.getState().notice,otherTab.getState().notice].sort()).toEqual(['created','filed'])
        const [primary] = Object.values(f.deps.engine.world().tickets)
        expect(Object.values(f.deps.engine.world().tickets)).toMatchObject([{caseIds:[f.id],team:'cleaning'}])
        await f.restart()
        expect((await panelView(other)).callTicketFiling).toEqual({ref,status:'approved',ticketIds:[primary!.id]})
        const legacy = f.deps.engine.eventsOfCase(f.id).map(event => {
          const p = event.payload
          if (p.type !== 'ticket.updated' || !p.deskRequest?.primaryCall) return event
          const {id,signature} = p.deskRequest
          return {...event,payload:{...p,deskRequest:{id,signature}}}
        })
        expect(caseCallFiling(f.deps,f.id,legacy)).toMatchObject({ref,status:'approved',ticketIds:[primary!.id]})
        const again = fillPanel(other,ref)
        await again.create()
        expect(again.getState().notice).toBe('filed')
        const separate = fillPanel(other,ref,true,'Bring fresh towels','Bring a separate set of towels.')
        await separate.create()
        expect(separate.getState().notice).toBe('created')
        expect(Object.keys(f.deps.engine.world().tickets)).toHaveLength(2)
        expect((await panelView(f)).callTicketFiling?.ticketIds).toEqual([primary!.id])
        expect(f.deps.engine.eventsOfCase(f.id).some(e => e.payload.type === 'question.asked' && e.payload.bundleKey === 'phone-review/' + ref)).toBe(false)
      }
    } finally {
      await f.close()
    }
  },
)

it('keeps an already answered web phone room when a WhatsApp AI call is requested', async () => {
  const f = await fixture(false, false, true)
  try {
    const previous = await f.svc().invite(f.id, phone)
    const token = previous?.match(/\/phone\/([^\s]+)/)?.[1]
    expect(token).toBeTruthy()
    expect((await f.post('/api/phone/web/' + token + '/consent', { transcription: false })).status).toBe(200)
    expect(f.svc().agentRooms.waitForLink(f.id, phone, 'voice')).toBe(false)
    expect(
      f.svc().agentRooms.offer(f.id, phone, 'voice', 'https://call.whatsapp.com/voice/abcdefghijklmnopqrstuv'),
    ).toBeUndefined()
    expect((await f.get('/api/phone/web/' + token)).status).toBe(200)
  } finally {
    await f.close()
  }
})

it('calls staff from the recorded urgent Gemini result even if the relay tab misses the handover message', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const f = await fixture(false, false, true)
  try {
    const base = '/api/staff/cases/' + f.id + '/phone/agent'
    const attempt = randomUUID()
    vi.spyOn(f.deps.engine, 'startLiveSession').mockImplementation(async (req) => {
      req.finalizeStart?.({ sessionId: 'live_escalate', sessionToken: 'fixture' })
      return { ok: true, sessionId: 'live_escalate', sessionToken: 'fixture' }
    })
    const ref = f
      .svc()
      .agentRooms.offer(f.id, phone, 'voice', 'https://call.whatsapp.com/voice/sonlySyntheticReceiptXYZ')!
    expect((await f.post(base + '/' + ref + '/start', { attempt, consent: true }, f.staff)).status).toBe(200)
    const actor = { kind: 'system', component: 'live' } as const
    await f.deps.engine.submit([
      { actor, payload: { type: 'live.session_started', caseId: f.id, sessionId: 'live_escalate' } },
      {
        actor,
        payload: {
          type: 'live.session_completed',
          caseId: f.id,
          sessionId: 'live_escalate',
          endReason: 'needs_human',
          summary: ['The guest needs someone from the team.'],
          stillIds: [],
          clipIds: [],
          missingEvidence: [],
        },
      },
    ])
    await vi.advanceTimersByTimeAsync(5000)
    const state = await f.get(base + '/' + ref + '/guest/state', { ...f.staff, 'x-bridge-attempt': attempt })
    expect(state.status).toBe(200)
    expect(f.deps.engine.eventsOfCase(f.id).filter((e) => e.payload.type === 'case.handed_over')).toHaveLength(
      1,
    )
    expect((await f.post(base + '/' + ref + '/handover', { attempt }, f.staff)).status).toBe(200)
    expect(f.deps.engine.eventsOfCase(f.id).filter((e) => e.payload.type === 'case.handed_over')).toHaveLength(
      1,
    )
    const end = base + '/' + ref + '/end'
    expect((await f.post(end, { attempt: randomUUID() }, f.staff)).status).toBe(409)
    const headers = { ...f.staff, 'x-bridge-attempt': attempt }
    expect((await f.get(base + '/' + ref + '/guest/state', headers)).status).toBe(200)
    expect((await f.post(end, { attempt }, f.staff)).status).toBe(204)
    expect((await f.get(base + '/' + ref + '/guest/state', headers)).status).toBe(409)
    expect(await f.parse(f.get('/api/staff/cases/' + f.id + '/phone', f.staff))).toMatchObject({ state: 'unrecorded' })
    expect(Object.values(f.deps.engine.world().tickets)).toHaveLength(0)
  } finally {
    await f.close()
    vi.useRealTimers()
  }
})

it('finishes the automatic agreement when an independent desk job commits during hangup', async () => {
  const f = await fixture(false, false, false, false, true)
  const pending = deferred(), resume = deferred()
  try {
    const token = (await f.svc().invite(f.id,phone))!.match(/\/phone\/([\w.-]+)/)![1]!
    const ref = token.split('.')[0]!, guest = '/api/phone/web/'+token, staff = '/api/staff/cases/'+f.id+'/phone/browser'
    const callId = callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId!
    await f.parse(f.post(staff+'/consent',{transcription:true},f.staff))
    await f.parse(f.post(staff+'/call/join',{callId},f.staff))
    await f.parse(f.post(guest+'/consent',{transcription:true}))
    await f.parse(f.post(staff+'/call/turn',{callId,key:randomUUID(),text:'I will send the cleaning team.'},f.staff))
    await f.parse(f.post(guest+'/call/turn',{callId,key:randomUUID(),text:'Yes, please.'}))
    const submit = f.deps.engine.submit.bind(f.deps.engine)
    let held = false
    vi.spyOn(f.deps.engine,'submit').mockImplementation(async (events,condition,options) => {
      if (!held && events.some(e => e.payload.type === 'facts.asserted' && e.payload.assertions.some(a => a.key === 'phone.followup.'+ref))) {
        held = true
        pending.resolve()
        await resume.promise
      }
      return submit(events,condition,options)
    })
    const returning = f.post(staff+'/call/return',{callId},f.staff)
    await pending.promise
    const manual = fillPanel(f,ref,true,'Check lamp','Check the separate kitchen lamp.')
    manual.edit('team','maintenance')
    await manual.create()
    expect(manual.getState().notice).toBe('created')
    resume.resolve()
    expect((await returning).status).toBe(200)
    const tickets = Object.values(f.deps.engine.world().tickets)
    expect(tickets.map(row => row.team).sort()).toEqual(['cleaning','maintenance'])
    expect((await panelView(f)).callTicketFiling?.ticketIds).toEqual([tickets.find(row => row.team === 'cleaning')!.id])
  } finally {
    resume.resolve()
    await f.close()
  }
})

it('keeps an unanswered carrier invitation out of the filing panel even after it expires', async () => {
  const f = await fixture()
  try {
    expect(await f.svc().invite(f.id,phone)).toBeTruthy()
    expect((await panelView(f)).callTicketFiling).toBeUndefined()
    f.advance(31 * 60_000)
    await f.svc().sync()
    expect((await panelView(f)).callTicketFiling).toBeUndefined()
  } finally {
    await f.close()
  }
})

it('lists a guest waiting for a WhatsApp AI call in the inbox without changing the request', async () => {
  const f = await fixture(false, false, true)
  try {
    f.deps.phoneCallsWaiting = () => f.svc().callsWaiting()
    const inbox = () => f.parse<StaffInboxView>(f.mainApp.fetch(new Request(origin + '/api/staff/inbox', { headers: f.staff })))
    expect((await inbox()).calls).toEqual([])
    expect(f.svc().agentRooms.waitForLink(f.id, phone, 'voice')).toBe(true)
    const [call] = f.svc().callsWaiting()
    expect(call).toMatchObject({ caseId: f.id, kind: 'whatsapp_ai', state: 'waiting' })
    expect(Math.abs(Date.parse(call!.since) - Date.now())).toBeLessThan(60_000)
    const view = await inbox()
    expect(view.calls).toEqual([expect.objectContaining({
      caseId: f.id, kind: 'whatsapp_ai', state: 'waiting', joinPath: '/staff/case/' + f.id + '/whatsapp-call',
    })])
    expect(JSON.stringify(view.calls)).not.toContain(phone)
    expect(f.svc().agentRooms.waiting(f.id)).toEqual(['voice'])
    expect((await f.mainApp.fetch(new Request(origin + '/api/staff/inbox'))).status).toBe(401)
    await f.deps.engine.submit([{ actor: { kind: 'system', component: 'test' }, payload: { type: 'case.resolved', caseId: f.id, confirmedBy: 'guest' } }])
    expect(f.svc().callsWaiting()).toEqual([])
  } finally {
    await f.close()
  }
})

it('lists only current audio participation, with a way back after a denied mic, silent tab or restart', async () => {
  let at = Date.now()
  const now = vi.spyOn(Date, 'now').mockImplementation(() => at)
  const f = await fixture(false, false, false, false, true)
  try {
    const casePath = '/api/staff/cases/' + f.id
    const browser = casePath + '/phone/browser'
    const token = (await f.svc().invite(f.id, phone))!.match(/\/phone\/([\w.-]+)/)![1]!
    const callId = callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId!
    const audio = audioClients(f, '/api/phone/web/' + token, browser, callId)
    const listed = () => f.svc().callsWaiting().map(call => [call.kind, call.state])
    expect(listed()).toEqual([])
    await f.parse(f.post('/api/phone/web/' + token + '/consent', { transcription: false }))
    expect(listed()).toEqual([['browser', 'waiting']])
    await f.parse(f.post(browser + '/consent', { transcription: false }, f.staff))
    expect.soft(listed()).toEqual([['browser', 'waiting']])
    expect((await f.post(browser + '/call/join', { callId: 'wrong-call' }, f.staff)).status).toBe(409)
    expect.soft(listed()).toEqual([['browser', 'waiting']])

    await f.parse(f.post(browser + '/call/join', { callId }, f.staff))
    // With a denied microphone the client never opens the staff audio transport.
    expect.soft(listed()).toEqual([['browser', 'waiting']])
    expect((await audio('guest')).status).toBe(204)
    expect.soft(listed()).toEqual([['browser', 'waiting']])
    expect((await audio('staff')).ok).toBe(true)
    expect(listed()).toEqual([['browser', 'connected']])

    // A suspended tab sends no leave or heartbeat.
    at += 3_000
    expect.soft(listed()).toEqual([['browser', 'waiting']])
    expect((await audio('staff')).ok).toBe(true)
    expect(listed()).toEqual([['browser', 'connected']])
    expect((await audio('staff', '?leave=1')).ok).toBe(true)
    expect.soft(listed()).toEqual([['browser', 'waiting']])
    expect((await audio('staff')).ok).toBe(true)
    await f.restart()
    expect.soft(listed()).toEqual([['browser', 'waiting']])
    expect((await audio('staff')).ok).toBe(true)
    expect(listed()).toEqual([['browser', 'connected']])

    // The normal case desk can also return the conversation, outside the browser phone subrouter.
    expect((await f.mainApp.fetch(json('POST', casePath + '/return', {}, f.staff))).status).toBe(200)
    expect(callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId).toBeUndefined()
    expect.soft(listed()).toEqual([])
    expect.soft(await f.parse(f.get(casePath + '/phone', f.staff))).not.toMatchObject({ state: 'waiting' })
  } finally {
    now.mockRestore()
    await f.close()
  }
})

it.each(['automatic', 'desk', 'unclear', 'withdrawn'] as const)(
  'uses the live engine and contractor outbox for a phone agreement (%s)', async mode => {
    const f = await fixture(false, false, false, false, true, mode !== 'automatic')
    try {
      const guestToken = (await f.svc().invite(f.id, phone))!.match(/\/phone\/([\w.-]+)/)![1]!
      const guest = '/api/phone/web/' + guestToken, staff = '/api/staff/cases/' + f.id + '/phone/browser'
      const callId = callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId!
      await f.parse(f.post(staff + '/consent', {transcription:true}, f.staff))
      await f.parse(f.post(guest + '/consent', {transcription:true}))
      await f.parse(f.post(staff + '/call/join', {callId}, f.staff))
      const {audio} = await f.parse<{audio:{consentRevision:string;serverTime?:number}}>(f.get(guest+'/call'))
      const heard = (offset:number) => {
        const from = (audio.serverTime ?? Date.now()) - 2400 + offset
        return {'x-transcription-revision':audio.consentRevision,'x-turn-capture-from':String(from),'x-turn-capture-until':String(from+150)}
      }
      await f.parse(f.post(guest + '/call/turn', {callId,key:randomUUID(),text:'There is mud on the bathroom floor.'},heard(0)))
      await f.parse(f.post(staff + '/call/turn', {callId,key:randomUUID(),text:'I will send the cleaning team.'}, {...f.staff,...heard(400)}))
      await f.parse(f.post(guest + '/call/turn', {callId,key:randomUUID(),text:mode === 'unclear' ? 'When?' : 'Yes, please.'},heard(800)))
      if (mode === 'withdrawn') await f.parse(f.post(guest + '/consent', {transcription:false}))
      await f.parse(f.post(staff + '/call/return', {callId}, f.staff))
      await f.deps.engine.tick()
      const world = () => f.deps.engine.world()
      const jobs = () => Object.values(world().tickets)
      const sent = () => Object.values(world().effects).filter(e => e.request.to.kind === 'contractor')
      if (mode === 'unclear' || mode === 'withdrawn') {
        expect(jobs()).toHaveLength(0)
        expect(sent()).toHaveLength(0)
        expect(world().cases[f.id]?.facts['phone.followup.' + guestToken.split('.')[0]]?.value).toEqual(['review'])
        return
      }
      const [ticket] = jobs()
      expect(jobs()).toHaveLength(1)
      if (mode === 'automatic') {
        expect(ticket).toMatchObject({team:'cleaning',status:'dispatched'})
        expect(sent().map(e=>e.request.content.kind)).toContain('job_card')
        return
      }
      expect(ticket).toMatchObject({team:'guest_comms',status:'open',title:'Cleaning · There is mud on the bathroom floor.',
        brief:{problem:['Cleaning · I will send the cleaning team.', 'Guest: There is mud on the bathroom floor.']}})
      expect(f.deps.engine.eventsOfCase(f.id).map(e=>e.payload).filter(p=>p.type === 'agent.message_sent')).toContainEqual(
        expect.objectContaining({text:'We have logged your request with the service desk. Our team will review the work and keep you updated.'}))
      expect(ticket!.contractorId).toBeUndefined()
      expect(ticket!.externalId).toBeUndefined()
      expect(sent()).toHaveLength(0)
      expect(world().cases[f.id]?.facts['phone.followup.' + guestToken.split('.')[0]]?.value).toEqual(['filed',ticket!.id])
      const detail = await f.parse<{ticket:{ticketId:string}}>(f.mainApp.fetch(new Request(origin+'/api/staff/ticket-desk/'+ticket!.id,{headers:f.staff})))
      expect(detail.ticket.ticketId).toBe(ticket!.id)
      await f.restart()
      await f.deps.engine.tick()
      expect(sent()).toHaveLength(0)
      const cleaner = f.deps.directory.listContractors({team:'cleaning',buildingId:ticket!.scope.buildingId})[0]!
      const invitation = await f.parse<{code:string;role:string}>(f.mainApp.fetch(json('POST',
        '/api/staff/crew/' + cleaner.id + '/invite', {}, f.staff)))
      const login = await f.mainApp.fetch(json('POST','/api/crew/login',invitation,{'x-requested-with':'crew'}))
      expect(login.status).toBe(200)
      const crew = { cookie: login.headers.get('set-cookie')!.split(';')[0]! }
      const crewJobs = () => f.parse<{jobs:{id:string}[]}>(f.mainApp.fetch(new Request(origin+'/api/crew/jobs',{headers:crew})))
      expect((await crewJobs()).jobs).toEqual([])
      const path = '/api/staff/ticket-desk/' + ticket!.id + '/actions'
      const request = { requestId:randomUUID(),revision:deskRevision(world(),ticket!),
        action:{kind:'transfer',team:'cleaning'},note:'Send our cleaner for the agreed work.' }
      expect((await f.mainApp.fetch(json('POST',path,request,{'x-requested-with':'backoffice'}))).status).toBe(401)
      expect(sent()).toHaveLength(0)
      expect((await f.mainApp.fetch(json('POST',path,request,f.staff))).status).toBe(200)
      expect((await f.mainApp.fetch(json('POST',path,request,f.staff))).status).toBe(200)
      await f.deps.engine.tick()
      expect(jobs()).toMatchObject([{id:ticket!.id,team:'cleaning',status:'dispatched'}])
      expect(sent().filter(e=>e.request.content.kind === 'job_card')).toHaveLength(1)
      expect(jobs()[0]!.externalId).toBeTruthy()
      expect((await crewJobs()).jobs).toHaveLength(1)
    } finally { await f.close() }
  },
)

it.each([
  ['Ja, bitte schicken Sie den Techniker.', false, true],
  ['Ja, bitte, schicken Sie den Techniker.', false, true],
  ['Ja, aber schicken Sie keinen Techniker.', false, false],
  ['Ja, bitte schicken Sie die Reinigungskraft.', false, false],
  ['Ja, bitte schicken Sie den Elektriker.', false, false],
  ['Ja, bitte schicken Sie den Techniker, wenn ich zu Hause bin.', false, false],
  ['Ja, bitte schicken Sie den Techniker?', false, false],
  ['Nein.', false, false],
  ['Danke.', false, false],
  ['Ja, bitte schicken Sie den Techniker.', true, false],
] as const)('matches a guest repeating the specific desk offer (%s, intervening question %s)', async (answer, question, filed) => {
  const f = await fixture(false)
  try {
    const concern = 'Der Wasserhahn im Badezimmer tropft.'
    const turn = (speaker:'guest'|'staff', text:string, at:number) => ({speaker,text,at,reliable:true})
    const offer = 'Ich schicke heute einen Techniker, der den tropfenden Wasserhahn im Badezimmer repariert.'
    const result = await fileAgreedTurns(f.deps,f.id,asId<StaffId>('desk'),randomUUID(),[
      turn('guest',concern,1),turn('staff',offer,2),
      ...(question ? [turn('staff','Können Sie mich noch hören?',3)] : []),
      turn('guest',answer,4),turn('guest','Danke, tschüss.',5),
    ],false,{deskIntake:true})
    expect(result.state).toBe(filed ? 'filed' : 'review')
    if (filed) expect(Object.values(f.deps.engine.world().tickets)).toMatchObject([{team:'guest_comms',
      title:'Maintenance · ' + concern, brief:{problem:['Maintenance · ' + offer,'Guest: ' + concern]}}])
    else expect(Object.values(f.deps.engine.world().tickets)).toHaveLength(0)
  } finally { await f.close() }
})
