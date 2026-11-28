import { createHash, createHmac, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { asId, type RedactedText, type ReservationId } from '@core/contracts'
import { createHarness } from '../http/test-support'
import { callLifecycle } from '../voice-handover/coordinator'
import { createCasePhoneHandoff } from './index'
import { type PhoneConfig } from './provider'
import { filePhoneAgreements } from './filing'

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
async function fixture(pstn = true) {
  const h = createHarness({ env: { PUBLIC_BASE_URL: origin } }),
    deps = h.deps
  deps.redactor = { generic: (s) => s as RedactedText, forReservation: () => (s) => s as RedactedText }
  const id = await deps.engine.openCase({
    reservationId: asId<ReservationId>('r_now'),
    channel: 'whatsapp',
    language: 'en',
  })
  const dir = mkdtempSync(join(tmpdir(), 'arbio-phone-test-'))
  const provider = { transcript: vi.fn(async () => transcript()), hangup: vi.fn(async () => {}) }
  const stt = vi.fn(async (bytes: Uint8Array) => Buffer.from(bytes).toString())
  let verified = phone
  const start = () =>
    createCasePhoneHandoff({
      deps,
      directory: dir,
      config: pstn ? cfg : undefined,
      provider,
      resolveSender: () => verified,
      transcribe: stt,
    })
  let svc = start()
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
    restart: async () => {
      await svc.close()
      svc = start()
    },
    close: async () => {
      await svc.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
type Action = {
  action: string
  text?: string
  channels?: number
  eventUrl?: string[]
  transcription?: { eventUrl: string[] }
  endpoint?: { number: string; dtmfAnswer?: string; onAnswer: { url: string } }[]
}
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
  const f = await fixture(false)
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
      return f
        .svc()
        .app.request(new URL(path + '/call/turn?' + metadata, origin), {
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
    expect((await turn(guest, 'This is private')).status).toBe(403)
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
    await f.parse(f.post(staff + '/call/return', { callId }, f.staff))
    expect(Object.values(f.deps.engine.world().tickets)).toMatchObject([
      { caseIds: [f.id], team: 'cleaning' },
    ])
    const receipt = await f.parse<Record<string,unknown>>(f.get(guest))
    expect(receipt).toMatchObject({state:'filed'})
    expect(receipt).not.toHaveProperty('tickets')
    expect((await f.get(guest + '/call')).status).toBe(401)
    expect(f.stt).toHaveBeenCalledTimes(2)
    expect((await f.get('/api/g/' + token + '/cases/' + f.id + '/call')).status).toBe(404)
  } finally {
    await f.close()
  }
})

it('a second phone agreement for the same work preserves one job, while a different scope reaches staff', async () => {
  const f = await fixture()
  try {
    const file = (work: string) => filePhoneAgreements(f.deps, f.id, asId('operator'), randomUUID(), transcript(work))
    const first = await file('I will send the cleaning team.')
    expect(first.state).toBe('filed')
    expect(await file('I will send the cleaning team.')).toEqual(first)
    expect(await file('I will send the cleaning team to a different apartment.')).toMatchObject({state:'review'})
    expect(Object.values(f.deps.engine.world().tickets)).toHaveLength(1)
  } finally { await f.close() }
})
it('records only the verified caller’s own explicit refund request and withdrawal without authorizing payment', async () => {
  const f = await fixture()
  try {
    const file = (staff: string, guest: string) => filePhoneAgreements(f.deps,f.id,asId('operator'),randomUUID(),transcript(staff,guest))
    await file('I will refund you.','Yes, please.')
    const guests = () => f.deps.engine.world().cases[f.id].transcript.filter(m => m.from === 'guest').map(m => m.text)
    expect(guests()).toEqual([])
    await file('I will check with my team.','Can I get a refund?')
    await file('I will check with my team.',"I don't want a refund.")
    expect(guests()).toEqual(['Can I get a refund?', "I don't want a refund."])
    expect(f.deps.engine.world().cases[f.id].compensation).toEqual([])
  } finally { await f.close() }
})

it('relays audio without recording on the private call, rejects another operator and stops after scope revocation', async () => {
  const f = await fixture(false)
  try {
    const token=(await f.svc().invite(f.id,phone))!.match(/\/phone\/([\w.-]+)/)![1]
    const guest='/api/phone/web/'+token,staff='/api/staff/cases/'+f.id+'/phone/browser'
    const callId=callLifecycle(f.deps.engine.eventsOfCase(f.id)).callId!
    const connection={guest:randomUUID(),staff:randomUUID()}
    const packet = (role:'guest'|'staff', n:number, bytes:Uint8Array, extra:Record<string,string> = {}) =>
      f.svc().app.request(new URL((role==='guest'?guest:staff)+'/call/audio',origin),{
        method:'POST',headers:{...(role==='staff'?f.staff:{}),'x-requested-with':'backoffice','content-type':'audio/l16;rate=24000;channels=1',
          'x-call-id':callId,'x-audio-connection':connection[role],'x-audio-sequence':String(n),'x-audio-cursor':'0',...extra},
        body:Buffer.from(bytes)
      })
    await f.parse(f.post(staff+'/consent',{transcription:false},f.staff))
    await f.parse(f.post(guest+'/consent',{transcription:false}))
    await f.parse(f.post(staff+'/call/join',{callId},f.staff))
    const empty=Buffer.alloc(0)
    expect((await packet('guest',1,empty)).status).toBe(204)
    expect((await packet('staff',1,Uint8Array.of(1,2))).status).toBe(204)
    expect((await packet('staff',2,empty,{cookie:''})).status).toBe(401)
    const foreign=f.deps.tokens.issueStaffSession(asId('other')).sessionId
    expect((await packet('staff',2,empty,{cookie:'arbio_staff='+foreign})).status).toBe(401)
    expect((await packet('guest',2,empty,{'x-call-id':'wrong'})).status).toBe(401)
    expect((await packet('guest',2,empty,{origin:'https://other.invalid'})).status).toBe(403)
    await new Promise(resolve=>setTimeout(resolve,35))
    const receive=await packet('guest',2,Uint8Array.of(3,4))
    expect(await receive.arrayBuffer()).toEqual(Uint8Array.of(1,2).buffer)
    const before=f.deps.engine.eventsOfCase(f.id)
    expect(before.some(e=>e.payload.type==='guest.media_received' || e.payload.type==='guest.message_received' || e.payload.type==='staff.message_sent')).toBe(false)
    expect(f.stt).not.toHaveBeenCalled()
    f.setSender('447700900098')
    expect((await packet('guest',3,empty)).status).toBe(401)
    expect((await packet('staff',3,empty)).status).toBe(401)
    expect(f.deps.engine.eventsOfCase(f.id)).toEqual(before)
  } finally { await f.close() }
})
