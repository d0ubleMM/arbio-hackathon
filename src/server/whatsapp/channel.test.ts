import { crewAnalysisBudget } from '../crew/analysis-budget'
import { signedWebhookFixture, TEST_SIGNATURE_SECRET } from '@adapters/vonage/testing'
import {execFileSync,spawnSync} from 'node:child_process'
import {crewTicketRef} from './crew'
import {enrolledCrew} from './crew-config'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createLocalSpeechToText } from '@adapters/gradium/offline-stt'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  asId,
  isoTime,
  type CaseId,
  type HttpDeps,
  type GuestVideoEntry,
  type LiveInspectionService,
  type MessageId,
  type MockVerificationService,
  type VerificationPurpose,
  type StaffId,
  type TicketId,
  type ContractorId,
} from '@core/contracts'
import { SERVICE_VOUCHER } from '@core/contracts/service-recovery'
import { compareTicketUrgency } from '../../core/ticket-urgency'
import { ticketRow } from '../../core/visibility/staff-rows'
import { viewDeps } from '../http/guards'
import { visibilityApi } from '@core/visibility'
import { reconcilerApi } from '@core/reconciler'
import { knowledgeApi } from '@core/knowledge'
import { selectAdapters } from '../http/wiring/adapters'
import { decisionApi } from '@core/decision'
import { createEngine, createIdGenerator } from '../engine'
import { coreModules } from '../engine/core-modules'
import { fakeCore, testDeps } from '../engine/test-support'
import { createHarness } from '../http/test-support'
import { createApp } from '../http/app'
import { createCasePhoneHandoff } from '../phone-handoff'
import { createSqliteEventStore } from '../store'
import { checkArrivalDeadlines } from '../crew/arrival'
import * as repairImport from '../pilot/repair-import'
import { openWhatsApp } from './index'
import { fingerprint } from './store'
import { deskWhatsAppConfig, SendError, whatsappConfig, type WhatsAppConfig } from './provider'
import { encodeWav } from '@adapters/gradium/audio'

const handset = '447700900091'
const sender = '447700900092'
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function service(
  existing?: string,
  override?: Partial<WhatsAppConfig>,
  attempt?: (phone: string, body: string, ref: string) => Promise<string>,
  realDispatch=false,
  transport:Parameters<typeof openWhatsApp>[3]={},
  fullDecision=false,
  live?:LiveInspectionService,
) {
  const dir = existing ?? mkdtempSync(join(tmpdir(), 'arbio-whatsapp-'))
  if (!existing) cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const ids = createIdGenerator()
  const store = createSqliteEventStore({ path: join(dir, 'events.sqlite'), ids })
  const core = fullDecision ? coreModules() : {
    ...fakeCore({
      decisionReact: (world, event, deps) =>
        event.payload.type === 'ticket.work_reported' ? decisionApi.react(world, event, deps) : [],
    }),
    visibility: visibilityApi,
    ...(realDispatch ? {reconciler:reconcilerApi,knowledge:knowledgeApi} : {}),
  }
  const { deps, clock } = testDeps({ core, store, live, liveFeature:!!live })
  deps.ids = ids
  const harness = createHarness({ demo: false, env: { DATA_DIR: dir, PUBLIC_BASE_URL: 'https://arbio.test' } })
  if(realDispatch) deps.channels.contractor=selectAdapters(harness.deps.config,{clock,logger:deps.logger},{ticketDesk:true}).contractor
  delete deps.sinks.tickets
  const engine = createEngine(deps)
  await engine.start()
  const stay = deps.directory
    .listReservations()
    .find((r) => r.status === 'in_house' && Date.parse(r.checkOut) > +deps.clock.now())!
  const http: HttpDeps = {
    ...harness.deps,
    clock: deps.clock,
    ids,
    directory: deps.directory,
    engine,
    tokens: deps.security.tokens,
    redactor: deps.security.redactor,
    core: { visibility: visibilityApi, knowledge: core.knowledge },
  }
  const sent: Array<{ phone: string; text: string; ref: string; id: string }> = []
  const send =
    attempt ??
    (async (phone, text, ref) => {
      const id = randomUUID()
      sent.push({ phone, text, ref, id })
      return id
    })
  const phone = vi.fn(async (_case: CaseId, _number: string, _callback?:{requestId:string}):Promise<string|undefined> => 'AUDIO ROOM')
  const cfg: WhatsAppConfig = {
    sandbox: true,
    apiKey: 'fixture',
    apiSecret: 'fixture',
    applicationId: '',
    privateKeyPath: '',
    signatureSecret: TEST_SIGNATURE_SECRET,
    whatsappNumber: sender,
    testPhone: handset,
    testStay: stay.id,
    ...override,
  }
  const channel = openWhatsApp(http, store, cfg, { send, phone,...transport })
  const app = createApp({
    ...http,
    guestWhatsApp: channel.guestWhatsApp,
    mount: [
      { path: '/webhooks/whatsapp', app: channel.app },
      { path: '/api/guest-video/whatsapp', app: channel.app },
      { path: '/api/staff/whatsapp', app: channel.app },
    ],
  },{crewJobLink:channel.crewJobLink})
  const operator = asId<StaffId>('staff-test')
  const headers = {
    'content-type': 'application/json',
    cookie: 'arbio_staff=' + http.tokens.issueStaffSession(operator).sessionId,
    'x-requested-with': 'backoffice',
  }
  const callback = async (kind: string, value: unknown, secret = TEST_SIGNATURE_SECRET) => {
    const result = await app.request('/webhooks/whatsapp/' + kind, signedWebhookFixture(value, { secret }))
    await channel.flush()
    return result
  }
  const incoming = (text: string, uuid = randomUUID(), extra: Record<string, unknown> = {}) => ({
    channel: 'whatsapp',
    from: handset,
    to: sender,
    message_uuid: uuid,
    timestamp: deps.clock.now().toISOString(),
    message_type: 'text',
    text,
    ...extra,
  })
  async function staff(id: CaseId, text: string, messageId: MessageId = ids.next('message')) {
    if (engine.world().cases[id]?.owner.kind !== 'staff')
      await engine.submit([
        {
          actor: { kind: 'staff', staffId: operator },
          payload: { type: 'case.taken_over', caseId: id, staffId: operator },
        },
      ])
    await engine.submit([
      {
        actor: { kind: 'staff', staffId: operator },
        payload: { type: 'staff.message_sent', caseId: id, staffId: operator, messageId, text },
      },
    ])
  }
  let closed = false
  async function close() {
    if (!closed) {
      closed = true
      await channel.stop()
      await engine.stop()
    }
  }
  cleanups.push(close)
  function fixtureCode(id: CaseId, purpose: VerificationPurpose) {
    const pending = deps.verificationRequests.find(id,purpose)
    if (!pending) throw Error('The synthetic verification has no pending provider request')
    return (deps.channels.verification as MockVerificationService).codeFor(pending.requestId)!
  }
  return { dir, app, headers, channel, engine, http, stay, callback, incoming, sent, phone, staff, close, clock, fixtureCode }
}

it('keeps the desk available when the optional WhatsApp channel is absent or incomplete', () => {
  const logger = { warn: vi.fn() }
  expect(deskWhatsAppConfig({}, logger)).toBeUndefined()
  expect(logger.warn).not.toHaveBeenCalled()
  const env = { ARBIO_WHATSAPP: '1', VONAGE_WHATSAPP_SANDBOX: '1', VONAGE_WHATSAPP_NUMBER: sender,
    VONAGE_API_KEY: 'fixture', VONAGE_API_SECRET: 'fixture' }
  expect(deskWhatsAppConfig(env, logger)).toBeUndefined()
  expect(logger.warn).toHaveBeenLastCalledWith('start.whatsapp_disabled', { reason: 'missing_signature_secret' })
  const signed = { ...env, VONAGE_SIGNATURE_SECRET: TEST_SIGNATURE_SECRET }
  expect(deskWhatsAppConfig({ ...signed, ARBIO_WHATSAPP_CREW_PHONES: 'invalid' }, logger)).toBeUndefined()
  expect(logger.warn).toHaveBeenLastCalledWith('start.whatsapp_disabled', { reason: 'invalid_configuration' })
  expect(deskWhatsAppConfig(signed, logger)?.signatureSecret).toBe(TEST_SIGNATURE_SECRET)
})

it.each([true, false])('requires a configured signature secret and verifies both callback types (sandbox=%s)', async (sandbox) => {
  const env = {
    ARBIO_WHATSAPP: '1',
    VONAGE_WHATSAPP_SANDBOX: sandbox ? '1' : '0',
    VONAGE_WHATSAPP_NUMBER: sender,
    VONAGE_API_KEY: 'fixture',
    VONAGE_API_SECRET: 'fixture',
    VONAGE_APPLICATION_ID: 'fixture',
    VONAGE_PRIVATE_KEY_PATH: 'fixture',
    ARBIO_WHATSAPP_WEBHOOK_KEY: 'old-url-credential-no-longer-used',
  }
  expect(() => whatsappConfig(env)).toThrow('VONAGE_SIGNATURE_SECRET')
  expect(whatsappConfig({ ...env, VONAGE_SIGNATURE_SECRET: TEST_SIGNATURE_SECRET })?.signatureSecret).toBe(TEST_SIGNATURE_SECRET)
  const unconfigured = await service(undefined, { sandbox, signatureSecret: undefined })
  const configured = await service(undefined, { sandbox })
  for (const kind of ['inbound', 'status']) {
    const path = '/webhooks/whatsapp/' + kind
    expect((await unconfigured.app.request(path, signedWebhookFixture({}))).status).toBe(401)
    expect((await configured.app.request(path, { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await configured.app.request(path, signedWebhookFixture({}))).status).toBe(400)
  }
})

it('files WhatsApp directly into the desk, de-duplicates simultaneous deliveries and restart, and routes service, video, and phone through the same case', async () => {
  const h = await service(),
    initial = h.incoming('Meine Heizung ist kalt.')
  expect((await h.callback('inbound', initial, 'bad')).status).toBe(401)
  await h.callback('inbound', { ...initial, to: '447700900099' })
  await h.callback('inbound', { ...initial, from: '447700900099' })
  expect(Object.keys(h.engine.world().cases)).toHaveLength(0)
  expect(
    (await Promise.all([h.callback('inbound', initial), h.callback('inbound', initial)])).map((r) => r.status),
  ).toEqual([200, 200])
  await h.channel.flush()
  const [cs] = Object.values(h.engine.world().cases)
  expect(cs?.channel).toBe('whatsapp')
  expect(cs?.reservationId).toBe(h.stay.id)
  expect(Object.values(h.engine.world().tickets)).toMatchObject([
    { caseIds: [cs!.id], team: 'guest_comms', scope: { level: 'reservation' } },
  ])
  expect(cs?.transcript.filter((t) => t.from === 'guest')).toHaveLength(1)
  expect(h.sent.filter((s) => s.text.includes('Thermostat') && s.text.includes('#invite='))).toHaveLength(1)
  expect(h.channel.senderForCase(cs!.id)).toBe(handset)
  const call = h.incoming('ANRUF')
  await Promise.all([h.callback('inbound', call), h.callback('inbound', call)])
  expect(h.phone).toHaveBeenCalledTimes(1)
  expect(h.phone).toHaveBeenCalledWith(cs!.id, '+' + handset)
  await h.callback('inbound', h.incoming('VIDEO'))
  await h.staff(cs!.id, 'Unser Team bringt die Decke.')
  await h.staff(cs!.id, 'PRIVATE CALL UTTERANCE', asId<MessageId>('call-web-private-test'))
  await h.channel.flush()
  expect(h.sent.map((s) => s.text)).toContain('Unser Team bringt die Decke.')
  expect(h.sent.map((s) => s.text)).not.toContain('PRIVATE CALL UTTERANCE')
  const video = h.sent.find((s) => s.text.includes('#invite='))!
  const url = new URL(video.text.slice(video.text.indexOf('https://')))
  expect(url.pathname).toBe('/live/')
  expect(url.hash).toMatch(/^#invite=[A-Za-z0-9_-]{43}$/)
  const ack = h.sent[0]!
  await h.callback('status', {
    channel: 'whatsapp',
    from: sender,
    to: handset,
    message_uuid: ack.id,
    client_ref: ack.ref,
    status: 'delivered',
  })
  await h.callback('status', {
    channel: 'whatsapp',
    from: sender,
    to: handset,
    message_uuid: ack.id,
    client_ref: ack.ref,
    status: 'submitted',
  })
  const status = await h.app.request('/api/staff/whatsapp', { headers: h.headers })
  const summary = await status.json() as { inboundCalling: string; deliveries: unknown[] }
  expect(summary.inboundCalling).toBe('sandbox')
  expect(summary.deliveries).toContainEqual({
    state: 'delivered',
    count: 1,
  })
  await h.close()
  const again = await service(h.dir)
  await again.callback('inbound', initial)
  await again.callback('inbound', call)
  await again.channel.flush()
  expect(Object.values(again.engine.world().tickets)).toHaveLength(1)
  expect(again.sent).toHaveLength(0)
  expect(again.phone).not.toHaveBeenCalled()
})

it('requires a private stay invitation for unpaired production-style guests and prevents reuse on a second handset', async () => {
  const h = await service(undefined, { testPhone: undefined, testStay: undefined })
  await h.callback('inbound', h.incoming('Hallo'))
  await h.channel.flush()
  expect(Object.keys(h.engine.world().cases)).toHaveLength(0)
  expect((await h.app.request('/api/staff/whatsapp/invite', { method: 'POST' })).status).toBe(403)
  const res = await h.app.request('/api/staff/whatsapp/invite', {
    method: 'POST',
    headers: h.headers,
    body: JSON.stringify({ reservationId: h.stay.id }),
  })
  expect(res.status).toBe(200)
  const invite = new URL(((await res.json()) as { url: string }).url).searchParams.get('text')!
  await h.callback('inbound', h.incoming(invite))
  await h.callback('inbound', h.incoming(invite, randomUUID(), { from: '447700900099' }))
  await h.callback('inbound', h.incoming('Foreign case', randomUUID(), { from: '447700900099' }))
  expect(Object.keys(h.engine.world().cases)).toHaveLength(0)
  await h.callback('inbound', h.incoming('Bitte um Hilfe.'))
  expect(Object.keys(h.engine.world().cases)).toHaveLength(1)
})

it('continues independent messages after an ambiguous send, without duplicating a submission with unknown delivery', async () => {
  let attempts = 0
  const h = await service(undefined, undefined, async () => {
    if (++attempts === 1) throw new SendError('unknown')
    return randomUUID()
  })
  await h.callback('inbound', h.incoming('Reservierungsfrage'))
  await h.channel.flush()
  const cs = Object.values(h.engine.world().cases)[0]!
  await h.staff(cs.id, 'We will check your reservation.')
  await h.channel.flush()
  const res = await h.app.request('/api/staff/whatsapp', { headers: h.headers })
  expect(((await res.json()) as { deliveries: unknown[] }).deliveries).toEqual(
    expect.arrayContaining([
      { state: 'uncertain', count: 1 },
      { state: 'submitted', count: 1 },
    ]),
  )
  expect(attempts).toBe(2)
})

it('delivers future replies to the newly paired handset on the same case and never replays the previous conversation', async () => {
  const open = { testPhone: undefined, testStay: undefined }
  const h = await service(undefined, open)
  const second = '447700900093'
  async function pair(number: string) {
    const r = await h.app.request('/api/staff/whatsapp/invite', {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ reservationId: h.stay.id }),
    })
    const text = new URL(((await r.json()) as { url: string }).url).searchParams.get('text')!
    await h.callback('inbound', h.incoming(text, randomUUID(), { from: number }))
  }
  await pair(handset)
  await h.callback('inbound', h.incoming('The light is out.'))
  const id = Object.values(h.engine.world().cases)[0]!.id
  await h.staff(id, 'Only the original handset should see this historical note.')
  await h.channel.flush()
  h.clock.set(new Date(+h.clock.now() + 25 * 3_600_000))
  h.headers.cookie = 'arbio_staff=' + h.http.tokens.issueStaffSession(asId<StaffId>('staff-test')).sessionId
  await h.staff(id, 'Please confirm the current appointment with guest services.')
  await pair(second)
  expect(h.channel.senderForCase(id)).toBe(second)
  expect(h.sent.filter((s) => s.phone === second).map((s) => s.text)).not.toContain(
    'Only the original handset should see this historical note.',
  )
  const deskStatus = await h.app.request('/api/staff/whatsapp', {headers: h.headers})
  expect(await deskStatus.json()).toMatchObject({issues: expect.arrayContaining([
    expect.objectContaining({caseId: id, state: 'held', reason: 'handset_changed'}),
  ])})
  expect(h.sent.some(s => s.text === 'Please confirm the current appointment with guest services.')).toBe(false)
  await h.close()
  const again = await service(h.dir, open)
  await again.callback('inbound', again.incoming('Can the team come today?', randomUUID(), { from: second }))
  await again.staff(id, 'The team is available tomorrow.')
  await again.channel.flush()
  expect(Object.keys(again.engine.world().cases)).toEqual([id])
  expect(again.sent.find((s) => s.text === 'The team is available tomorrow.')?.phone).toBe(second)
})

it('recovers a durably acknowledged message after a long outage without contacting a handset outside its service window', async () => {
  const h = await service()
  const msg = h.incoming('Die Heizung ist ausgefallen.')
  const received = await h.app.request('/webhooks/whatsapp/inbound', signedWebhookFixture(msg))
  expect(received.status).toBe(200)
  expect(Object.keys(h.engine.world().cases)).toHaveLength(0)
  await h.close()
  const restored = await service(h.dir)
  restored.clock.set(new Date(+restored.clock.now() + 50 * 3600_000))
  await restored.channel.flush()
  expect(Object.values(restored.engine.world().tickets)).toHaveLength(1)
  expect(restored.sent).toHaveLength(0)
})

it('drops a queued discount after withdrawal and never sends it for a later unrelated request', async () => {
  const delivered: string[] = []
  let throttled = true
  const h = await service(undefined, undefined, async (_number, body) => {
    if (body.includes('Nachlass') && throttled) throw new SendError('retry', 429)
    delivered.push(body)
    return randomUUID()
  })
  await h.callback('inbound', h.incoming('I would like a refund.'))
  const cs = Object.values(h.engine.world().cases)[0]!
  await h.engine.submit([
    {
      actor: { kind: 'system', component: 'policy' },
      payload: {
        type: 'agent.message_sent',
        caseId: cs.id,
        messageId: asId<MessageId>('legacy-refund-offer'),
        kind: 'offer',
        text: 'Dein Nachlass beträgt zehn Euro.',
      },
    },
  ])
  await h.channel.flush()
  await h.callback('inbound', h.incoming('I do not want a refund.'))
  await h.callback('inbound', h.incoming('I would like a refund.'))
  throttled = false
  h.clock.set(new Date(+h.clock.now() + 300_000))
  await h.channel.flush()
  expect(delivered.join(' ')).not.toContain('Nachlass')
})

async function whatsappPlanScenario(fullDecision = false) {
  const h = fullDecision ? await service(undefined, { testLanguage: 'de' }, undefined, false, {}, true) : await service()
  await h.callback('inbound', h.incoming('Die Heizung bleibt kalt.'))
  const cs = Object.values(h.engine.world().cases).find(c => c.channel === 'whatsapp' && c.reservationId === h.stay.id)!
  const planId = h.http.ids.next('plan')
  const base = +h.clock.now()
  const slot = (a: number, b: number) =>
    new Date(base + a * 60_000).toISOString() + '/' + new Date(base + b * 60_000).toISOString()
  const windows = [slot(1,3),slot(4,8)]
  async function propose(version: number) {
    await h.engine.submit([{actor:{kind:'system',component:'fixture'},payload:{
      type:'plan.proposed',caseId:cs.id,planId,version,understanding:[],basedOnFacts:[],findingMediaIds:[],
      steps:[{id:'visit',kind:'dispatch',label:'Heizung prüfen, Variante '+version}],
      asks:[
        {id:'access',kind:'entry_consent',question:'Darf die Technik in deiner Abwesenheit hinein?',options:[
          {id:'guest_present',label:'Nur wenn ich da bin'},{id:'entry_consented',label:'Ja, auch wenn ich nicht da bin'}]},
        {id:'presence_window',kind:'presence_window',question:'Welches Zeitfenster passt?',options:windows.map((id,i)=>({id,label:'Fenster '+(i+1)}))},
      ],
    }}])
    await h.channel.flush()
  }
  const latest = (part:string) => {
    const sent = h.sent.findLast(m=>m.text.includes(part))
    expect(sent, 'missing sent prompt: '+part).toBeDefined()
    return sent!
  }
  const reply = (text:string, sent:{id:string}, uuid=randomUUID()) =>
    h.callback('inbound',h.incoming(text,uuid,{context:{message_uuid:sent.id}}))
  const events = () => h.engine.eventsOfCase(cs.id).map(e=>e.payload)
  return {h,cs,planId,base,windows,propose,latest,reply,events}
}

it('hands a quoted WhatsApp plan to reception without confirming or changing it', async () => {
  const s = await whatsappPlanScenario()
  await s.propose(1)
  const question = s.latest('Darf die Technik')
  const id = randomUUID()
  await s.reply('Ich will mit einem Menschen sprechen.',question,id)
  await s.reply('Ich will mit einem Menschen sprechen.',question,id)
  const events = s.events()
  expect(events.filter(e=>e.type==='human.requested')).toHaveLength(1)
  expect(events.filter(e=>e.type==='plan.confirmed' || e.type==='plan.correction_requested')).toHaveLength(0)
  expect(s.h.engine.world().cases[s.cs.id]?.plan?.status).toBe('proposed')
  expect(s.h.phone).not.toHaveBeenCalled()
})

async function requestReceptionFromQuote(h: Awaited<ReturnType<typeof service>>, caseId: CaseId, promptId: string) {
  const message = h.incoming('Ich will mit einem Menschen sprechen.', randomUUID(), { context: { message_uuid: promptId } })
  const responses = await Promise.all([h.callback('inbound', message), h.callback('inbound', message)])
  expect(responses.map(response => response.status)).toEqual([200, 200])
  const events = h.engine.eventsOfCase(caseId).map(event => event.payload)
  expect(events.filter(event => event.type === 'human.requested')).toHaveLength(1)
  expect(events.filter(event => event.type === 'compensation.answered' || event.type === 'verification.completed')).toHaveLength(0)
  expect(h.engine.world().cases[caseId]?.wantsHuman).toBe(true)
  expect(h.phone).not.toHaveBeenCalled()
}

it('hands a quoted WhatsApp refund offer to reception once without accepting it', async () => {
  const h = await service(undefined, { testLanguage: 'de' })
  await h.callback('inbound', h.incoming('Ich möchte eine Erstattung.'))
  const caseId = Object.values(h.engine.world().cases)[0]!.id
  await offerWhatsAppRefund(h, caseId)
  const offer = h.sent.findLast(out => out.text.includes('ANNEHMEN'))!
  expect(offer.text).toContain('23,45 €')
  await requestReceptionFromQuote(h, caseId, offer.id)
  expect(h.engine.world().cases[caseId]?.compensation).toMatchObject([{ status: 'offered' }])
})

it('hands a quoted WhatsApp OTP question to reception once without using a verification attempt', async () => {
  const h = await service(undefined, { testLanguage: 'de' })
  await h.callback('inbound', h.incoming('Meine Heizung bleibt kalt.'))
  const caseId = Object.values(h.engine.world().cases)[0]!.id
  const purpose = 'change_reservation'
  expect(await h.engine.startVerification({ caseId, purpose })).toEqual({ ok: true })
  await h.channel.flush()
  const question = h.sent.findLast(out => out.text.includes('SMS-Code'))!
  expect(question).toBeDefined()
  await requestReceptionFromQuote(h, caseId, question.id)
  expect(h.engine.world().cases[caseId]?.verifications).toMatchObject([{ purpose, status: 'requested', attempts: 0 }])
})

it('collects typed WhatsApp access and window choices and accepts only the delivered final review', async () => {
  const s = await whatsappPlanScenario()
  await s.propose(1)
  const first = s.latest('Darf die Technik')
  await s.reply('2',first)
  const time = s.latest('Welches Zeitfenster')
  await s.reply('14–15',time)
  expect(s.h.sent.at(-1)?.text).toContain('Für welchen Tag')
  expect(s.events().some(e=>e.type==='plan.confirmed')).toBe(false)
  await s.reply('Ja',first)
  expect(s.events().filter(e=>e.type==='plan.confirmed')).toHaveLength(0)
  await s.reply('1',s.latest('Welches Zeitfenster'))
  const review = s.latest('gesamte Plan')
  expect(review.text).toContain('Ja, auch wenn ich nicht da bin')
  await s.reply('Ja',time)
  expect(s.events().filter(e=>e.type==='plan.confirmed')).toHaveLength(0)
  const current = s.latest('gesamte Plan')
  const uuid = randomUUID()
  await s.reply('Ja',current,uuid)
  await s.reply('Ja',current,uuid)
  expect(s.events().filter(e=>e.type==='plan.confirmed')).toEqual([{
    type:'plan.confirmed',caseId:s.cs.id,planId:s.planId,version:1,answers:{access:'entry_consented',presence_window:s.windows[0]},
  }])
  expect(s.events().some(e=>e.type==='verification.completed' && e.ok)).toBe(false)
  expect(s.h.engine.world().cases[s.cs.id]!.facts['access.mode']?.value).not.toBe('entry_consented')
})

it('rejects expired WhatsApp plan windows and stale versions and records a correction on the replacement', async () => {
  const s = await whatsappPlanScenario()
  await s.propose(1)
  await s.reply('1',s.latest('Darf die Technik'))
  await s.reply('1',s.latest('Welches Zeitfenster'))
  const oldReview = s.latest('gesamte Plan')
  s.h.clock.set(new Date(s.base + 3 * 60_000))
  await s.reply('Ja',oldReview)
  expect(s.events().some(e=>e.type==='plan.confirmed')).toBe(false)
  const remaining = s.latest('Welches Zeitfenster')
  expect(remaining.text).toMatch(/\n2\. /)
  expect(remaining.text).not.toMatch(/\n1\. /)
  await s.propose(2)
  await s.reply('Ja',oldReview)
  expect(s.events().some(e=>e.type==='plan.confirmed')).toBe(false)
  await s.reply('1',s.latest('Darf die Technik'))
  await s.reply('2',s.latest('Welches Zeitfenster'))
  await s.reply('Nein',s.latest('gesamte Plan'))
  const reason = 'Bitte erst am Dienstag kommen.'
  await s.reply(reason,s.latest('Was soll am Plan geändert werden?'))
  expect(s.events().filter(e=>e.type==='plan.correction_requested')).toEqual([{
    type:'plan.correction_requested',caseId:s.cs.id,planId:s.planId,version:2,text:reason,
  }])
  expect(s.events().some(e=>e.type==='plan.confirmed')).toBe(false)
})

function humanFacingLedger(h: Awaited<ReturnType<typeof service>>, id: CaseId) {
  return h.engine.eventsOfCase(id).flatMap(({payload}) => {
    if (payload.type === 'guest.message_received' || payload.type === 'agent.message_sent' || payload.type === 'staff.message_sent')
      return [payload.text]
    if (payload.type === 'ticket.created') return [payload.title,payload.guestLabel,...payload.brief.problem]
    if (payload.type === 'plan.correction_requested') return [payload.text]
    return []
  }).join('\n')
}

it('opens an English door-code service case while keeping the reported digits out of the ledger and title', async () => {
  const h = await service(undefined, {testLanguage:'en'})
  expect((await h.callback('inbound',h.incoming('The door code 1234 doesn’t work'))).status).toBe(200)
  const cases = Object.values(h.engine.world().cases)
  const tickets = Object.values(h.engine.world().tickets)
  expect(cases).toHaveLength(1)
  expect(tickets).toHaveLength(1)
  expect(tickets[0]!.caseIds).toContain(cases[0]!.id)
  expect(tickets[0]!.title).toMatch(/door/i)
  expect(tickets[0]!.title).toMatch(/work/i)
  const guest = h.engine.eventsOfCase(cases[0]!.id).map(e=>e.payload).filter(e=>e.type==='guest.message_received')
  expect(guest).toHaveLength(1)
  expect(guest[0]!.text).toMatch(/door.*work/i)
  expect(humanFacingLedger(h,cases[0]!.id)).not.toContain('1234')
  expect(tickets[0]!.title).not.toContain('1234')
})

it.each([true,false])('records a German door-code complaint in the existing case with an outstanding plan = %s', async hasPlan => {
  const s = await whatsappPlanScenario()
  if (hasPlan) await s.propose(1)
  await s.h.callback('inbound',s.h.incoming('Der Code 4821 an der Tür geht nicht'))
  const messages = s.events().filter(e=>e.type==='guest.message_received')
  expect(messages).toHaveLength(2)
  expect(messages.at(-1)!.text).toMatch(/Tür.*geht nicht/i)
  expect(s.events().some(e=>e.type==='plan.confirmed' || e.type==='plan.correction_requested' || e.type==='verification.completed')).toBe(false)
  if (hasPlan) expect(s.h.engine.world().cases[s.cs.id]!.plan?.status).toBe('proposed')
  expect(humanFacingLedger(s.h,s.cs.id)).not.toContain('4821')
  expect(Object.values(s.h.engine.world().tickets).map(t=>t.title).join(' ')).not.toContain('4821')
})

it.each(['en','de'] as const)('asks for context in %s for a lone 10115 and never files or echoes it', async language => {
  const h = await service(undefined,{testLanguage:language})
  await h.callback('inbound',h.incoming('10115'))
  const reply = h.sent.at(-1)?.text
  expect(reply).toBeDefined()
  expect(reply).not.toMatch(/10115|antworte direkt auf die WhatsApp-Nachricht|reply directly to the WhatsApp message/i)
  expect(reply).toMatch(language==='de' ? /(?:worum|welch|wofür|was|meinst|anliegen|beschreib|ziffern|zahl)/i :
    /(?:what|which|mean|tell us|describ|number|digits)/i)
  expect(Object.values(h.engine.world().cases)).toHaveLength(0)
  expect(Object.values(h.engine.world().tickets)).toHaveLength(0)
})

it('keeps unknown and stale bare OTPs out of the existing case and never reuses a completed challenge', async () => {
  const h=await service()
  await h.callback('inbound',h.incoming('Meine Heizung bleibt kalt.'))
  const cs=Object.values(h.engine.world().cases)[0]!
  const read=()=>h.engine.eventsOfCase(cs.id).map(e=>e.payload)
  const before=read().filter(e=>e.type==='guest.message_received').length
  await h.callback('inbound',h.incoming('803617',randomUUID(),{context:{message_uuid:randomUUID()}}))
  const purpose='change_reservation'
  expect(await h.engine.startVerification({caseId:cs.id,purpose})).toEqual({ok:true})
  await h.channel.flush()
  const prompt=h.sent.findLast(out=>/SMS-Code|SMS code/i.test(out.text))!
  expect(prompt).toBeDefined()
  await h.callback('status',{channel:'whatsapp',from:sender,to:handset,message_uuid:prompt.id,timestamp:h.clock.now().toISOString(),status:'delivered'})
  const code=h.fixtureCode(cs.id,purpose)
  const sendCode=()=>h.callback('inbound',h.incoming(code,randomUUID(),{context:{message_uuid:prompt.id}}))
  await sendCode()
  expect(read().filter(e=>e.type==='verification.completed' && e.ok)).toHaveLength(1)
  await sendCode()
  expect(read().filter(e=>e.type==='verification.completed')).toHaveLength(1)
  expect(read().filter(e=>e.type==='guest.message_received')).toHaveLength(before)
  for (const value of [code,'803617']) expect(humanFacingLedger(h,cs.id)).not.toContain(value)
})

it('resumes a staff update and only the current plan when the same guest reopens the service window', async () => {
  const h = await service()
  const yesterday = new Date(+h.clock.now() - 23.5 * 3_600_000).toISOString()
  await h.callback('inbound', h.incoming('Die Heizung bleibt kalt.', randomUUID(), {timestamp: yesterday}))
  const cs = Object.values(h.engine.world().cases)[0]!
  h.clock.set(new Date(+h.clock.now() + 3_600_000))
  await h.staff(cs.id, 'Wir prüfen die Heizung.')
  const actor = {kind: 'system', component: 'fixture'} as const
  const planId = h.http.ids.next('plan')
  async function propose(version: number, label: string) {
    await h.engine.submit([{actor, payload: {
      type: 'plan.proposed', caseId: cs.id, planId, version, understanding: [], asks: [],
      steps: [{id: 'visit', kind: 'dispatch', label}], basedOnFacts: [], findingMediaIds: [],
    }}])
    await h.channel.flush()
  }
  await propose(1, 'Erstes Zeitfenster')
  await propose(2, 'Aktuelles Zeitfenster')
  expect(h.sent.some(m => /Zeitfenster|Wir prüfen/.test(m.text))).toBe(false)
  const back = h.incoming('Ich bin wieder erreichbar.')
  await h.callback('inbound', back)
  await h.callback('inbound', back)
  expect(h.sent.filter(m => m.text === 'Wir prüfen die Heizung.')).toHaveLength(1)
  expect(h.sent.filter(m => m.text.includes('Aktuelles Zeitfenster'))).toHaveLength(1)
  expect(h.sent.some(m => m.text.includes('Erstes Zeitfenster'))).toBe(false)
})

async function offerWhatsAppRefund(h: Awaited<ReturnType<typeof service>>, caseId: CaseId) {
  const actor = { kind: 'system', component: 'compensation-fixture' } as const
  const ruleId = 'comp_heating_per_night'
  const amount = { currency: 'EUR', amountMinor: 2345 } as const
  await h.engine.submit([
    { actor, payload: { type: 'compensation.proposed', caseId, ruleId, kind: 'refund',
      requested: { ...amount, amountMinor: 5000 }, policy: { outcome: 'allow', ruleIds: [], reasons: [] } } },
    { actor, payload: { type: 'compensation.decided', caseId, ruleId, approved: true, by: 'policy', amount } },
    { actor, payload: { type: 'compensation.offered', caseId, ruleId, amount } },
    { actor, payload: { type: 'agent.message_sent', caseId, messageId: h.http.ids.next('message'), kind: 'offer',
      relatesTo: { compensationRuleId: ruleId }, text: 'Separate Testnachricht zur Erstattung.' } },
  ])
  await h.channel.flush()
}

it('records one WhatsApp compensation answer for a delivered rule offer across replays and direct quotes', async () => {
  const h = await service(undefined, { testLanguage: 'de' })
  expect((await h.callback('inbound', h.incoming('Ich möchte eine Erstattung.'))).status).toBe(200)
  const caseId = Object.values(h.engine.world().cases)[0]!.id
  await offerWhatsAppRefund(h, caseId)
  const offers = h.sent.filter(m => m.text.includes('ANNEHMEN'))
  expect(offers).toHaveLength(1)
  expect(offers[0]!.text).toContain('23,45 €')
  expect(h.sent.some(m => m.text.includes('Separate Testnachricht') || m.text.includes('50,00 €'))).toBe(false)
  const offer = offers[0]!
  expect((await h.callback('status', { channel: 'whatsapp', from: sender, to: handset,
    message_uuid: offer.id, client_ref: offer.ref, status: 'delivered' })).status).toBe(200)
  const answer = h.incoming('ANNEHMEN')
  await h.callback('inbound', answer)
  await h.callback('inbound', answer)
  await h.callback('inbound', h.incoming('Ja', randomUUID(), { context: { message_uuid: offer.id } }))
  const answers = h.engine.eventsOfCase(caseId).filter(e => e.payload.type === 'compensation.answered')
  expect(answers).toMatchObject([{ actor: { kind: 'guest', reservationId: h.stay.id }, payload: {
    type: 'compensation.answered', caseId, ruleId: 'comp_heating_per_night', accepted: true,
  } }])
  expect(h.engine.world().cases[caseId]!.compensation).toMatchObject([{ status: 'accepted', amount: { amountMinor: 2345 } }])
  expect(h.sent.filter(m => m.text === 'Deine Antwort ist im Fall erfasst.')).toHaveLength(1)
})

it.each(['quoted', 'unquoted'] as const)('delivers a single scoped goodwill voucher and accepts its %s WhatsApp reply', async method => {
  const h = await service(undefined, { testLanguage: 'en' })
  h.clock.set(new Date(Date.parse(h.stay.checkOut) - 60_000))
  await h.callback('inbound', h.incoming('The apartment has no internet.'))
  const caseId = Object.values(h.engine.world().cases)[0]!.id
  h.clock.set(new Date(h.stay.checkOut))
  await h.engine.submit([
    { actor: { kind: 'agent', component: 'perception' }, payload: { type: 'case.classified', caseId,
      category: 'wifi', playbookId: 'wifi', confidence: 1, model: { provider: 'test', model: 'fixture' } } },
    { actor: { kind: 'guest', reservationId: h.stay.id }, payload: { type: 'guest.message_received', caseId,
      messageId: h.http.ids.next('message'), text: 'The router light is on.', via: 'voice', mediaIds: [], voiceSource: 'call',
      voiceEmotion: { label: 'upset', confidence: 0.97, model: 'local-test' } } },
  ], undefined, { atomic: true })
  await h.channel.flush()
  const offers = h.sent.filter(m => /voucher/i.test(m.text))
  expect(offers).toHaveLength(1)
  expect(offers[0]!.text).toContain('Reply ACCEPT or DECLINE.')
  expect(offers[0]!.text).toContain('€5.00')
  const offer = offers[0]!
  if (method === 'unquoted') await h.callback('status', {
    channel: 'whatsapp', from: sender, to: handset, message_uuid: offer.id, client_ref: offer.ref, status: 'delivered',
  })
  const reply = h.incoming('ACCEPT', randomUUID(), method === 'quoted' ? { context: { message_uuid: offer.id } } : {})
  const recipient = method === 'quoted' ? await h.close().then(() => service(h.dir, { testLanguage: 'en' })) : h
  recipient.clock.set(new Date(h.stay.checkOut))
  await recipient.callback('inbound', reply)
  await recipient.callback('inbound', reply)
  const ledger = recipient.engine.eventsOfCase(caseId)
  expect(ledger.filter(e => e.payload.type === 'compensation.answered')).toMatchObject([{
    actor: { kind: 'guest', reservationId: h.stay.id },
    payload: { ruleId: SERVICE_VOUCHER, accepted: true },
  }])
  expect(recipient.engine.world().cases[caseId].compensation).toMatchObject([{ status: 'accepted', amount: { amountMinor: 500 } }])
})

it('delivers and verifies the goodwill voucher when fix-first waits for the case to resolve', async () => {
  const h = await service(undefined, { testLanguage: 'en' }, undefined, false, {}, true)
  h.clock.set(new Date(Date.parse(h.stay.checkOut) - 3_600_000))
  await h.callback('inbound', h.incoming('The Wi-Fi is down.'))
  const caseId = Object.values(h.engine.world().cases)[0]!.id
  const guest = { kind: 'guest', reservationId: h.stay.id } as const
  await h.engine.submit([
    { actor: { kind: 'agent', component: 'perception' }, payload: { type: 'case.classified', caseId,
      category: 'wifi', playbookId: 'wifi', confidence: 1, model: { provider: 'test', model: 'fixture' } } },
    { actor: guest, payload: { type: 'verification.completed', caseId, purpose: 'accept_compensation', ok: true, attempts: 1 } },
    { actor: guest, payload: { type: 'guest.message_received', caseId, messageId: h.http.ids.next('message'),
      text: 'The router light is on.', via: 'voice', mediaIds: [], voiceSource: 'call',
      voiceEmotion: { label: 'upset', confidence: 0.97, model: 'local-test' } } },
  ], undefined, { atomic: true })
  await h.channel.flush()
  expect(h.engine.world().cases[caseId].compensation).toEqual([])
  await h.engine.submit([{ actor: guest, payload: { type: 'case.resolved', caseId, confirmedBy: 'guest' } }])
  await h.channel.flush()
  expect(h.engine.world().cases[caseId]).toMatchObject({ status: 'resolved',
    compensation: [{ ruleId: SERVICE_VOUCHER, status: 'offered', amount: { amountMinor: 500 } }] })
  const offer = h.sent.find(s => s.text.includes('Reply ACCEPT or DECLINE.'))!
  expect(offer).toBeDefined()
  const currentView = async () => (await h.app.request('/api/g/' +
    h.http.tokens.issueGuestToken(h.stay.id).token + '/cases/' + caseId)).json()
  expect(await currentView()).toMatchObject({ resolved: true,
    pendingAsk: { kind: 'compensation', ruleId: SERVICE_VOUCHER, amount: { amountMinor: 500 } } })
  expect(h.sent.at(-1)?.text).toContain('Checking in at the end of your stay')
  const casesBeforeReply = Object.keys(h.engine.world().cases)
  await h.callback('inbound', h.incoming('ACCEPT'))
  expect(h.engine.world().cases[caseId].compensation[0]?.status).toBe('offered')
  expect(Object.keys(h.engine.world().cases)).toEqual(casesBeforeReply)
  expect(h.sent.at(-1)?.text).toContain('Reply ACCEPT or DECLINE.')
  await h.callback('inbound', h.incoming('ACCEPT', randomUUID(), { context: { message_uuid: offer.id } }))
  const events = () => h.engine.eventsOfCase(caseId)
  const accepted = events().find(e => e.payload.type === 'compensation.answered')
  expect(accepted?.payload).toMatchObject({ ruleId: SERVICE_VOUCHER, accepted: true })
  const request = events().findLast(e => e.payload.type === 'verification.requested' && e.payload.purpose === 'accept_compensation')
  expect(request?.causedBy).toBe(accepted?.id)
  const verification = h.sent.findLast(s => s.text.includes('Reply here with the SMS code'))!
  expect(verification).toBeDefined()
  const code = h.fixtureCode(caseId, 'accept_compensation')
  expect(await currentView()).toMatchObject({ resolved: true, pendingAsk: { kind: 'verification', purpose: 'accept_compensation' } })
  expect(await h.engine.checkVerification({ caseId, purpose: 'accept_compensation', code,
    requestEventId: asId('old_compensation_challenge') })).toMatchObject({ ok: false, reason: 'stale' })
  await h.callback('inbound', h.incoming(code, randomUUID(), { context: { message_uuid: verification.id } }))
  expect(events().filter(e => e.payload.type === 'verification.completed')).toHaveLength(2)
  expect(h.engine.world().cases[caseId]).toMatchObject({ status: 'resolved',
    compensation: [{ ruleId: SERVICE_VOUCHER, status: 'accepted' }],
    verifications: [{ purpose: 'accept_compensation', status: 'passed' }] })
  expect(events().some(e => e.payload.type === 'case.reopened')).toBe(false)
})

it('rejects an uncertain WhatsApp compensation delivery and the withdrawn offer when the same sum is reissued', async () => {
  const attempts: { text: string; ref: string; id: string }[] = []
  let uncertain = true
  const h = await service(undefined, { testLanguage: 'de' }, async (_phone, text, ref) => {
    const id = randomUUID()
    attempts.push({ text, ref, id })
    if (uncertain && text.includes('ANNEHMEN')) throw new SendError('unknown')
    return id
  })
  await h.callback('inbound', h.incoming('Ich möchte eine Erstattung.'))
  const caseId = Object.values(h.engine.world().cases)[0]!.id
  const answers = () => h.engine.eventsOfCase(caseId).map(e => e.payload).filter(p => p.type === 'compensation.answered')
  await offerWhatsAppRefund(h, caseId)
  const original = attempts.find(m => m.text.includes('23,45 €'))!
  expect(original).toBeDefined()
  await h.callback('inbound', h.incoming('Ja'))
  expect(answers()).toEqual([])

  uncertain = false
  await h.callback('status', { channel: 'whatsapp', from: sender, to: handset, message_uuid: original.id,
    client_ref: original.ref, status: 'delivered' })
  await h.callback('inbound', h.incoming('Ich möchte keine Erstattung mehr.'))
  await h.callback('inbound', h.incoming('Ich möchte eine Erstattung.'))
  await offerWhatsAppRefund(h, caseId)
  const replacement = attempts.findLast(m => m.text === original.text)!
  expect(replacement.ref).not.toBe(original.ref)
  await h.callback('inbound', h.incoming('ANNEHMEN', randomUUID(), { context: { message_uuid: original.id } }))
  await h.callback('inbound', h.incoming('Ja'))
  expect(answers()).toEqual([])
  expect(h.engine.world().cases[caseId]!.compensation[0]?.status).toBe('offered')
  // A signed quote identifies the replacement even before its asynchronous provider receipt.
  await h.callback('inbound', h.incoming('ABLEHNEN', randomUUID(), { context: { message_uuid: replacement.id } }))
  expect(answers()).toEqual([{ type: 'compensation.answered', caseId, ruleId: 'comp_heating_per_night', accepted: false }])
})

it('keeps a withdrawn compensation-only plan out of a WhatsApp confirmation', async () => {
  const h = await service()
  await h.callback('inbound', h.incoming('Ich möchte eine Erstattung.'))
  const cs = Object.values(h.engine.world().cases)[0]!
  const actor = {kind: 'system', component: 'fixture'} as const
  await h.engine.submit([{actor, payload: {
    type: 'plan.proposed', caseId: cs.id, planId: h.http.ids.next('plan'), version: 1,
    understanding: [], asks: [], steps: [{id: 'refund', kind: 'compensation', label: 'Erstattung prüfen'}],
    basedOnFacts: [], findingMediaIds: [],
  }}])
  await h.channel.flush()
  const offer = h.sent.find(m => m.text.includes('Erstattung prüfen'))!
  expect(offer).toBeDefined()
  await h.callback('inbound', h.incoming('Ich möchte keine Erstattung mehr.'))
  await h.callback('inbound', h.incoming('Ja', randomUUID(), {context: {message_uuid: offer.id}}))
  expect(h.engine.eventsOfCase(cs.id).some(e => e.payload.type === 'plan.confirmed')).toBe(false)
})

it.each(['delivered','undeliverable'] as const)('binds an inbound OTP to the exact %s WhatsApp verification prompt without adding it to chat', async delivery => {
  const h=await service()
  await h.callback('inbound',h.incoming('Meine Heizung bleibt kalt.'))
  const c=Object.values(h.engine.world().cases)[0]!
  const purpose='change_reservation'
  expect(await h.engine.startVerification({caseId:c.id,purpose})).toEqual({ok:true})
  await h.channel.flush()
  const prompt=h.sent.findLast(out=>/SMS-Code|SMS code/i.test(out.text))!
  expect(prompt).toBeDefined()
  expect((await h.callback('status',{channel:'whatsapp',from:sender,to:handset,message_uuid:prompt.id,
    timestamp:h.clock.now().toISOString(),status:delivery})).status).toBe(200)
  const code=h.fixtureCode(c.id,purpose)
  const postCode=(quote:string)=>h.callback('inbound',h.incoming('CODE '+code,randomUUID(),{context:{message_uuid:quote}}))
  const passed=()=>h.engine.world().cases[c.id]!.verifications.some(v=>v.purpose===purpose&&v.status==='passed')
  expect((await postCode(randomUUID())).status).toBe(200)
  expect(passed()).toBe(false)
  expect((await postCode(prompt.id)).status).toBe(200)
  expect(passed()).toBe(delivery==='delivered')
  if (delivery==='delivered') expect(h.sent.some(out=>/Bestätigung war erfolgreich|verification was successful/i.test(out.text))).toBe(true)
  const chat=h.engine.eventsOfCase(c.id).flatMap(({payload})=>
    payload.type==='guest.message_received'||payload.type==='agent.message_sent'||payload.type==='staff.message_sent' ? [payload.text] : [])
  expect(chat.join(' ')).not.toContain(code)
  expect(h.sent.map(out=>out.text).join(' ')).not.toContain(code)
})

it('preserves the full self-help instruction when a guest reopens the WhatsApp window', async () => {
  const h = await service()
  const yesterday = new Date(+h.clock.now() - 23.5 * 3_600_000).toISOString()
  await h.callback('inbound', h.incoming('Die Heizung bleibt kalt.', randomUUID(), {timestamp: yesterday}))
  h.clock.set(new Date(+h.clock.now() + 3_600_000))
  const cs = Object.values(h.engine.world().cases)[0]!
  const actor = {kind: 'system', component: 'fixture'} as const
  const text = 'Bitte das Thermostat auf Stufe drei stellen. Wird der Heizkörper warm?'
  await h.engine.submit([
    {actor, payload: {type: 'self_help.attempted', caseId: cs.id, stepId: 'thermostat', attempt: 1, via: 'chat'}},
    {actor, payload: {type: 'agent.message_sent', caseId: cs.id, messageId: h.http.ids.next('message'),
      kind: 'instruction', text, relatesTo: {stepId: 'thermostat'}}},
  ])
  await h.channel.flush()
  expect(h.sent.some(m => m.text === text)).toBe(false)
  await h.callback('inbound', h.incoming('Ich bin wieder erreichbar.'))
  const received = h.sent.filter(m => m.text === text)
  expect(received).toHaveLength(1)
  await h.callback('inbound', h.incoming('Ja', randomUUID(), {context: {message_uuid: received[0].id}}))
  expect(h.engine.eventsOfCase(cs.id).map(e => e.payload)).toContainEqual(expect.objectContaining({
    type: 'self_help.result', stepId: 'thermostat', worked: true,
  }))
})

it('files the first attachment even when a readable copy cannot be obtained, and returns the private upload route', async () => {
  const h = await service()
  const m = h.incoming('', randomUUID(), {
    message_type: 'image',
    image: { url: 'https://media.example.invalid/image', caption: 'Der Heizkörper tropft.' },
  })
  await h.callback('inbound', m)
  await h.callback('inbound', m)
  const pair = Object.values(h.engine.world().tickets)
  expect(pair).toHaveLength(1)
  expect(pair[0]?.title).toContain('Heizkörper')
  expect(h.sent.some((s) => s.text.includes('/case/' + pair[0]!.caseIds[0]))).toBe(true)
})

it('sends one confirmation after field work during a human handover and closes only after the guest answers', async () => {
  const h = await service()
  await h.callback('inbound', h.incoming('Meine Heizung ist kalt.'))
  const cs = Object.values(h.engine.world().cases)[0]!
  await h.staff(cs.id, 'Ich koordiniere den Besuch.')
  const created = h.engine
    .eventsOfCase(cs.id)
    .map((e) => e.payload)
    .find((p) => p.type === 'ticket.created')!
  const ticketId = asId<TicketId>('test-heating-repair'),
    contractorId = asId<ContractorId>('test-technician')
  await h.engine.submit([
    {
      actor: { kind: 'system', component: 'service-desk' },
      payload: {
        ...created,
        ticketId,
        team: 'maintenance',
        dedupeKey: ticketId,
        derivedFrom: { ...created.derivedFrom, workRuleId: 'staff_manual' },
      },
    },
    {
      actor: { kind: 'system', component: 'service-desk' },
      payload: { type: 'ticket.accepted', ticketId, contractorId },
    },
    {
      actor: { kind: 'contractor', contractorId },
      payload: {
        type: 'ticket.work_reported',
        ticketId,
        contractorId,
        outcome: 'done',
        details: { note: 'Private crew note' },
        sourceMessageId: asId<MessageId>('report'),
        confidence: 1,
      },
    },
  ])
  await h.channel.flush()
  expect(h.sent.filter((s) => s.text.includes('(Ja/Nein)'))).toHaveLength(1)
  expect(h.sent.some((s) => s.text.includes('Private crew note'))).toBe(false)
  expect(h.engine.world().cases[cs.id]?.status).not.toBe('resolved')
  await h.callback('inbound', h.incoming('Ja'))
  expect(h.engine.world().cases[cs.id]?.status).toBe('resolved')
  expect(h.sent.filter((s) => s.text.includes('abgeschlossen'))).toHaveLength(1)
})

it('routes a first free-form request to a person and keeps the colleague’s reply in the same WhatsApp chat', async () => {
  const h = await service(undefined, { testLanguage: 'de' }, undefined, false, {}, true)
  const message = h.incoming('Ich will mit einem Menschen sprechen.')
  await h.callback('inbound', message)
  await h.callback('inbound', message)
  const [cs] = Object.values(h.engine.world().cases)
  const events = h.engine.eventsOfCase(cs!.id).map(e => e.payload)
  expect(events.filter(e => e.type === 'case.handed_over')).toMatchObject([{reason:'guest_requested'}])
  expect(events.filter(e => e.type === 'guest.message_received')).toHaveLength(1)
  expect(h.phone).not.toHaveBeenCalled()
  expect(h.sent.filter(m => m.phone === handset)).toHaveLength(1)
  expect(h.sent[0]!.text).toMatch(/hier/)
  expect(h.sent[0]!.text).not.toMatch(/https?:|sende ANRUF/i)
  const staffId = asId<StaffId>('front-desk')
  await h.engine.submit([
    {actor: {kind:'staff',staffId}, payload: {type:'case.taken_over',caseId:cs!.id,staffId}},
    {actor: {kind:'staff',staffId}, payload: {type:'staff.message_sent',caseId:cs!.id,staffId,messageId: h.http.ids.next('message'),text:'Hier ist Anna von der Rezeption. Wie kann ich dir helfen?'}},
  ])
  await h.channel.flush()
  expect(h.sent.at(-1)).toMatchObject({phone:handset,text:'Hier ist Anna von der Rezeption. Wie kann ich dir helfen?'})
  const token = h.http.tokens.issueGuestToken(h.stay.id).token
  const web = await h.app.request('/api/g/'+token+'/cases/'+cs!.id)
  expect(web.status).toBe(200)
  expect(await web.text()).toContain('Hier ist Anna von der Rezeption')
})

it('retries an explicit request for reception after the guest sends another detail', async () => {
  const h = await service(undefined, { testLanguage: 'de' }, undefined, false, {}, true)
  const submit = h.engine.submit.bind(h.engine)
  let retry = true
  vi.spyOn(h.engine, 'submit').mockImplementation((batch, when, options) => {
    if (retry && batch[0]?.payload.type === 'human.requested') {
      retry = false
      return Promise.reject(new Error('Temporary write failure'))
    }
    return submit(batch, when, options)
  })
  await h.callback('inbound', h.incoming('Die Heizung bleibt kalt. Ich möchte mit der Rezeption sprechen.'))
  expect(retry).toBe(false)
  await h.callback('inbound', h.incoming('Ich bin hier noch im Chat.'))
  h.clock.set(new Date(+h.clock.now() + 10_000))
  await h.channel.flush()
  const cs = Object.values(h.engine.world().cases)[0]!
  expect(h.engine.eventsOfCase(cs.id).filter(e => e.payload.type === 'case.handed_over')).toHaveLength(1)
  expect(h.phone).not.toHaveBeenCalled()
})

it('only offers a real WhatsApp entry for an allowed stay and pairs its invitation to that stay', async () => {
  const h = await service(undefined,{testPhone:undefined,testStay:undefined,sandbox:false})
  const token = h.http.tokens.issueGuestToken(h.stay.id).token
  const path = '/api/g/'+token
  expect(await (await h.app.request(path)).json()).toMatchObject({whatsappAvailable:true})
  expect((await h.app.request('/api/g/invalid/whatsapp',{method:'POST'})).status).toBe(401)
  const result = await h.app.request(path+'/whatsapp',{method:'POST'})
  expect(result.status).toBe(200)
  const link = new URL(((await result.json()) as {url: string}).url)
  expect(link.origin+link.pathname).toBe('https://wa.me/'+sender)
  await h.callback('inbound',h.incoming(link.searchParams.get('text')!))
  await h.callback('inbound',h.incoming('Could a colleague please help with my stay?'))
  expect(Object.values(h.engine.world().cases)).toMatchObject([{reservationId:h.stay.id,channel:'whatsapp'}])
  const again=await h.app.request(path+'/whatsapp',{method:'POST'})
  expect(await again.json()).toEqual({url:'https://wa.me/'+sender})
  const secondPhone='447700900099'
  await h.callback('inbound',h.incoming(link.searchParams.get('text')!,randomUUID(),{from:secondPhone}))
  await h.callback('inbound',h.incoming('I need to change rooms.',randomUUID(),{from:secondPhone}))
  expect(h.channel.senderForCase(Object.values(h.engine.world().cases)[0]!.id)).toBe(handset)
  expect(Object.values(h.engine.world().cases)).toHaveLength(1)
  const restricted = await service(undefined,{testStay:'another-fixture-stay'})
  const home = '/api/g/'+restricted.http.tokens.issueGuestToken(restricted.stay.id).token
  expect(await (await restricted.app.request(home)).json()).not.toHaveProperty('whatsappAvailable')
  expect((await restricted.app.request(home+'/whatsapp',{method:'POST'})).status).toBe(404)
})

it.each([
  ['Könnt ihr mich bitte kurz zurückrufen?', true],
  ['Could someone please call me back?', true],
  ['Wie kann ich euch anrufen?', false],
])('distinguishes a callback from the guest placing the call: %s', async (message, callback) => {
  const h = await service()
  await h.callback('inbound',h.incoming(message))
  expect(h.phone).toHaveBeenCalledTimes(1)
  expect(h.phone.mock.calls[0]?.length).toBe(callback ? 3 : 2)
  expect(h.sent.at(-1)?.text).toBe('AUDIO ROOM')
})

it('pairs the corrected guest of a booking without transferring any conversation of its previous guest', async () => {
  const h = await service(undefined, { sandbox: false, testPhone: undefined, testStay: undefined })
  const start = async () => {
    const token = h.http.tokens.issueGuestToken(h.stay.id).token
    const res = await h.app.request('/api/g/' + token + '/whatsapp', { method: 'POST' })
    expect(res.status).toBe(200)
    const link = new URL(((await res.json()) as {url: string}).url)
    return link.searchParams.get('text')!
  }
  await h.callback('inbound', h.incoming(await start()))
  await h.callback('inbound', h.incoming('The heating is broken.'))
  const first = Object.values(h.engine.world().cases)[0]!
  const next = h.http.directory.listReservations().find(r => r.guestId !== h.stay.guestId)!.guestId
  const get = h.http.directory.getReservation.bind(h.http.directory)
  vi.spyOn(h.http.directory, 'getReservation').mockImplementation(id => id === h.stay.id ? {...h.stay, guestId: next} : get(id))
  const newPhone = '447700900099'
  await h.callback('inbound', h.incoming(await start(), randomUUID(), { from: newPhone }))
  await h.callback('inbound', h.incoming('The window sticks.', randomUUID(), { from: newPhone }))
  const corrected = Object.values(h.engine.world().cases).find(cs => cs.guestId === next)
  expect(corrected?.reservationId).toBe(h.stay.id)
  expect(h.channel.senderForCase(corrected!.id)).toBe(newPhone)
  expect(h.channel.senderForCase(first.id)).toBeUndefined()
  expect(h.engine.world().cases[first.id]!.transcript.some(m => m.text.includes('window'))).toBe(false)
})

it.each(['Wenn ich irgendwann einen Rückruf brauche, melde ich mich.', 'My partner said “call me back”.', 'Bitte ruft unseren Techniker an.'])(
  'leaves conditional, quoted and third-party calls in the conversation: %s', async text => {
    const h = await service()
    await h.callback('inbound',h.incoming(text))
    expect(h.phone).not.toHaveBeenCalled()
    expect(Object.values(h.engine.world().cases)[0]?.transcript.some(entry => entry.text === text)).toBe(true)
  },
)

it.each([
  ['de', 'VIDEO'],
  ['de', 'Ich möchte einen Videochat starten.'],
  ['de', 'Können wir kurz einen Videoanruf machen?'],
  ['en', 'Can we start a video call?'],
  ['en', 'Can I show you the heater on video?'],
] as const)('offers one booking-scoped camera link for the first %s request "%s" without starting a call', async (language, message) => {
  const h = await service(undefined, { testLanguage: language })
  const inbound = h.incoming(message)
  await h.callback('inbound', inbound)
  await h.callback('inbound', inbound)
  const [cs] = Object.values(h.engine.world().cases)
  expect(cs?.language).toBe(language)
  expect(Object.values(h.engine.world().tickets)[0]?.title).toBe(language === 'de' ? 'Live-Kamera angefragt' : 'Live camera requested')
  const links = h.sent.filter(s => s.text.includes('#invite='))
  expect(links).toHaveLength(1)
  expect(links[0]!.text).toMatch(language === 'de' ? /Videochat im Browser.*KI-Assistent/ : /video chat in your browser.*AI assistant/)
  const url = new URL(links[0]!.text.split(' ').at(-1)!)
  expect(url.origin).toBe('https://arbio.test')
  expect(url.pathname).toBe('/live/')
  expect(url.searchParams.get('lang')).toBe(language)
  expect(url.hash).toMatch(/^#invite=[A-Za-z0-9_-]{43}$/)
  expect(h.engine.eventsOfCase(cs!.id).some(e => e.payload.type === 'live.session_started')).toBe(false)
  expect(h.phone).not.toHaveBeenCalled()
})

it.each(['Das Display ist nicht lesbar.', 'Ich möchte einen Videochat.'])('delivers a camera offer from the decision engine once for "%s"', async message => {
  const h = await service(undefined, { testLanguage: 'de' })
  await h.callback('inbound', h.incoming(message))
  const cs = Object.values(h.engine.world().cases)[0]!
  await h.engine.submit([{
    actor: { kind: 'system', component: 'decision' },
    payload: { type: 'live.session_offered', caseId: cs.id, reason: 'agent_suggested', openPoints: [] },
  }])
  await h.channel.flush()
  const links = h.sent.filter(s => s.text.includes('#invite='))
  expect(links).toHaveLength(1)
  expect(links[0]!.phone).toBe(handset)
})

it('opens the existing sandbox chat from the booking once the designated handset is paired', async () => {
  const h = await service(undefined, { joinPhrase: 'join fixture' })
  const { token } = h.http.tokens.issueGuestToken(h.stay.id)
  async function chatUrl() {
    const res = await h.app.request('/api/g/' + token + '/whatsapp', { method: 'POST' })
    expect(res.status).toBe(200)
    return new URL((await res.json() as { url: string }).url)
  }
  expect((await chatUrl()).searchParams.get('text')).toBe('join fixture')
  await h.callback('inbound', h.incoming('Die Wohnung ist kalt.'))
  expect((await chatUrl()).href).toBe('https://wa.me/' + sender)
})

it.each(['open', 'resolved', 'checkout'] as const)('rechecks a legacy outbound camera invitation when its booking or case is %s', async status => {
  const h = await service(undefined, { testLanguage: 'de' })
  await h.callback('inbound', h.incoming('Meine Heizung ist kalt.'))
  const cs = Object.values(h.engine.world().cases)[0]!
  if (status === 'resolved') {
    await h.engine.submit([{ actor: {kind:'staff',staffId:asId<StaffId>('staff-test')}, payload:{type:'case.resolved', caseId:cs.id, confirmedBy:'staff'} }])
  }
  if (status === 'checkout') h.clock.set(new Date(h.stay.checkOut))
  const db = new DatabaseSync(join(h.dir, 'whatsapp.sqlite'))
  try {
    db.prepare('UPDATE peers SET seen=? WHERE phone=?').run(+h.clock.now(), handset)
    const old = 'Live-Kamera öffnen: https://old.example/c/expired-link/case/' + cs.id + '?live=1'
    db.prepare('INSERT INTO outbound(ref,phone,stay,body,caseId,attempt) VALUES(?,?,?,?,?,1)').run('legacy-live-test', handset, h.stay.id, old, cs.id)
    await h.channel.flush()
    const links = h.sent.filter(s => s.ref === 'legacy-live-test' && s.text.includes('#invite='))
    expect(links).toHaveLength(status === 'open' ? 1 : 0)
    if (status === 'open') expect(links[0]!.text).toMatch(/\nLive-Kamera öffnen: https:\/\/arbio\.test\/live\//)
    expect(db.prepare('SELECT state FROM outbound WHERE ref=?').get('legacy-live-test')?.state).toBe(status === 'open' ? 'submitted' : 'cancelled')
  } finally { db.close() }
})

it('starts only the chosen web case after its paired handset sends the prepared WhatsApp message', async () => {
  const create = vi.fn(async () => ({
    sessionId: 'room-one',
    sessionToken: 'private-session',
    expiresAt: '2040-01-01T00:00:00Z',
  }))
  const h = await service(undefined, { joinPhrase: 'join fixture' }, undefined, false, {}, true, {
    create,
    attach: () => false,
    end: async () => {},
    hasSession: () => true,
  })
  const first = await h.engine.openCase({ reservationId: h.stay.id, channel: 'web' })
  const second = await h.engine.openCase({ reservationId: h.stay.id, channel: 'web' })
  const { token } = h.http.tokens.issueGuestToken(h.stay.id)
  const post = (path: string, body: unknown) =>
    h.app.request(path, {
      method: 'POST',
      headers: {
        origin: 'https://arbio.test',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
  const webPath = '/api/g/' + token + '/cases/' + first + '/live'
  const web = await post(webPath, {})
  expect(web.status).toBe(200)
  const entry = (await web.json()) as GuestVideoEntry
  expect(entry.step).toBe('pair')
  expect(new URL(entry.sandboxJoinUrl!).searchParams.get('text')).toBe('join fixture')
  expect(entry).not.toHaveProperty('sessionToken')
  const prepared = new URL(entry.url).searchParams.get('text')!
  expect(prepared).toMatch(/^START /)
  expect(create).not.toHaveBeenCalled()
  expect(h.sent).toHaveLength(0)
  await h.callback('inbound', h.incoming(prepared))
  const delivered = h.sent.filter((s) => s.text.includes('#invite='))
  expect(delivered).toHaveLength(1)
  const u = new URL(delivered[0]!.text.split(' ').at(-1)!)
  const invite = new URLSearchParams(u.hash.slice(1)).get('invite')!
  const attempt = randomUUID(),
    start = '/api/guest-video/whatsapp/start'
  expect(h.http.tokens.verifyGuestToken(invite)).toBeUndefined()
  expect(create).not.toHaveBeenCalled()
  const started = await post(start, { invite, attempt })
  expect(started.status).toBe(200)
  expect(await started.json()).toEqual({ ok: true, sessionToken: 'private-session' })
  expect(await (await post(start, { invite, attempt })).json()).toEqual({
    ok: true,
    sessionToken: 'private-session',
  })
  expect((await post(start, { invite, attempt: randomUUID() })).status).toBe(403)
  expect(h.engine.world().cases[first]?.liveSession?.sessionId).toBe('room-one')
  expect(h.engine.world().cases[second]?.liveSession).toBeUndefined()
  const next = (await (await post(webPath, {})).json()) as GuestVideoEntry
  expect(next.step).toBe('request')
  expect(next.sandboxJoinUrl).toBeUndefined()
  expect(new URL(next.url).searchParams.get('text')).not.toMatch(/^START /)
  expect(create).toHaveBeenCalledTimes(1)
})

it('sends one emergency reply while an earlier ordinary WhatsApp delivery is still in flight', async () => {
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const attempts: string[] = []
  const h = await service(undefined, { testLanguage: 'de' }, async (_phone, body) => {
    attempts.push(body)
    if (attempts.length === 1) await waiting
    return randomUUID()
  }, false, {}, true)
  const webhook = (value: ReturnType<typeof h.incoming>) =>
    h.app.request('/webhooks/whatsapp/inbound', signedWebhookFixture(value, { secret: TEST_SIGNATURE_SECRET }))
  h.channel.start()
  try {
    expect((await webhook(h.incoming('Das WLAN ist langsam.'))).status).toBe(200)
    await vi.waitFor(() => expect(attempts).toHaveLength(1))
    const fire = h.incoming('es brennt in der wohnung')
    expect((await webhook(fire)).status).toBe(200)
    expect((await webhook(fire)).status).toBe(200)
    await vi.waitFor(() => expect(attempts.filter(text => /\b112\b/.test(text))).toHaveLength(1))
  } finally {
    release()
  }
  await h.channel.flush()
  expect(attempts.filter(text => /\b112\b/.test(text))).toHaveLength(1)
})

it('flags unconfirmed emergency delivery on the booking case for immediate staff review', async () => {
  const attempt = vi.fn(async () => { throw new SendError('unknown') })
  const h = await service(undefined, {}, attempt, false, {}, true)
  const report = h.incoming('Hier riecht es nach Gas.')
  await h.callback('inbound', report)
  await h.callback('inbound', report)
  const active = Object.values(h.engine.world().cases).find(c => c.reservationId === h.stay.id && c.channel === 'whatsapp')
  expect(active).toBeDefined()
  const status = await h.app.request('/api/staff/whatsapp', { headers: h.headers })
  const body = await status.json() as { issues: { caseId?: string; emergency?: number; state: string }[] }
  expect(body.issues[0]).toMatchObject({ caseId: active!.id, emergency: 1, state: 'uncertain' })
  expect(attempt).toHaveBeenCalledTimes(1)
})

it('keeps a private code out of the emergency case while delivering safety advice', async () => {
  const h = await service(undefined, {}, undefined, false, {}, true)
  const report = h.incoming('Mein Code ist 468532. Es brennt in der Wohnung!')
  await h.callback('inbound', report)
  expect(h.sent[0]?.text).toMatch(/\b112\b/)
  expect(JSON.stringify(h.engine.world())).not.toContain('468532')
  expect(JSON.stringify(h.sent)).not.toContain('468532')
})

it.each(['text', 'image'] as const)('protects a door code and private call link throughout a signed fire report (%s)', async kind => {
  const offer = vi.fn(() => undefined)
  const h = await service(undefined, { testLanguage: 'de' }, undefined, false, {
    agentRooms: { offer, invitation: () => undefined, consent: () => false, waitForLink: () => false, deliverReady: () => {} },
  }, true)
  const secret = '786471'
  const token = 'AbcdEfghIjklMnopQrstUv'
  const text = 'Es brennt! https://call.whatsapp.com/voice/' + token + ' Türcode ' + secret + '.'
  const report = kind === 'text' ? h.incoming(text) : {
    ...h.incoming(''), message_type: 'image', image: { url: 'https://media.test/fire', caption: text },
  }
  const result = await h.app.request('/webhooks/whatsapp/inbound', signedWebhookFixture(report))
  expect(result.status).toBe(200)
  const db = new DatabaseSync(join(h.dir, 'whatsapp.sqlite'), { readOnly: true })
  try {
    const row = db.prepare('SELECT body FROM inbound WHERE ref=?').get(fingerprint(handset + '|' + report.message_uuid))
    expect(row).toBeDefined()
    const queued = String(row!.body)
    expect(queued).not.toContain(secret)
    expect(queued).not.toContain(token)
  } finally { db.close() }
  await h.channel.flush()
  expect(h.sent[0]?.text).toMatch(/\b112\b/)
  const [active] = Object.values(h.engine.world().cases)
  const events = h.engine.eventsOfCase(active!.id).map(e => e.payload)
  expect(events).toContainEqual(expect.objectContaining({ type: 'case.handed_over', reason: 'safety' }))
  expect(JSON.stringify([events, h.sent])).not.toContain(secret)
  expect(JSON.stringify([events, h.sent])).not.toContain(token)
  expect(offer).not.toHaveBeenCalled()
  expect(h.phone).not.toHaveBeenCalled()
})

it('recovers accepted emergency guidance once across a restart before the first send', async () => {
  const h = await service()
  const report = h.incoming('Hier riecht es nach Gas.')
  const accepted = await h.app.request('/webhooks/whatsapp/inbound', signedWebhookFixture(report, { secret: TEST_SIGNATURE_SECRET }))
  expect(accepted.status).toBe(200)
  expect(h.sent).toHaveLength(0)
  await h.close()
  const recovered = await service(h.dir, {}, undefined, false, {}, true)
  await recovered.callback('inbound', report)
  await recovered.callback('inbound', report)
  expect(recovered.sent.filter(m => /\b112\b/.test(m.text))).toHaveLength(1)
  expect(recovered.sent[0]?.text).toMatch(/von draußen/)
})

async function openHeatingVisit(attempt?: Parameters<typeof service>[2],crewPhones?:Map<string,ContractorId>,transport?:Parameters<typeof openWhatsApp>[3]) {
  const h = await service(undefined, {crewPhones}, attempt,false,transport)
  await h.callback('inbound', h.incoming('Hallo, die Heizung in meiner Ferienwohnung bleibt kalt.'))
  const c = Object.values(h.engine.world().cases)[0]!,
    id = c.ticketIds[0]!
  const post = (path: string, body: unknown, headers: Record<string, string>) =>
    h.app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  await h.staff(c.id, 'Ich kümmere mich um den Heizungsbesuch.')
  const transfer = await post(
    '/api/staff/ticket-desk/' + id + '/actions',
    {
      requestId: randomUUID(),
      revision: h.engine.world().cases[c.id]!.lastSeq,
      note: 'Heizung vor Ort prüfen.',
      action: { kind: 'transfer', team: 'maintenance' },
    },
    h.headers,
  )
  expect(transfer.status).toBe(200)
  const partner = h.http.directory.listContractors({ team: 'maintenance', buildingId: c.buildingId })[0]!
  // The fixture replaces dispatch policy and the external model. Begin with its approved assignment.
  await h.engine.submit([
    {
      actor: { kind: 'system', component: 'fixture-dispatch' },
      payload: {
        type: 'ticket.dispatched',
        ticketId: id,
        contractorId: partner.id,
        channelMessageId: 'fixture-assignment',
      },
    },
  ])
  const login = async (person: ContractorId) => {
    const r = await post('/api/staff/crew/' + person + '/invite', {}, h.headers)
    const res = await post('/api/crew/login', await r.json(), { 'x-requested-with': 'crew' })
    expect(res.status).toBe(200)
    return { cookie: res.headers.get('set-cookie')!.split(';')[0]!, 'x-requested-with': 'crew' }
  }
  const crew = await login(partner.id),
    path = '/api/crew/jobs/' + id
  const send = (body: unknown) => post(path + '/arrival', body, crew)
  return { ...h, c, id, post, login, crew, send, path }
}

it('takes a WhatsApp heating ticket through ETA, availability conflict, reminder, arrival, work report and guest-confirmed closure', async () => {
  const h = await openHeatingVisit()
  const first = { requestId: randomUUID(), previousRevision: null, plan: { kind: 'window', earliest: 30, latest: 45 } }
  const responses = await Promise.all([h.send(first), h.send(first)])
  expect(responses.map((r) => r.status)).toEqual([200, 200])
  expect(h.engine.world().tickets[h.id]?.status).toBe('accepted')
  await h.channel.flush()
  expect(h.sent.filter((r) => r.text.includes('rechnet mit der Ankunft'))).toHaveLength(1)
  const reply = h.incoming('Ich muss um 15 Uhr los.')
  await h.callback('inbound', reply)
  await h.callback('inbound', reply)
  expect(h.sent.filter((s) => s.text.includes('klärt deinen Zeitwunsch'))).toHaveLength(1)
  const getJob = async () => {
    const r = await h.app.request('/api/crew/jobs', { headers: h.crew })
    return (
      (await r.json()) as {
        jobs: { id: string; arrival: { responses: { answer: string; constraint: string; overdue: boolean }[] } }[]
      }
    ).jobs.find((j) => j.id === h.id)!
  }
  expect((await getJob()).arrival.responses[0]).toMatchObject({
    answer: 'change',
    constraint: 'Ich muss um 15 Uhr los.',
  })
  const desk = async () =>
    (await (await h.app.request('/api/staff/ticket-desk/' + h.id, { headers: h.headers })).json()) as {
      ticket: { attention?: { reason: string } }
    }
  expect((await desk()).ticket.attention?.reason).toBe('timing_conflict')
  h.clock.set(new Date(+h.clock.now() + 16 * 60_000))
  await checkArrivalDeadlines(h.http)
  await checkArrivalDeadlines(h.http)
  await h.channel.flush()
  expect((await getJob()).arrival.responses[0]?.overdue).toBe(true)
  expect((await desk()).ticket.attention?.reason).toBe('missed_update')
  expect(h.sent.filter((s) => s.text.includes('keine neue Bestätigung'))).toHaveLength(1)
  expect(
    Object.values(h.engine.world().questions).filter((q) => q.ticketId === h.id && q.status === 'open'),
  ).toHaveLength(1)
  const change = {
    requestId: randomUUID(),
    previousRevision: first.requestId,
    plan: { kind: 'window', earliest: 5, latest: 10 },
  }
  expect((await h.send(change)).status).toBe(200)
  await h.channel.flush()
  expect(h.sent.filter((s) => s.text.includes('Einsatzzeit hat sich geändert'))).toHaveLength(1)
  await h.callback('inbound', h.incoming('Ja, passt'))
  expect(h.engine.world().tickets[h.id]?.arrival?.guests[0]?.answer).toBe('fits')
  expect(h.engine.world().cases[h.c.id]?.status).not.toBe('resolved')
  expect(h.engine.world().tickets[h.id]?.brief.access.mode).toBe('unknown')
  expect(
    (await h.send({ requestId: randomUUID(), previousRevision: change.requestId, plan: { kind: 'arrived' } })).status,
  ).toBe(200)
  await h.channel.flush()
  expect(h.sent.filter((s) => s.text.includes('jetzt vor Ort'))).toHaveLength(1)
  const report = {requestId: randomUUID(), action: {kind: 'report', outcome: 'done', note: 'Thermostatventil ersetzt.'}}
  expect((await h.post(h.path + '/actions', report, h.crew)).status).toBe(400)
  const bytes = Buffer.from([0, 0, 0, 16, ...Buffer.from('ftypisom'), 0, 0, 0, 0])
  const transcode = vi.spyOn(repairImport, 'prepareRepairImport').mockResolvedValueOnce({bytes, mime: 'video/mp4', durationSeconds: 1})
  try {
    const proof = new FormData()
    proof.set('action', JSON.stringify(report))
    proof.set('video', new Blob([bytes], {type: 'video/mp4'}), 'work.mp4')
    const saved = await h.app.request(h.path + '/actions', {method: 'POST', headers: h.crew, body: proof})
    expect(saved.status).toBe(200)
    expect(h.engine.world().tickets[h.id]?.reports.at(-1)?.details.proofMediaIds).toHaveLength(1)
  } finally {
    transcode.mockRestore()
  }
  await h.channel.flush()
  expect(h.engine.world().tickets[h.id]?.status).toBe('done_unconfirmed')
  expect(h.sent.filter((s) => s.text.includes('(Ja/Nein)'))).toHaveLength(1)
  await h.callback('inbound', h.incoming('Ja'))
  expect(h.engine.world().cases[h.c.id]?.status).toBe('resolved')
})

it('keeps an unknown ETA honest, supersedes queued estimates and rejects stale or foreign crew commands after restart', async () => {
  const h = await openHeatingVisit()
  const a = { requestId: randomUUID(), previousRevision: null, plan: { kind: 'window', earliest: 30, latest: 45 } }
  const b = { requestId: randomUUID(), previousRevision: a.requestId, plan: { kind: 'callback', minutes: 10 } }
  expect((await h.send(a)).status).toBe(200)
  expect((await h.send(b)).status).toBe(200)
  expect((await h.send({ ...b, plan: { kind: 'callback', minutes: 25 } })).status).toBe(409)
  expect((await h.send({ ...b, requestId: randomUUID() })).status).toBe(409)
  const other = h.http.directory.listContractors().find((c) => c.id !== h.engine.world().tickets[h.id]?.contractorId)!
  expect((await h.post(h.path + '/arrival', b, await h.login(other.id))).status).toBe(404)
  await h.channel.flush()
  expect(h.sent.some((s) => s.text.includes('rechnet mit der Ankunft'))).toBe(false)
  expect(h.sent.filter((s) => s.text.includes('noch nicht fest'))).toHaveLength(1)
  await h.close()
  const resumed = await service(h.dir)
  const again = await resumed.app.request(h.path + '/arrival', {
    method: 'POST',
    headers: { ...h.crew, 'content-type': 'application/json' },
    body: JSON.stringify(b),
  })
  expect(again.status).toBe(200)
  resumed.clock.set(new Date(+resumed.clock.now() + 11 * 60_000))
  await checkArrivalDeadlines(resumed.http)
  await resumed.channel.flush()
  expect(resumed.sent.filter((s) => s.text.includes('keine neue Bestätigung'))).toHaveLength(1)
  expect(resumed.sent.some((s) => s.text.includes('noch nicht fest'))).toBe(false)
})

it('asks what the guest disputes when they reply no to an on-site status', async () => {
  const h = await openHeatingVisit()
  expect((await h.send({requestId: randomUUID(), previousRevision: null, plan: {kind: 'arrived'}})).status).toBe(200)
  await h.channel.flush()
  const arrival = h.sent.find(m => m.text.includes('jetzt vor Ort'))!
  const reply = h.incoming('Nein', randomUUID(), {context: {message_uuid: arrival.id}})
  await h.callback('inbound', reply)
  await h.callback('inbound', reply)
  expect(h.sent.filter(m => m.text.includes('Was stimmt an der Einsatzmeldung'))).toHaveLength(1)
  expect(h.engine.world().tickets[h.id]?.status).toBe('accepted')
  expect(h.engine.world().cases[h.c.id]?.resolution.reportedWorked).toBeUndefined()
})

it('preserves unrelated issue intake and sends an explicit correction if an announced visit is cancelled', async () => {
  const h = await openHeatingVisit()
  const a = { requestId: randomUUID(), previousRevision: null, plan: { kind: 'window', earliest: 5, latest: 15 } }
  await h.send(a)
  await h.channel.flush()
  await h.callback('inbound', h.incoming('No hot water again'))
  await h.callback('inbound', h.incoming('Ich kann nicht ins Apartment.'))
  expect(h.engine.world().tickets[h.id]?.arrival?.guests[0]?.answer).toBe('pending')
  const quoted = h.sent.find((s) => s.text.includes('rechnet mit der Ankunft'))!
  await h.callback(
    'inbound',
    h.incoming('Ich muss um 15 Uhr los. Mein privater Türcode ist 4972.', randomUUID(), {
      context: { message_uuid: quoted.id },
    }),
  )
  expect(h.engine.world().tickets[h.id]?.arrival?.guests[0]?.constraint).toBe('Ich muss um 15 Uhr los.')
  expect(
    (
      await h.post(
        '/api/staff/ticket-desk/' + h.id + '/actions',
        {
          requestId: randomUUID(),
          revision: h.engine.world().cases[h.c.id]!.lastSeq,
          note: 'Versehentliche Doppelbeauftragung',
          action: { kind: 'close' },
        },
        h.headers,
      )
    ).status,
  ).toBe(200)
  await h.channel.flush()
  expect(h.sent.filter((s) => s.text.includes('angekündigte Einsatz wurde abgesagt'))).toHaveLength(1)
  expect(
    Object.values(h.engine.world().questions).filter((q) => q.status === 'open' && q.ticketId === h.id),
  ).toHaveLength(0)
})
it('routes quoted timing to its original case and does not apply a delayed reply to a newer ETA', async () => {
  const h = await openHeatingVisit()
  const old = { requestId: randomUUID(), previousRevision: null, plan: { kind: 'window', earliest: 10, latest: 20 } }
  await h.send(old)
  await h.channel.flush()
  const first = h.sent.find((s) => s.text.includes('rechnet mit der Ankunft'))!
  const late = h.incoming('Ja')
  h.clock.set(new Date(+h.clock.now() + 60_000))
  const revised = { ...old, requestId: randomUUID(), previousRevision: old.requestId }
  await h.send(revised)
  await h.channel.flush()
  await h.callback('inbound', late)
  expect(h.engine.world().tickets[h.id]?.arrival?.guests[0]?.answer).toBe('pending')
  const quote = h.incoming('Ja', randomUUID(), { context: { message_uuid: first.id } })
  await h.callback('inbound', quote)
  expect(h.engine.world().tickets[h.id]?.arrival?.guests[0]?.answer).toBe('pending')
  const callback = {
    requestId: randomUUID(),
    previousRevision: revised.requestId,
    plan: { kind: 'callback', minutes: 10 },
  }
  await h.send(callback)
  await h.channel.flush()
  const before = h.sent.length
  await h.callback('inbound', h.incoming('OK'))
  expect(h.sent).toHaveLength(before)
  expect(h.engine.world().cases[h.c.id]?.status).not.toBe('resolved')
})

it('keeps two cases from a single stay separate when a guest quotes a prior visit, with one message per linked stay', async () => {
  const h = await openHeatingVisit(),
    actor = { kind: 'system', component: 'fixture' } as const
  await h.engine.submit([{ actor, payload: { type: 'case.resolved', caseId: h.c.id, confirmedBy: 'staff' } }])
  await h.callback('inbound', h.incoming('Die Waschmaschine funktioniert auch nicht.'))
  const other = Object.values(h.engine.world().cases).find((c) => c.id !== h.c.id)!
  await h.engine.submit([{ actor, payload: { type: 'case.reopened', caseId: h.c.id, reason: 'staff' } }])
  const a = { requestId: randomUUID(), previousRevision: null, plan: { kind: 'window', earliest: 10, latest: 20 } }
  expect((await h.send(a)).status).toBe(200)
  await h.channel.flush()
  const msg = h.sent.find((s) => s.text.includes('rechnet mit der Ankunft'))!
  await h.staff(other.id, 'Welche Waschmaschine ist betroffen?')
  await h.channel.flush()
  await h.callback(
    'inbound',
    h.incoming('Ich muss um 15 Uhr los.', randomUUID(), { context: { message_uuid: msg.id } }),
  )
  expect(h.engine.world().tickets[h.id]?.arrival?.guests[0]?.answer).toBe('change')
  expect(h.engine.world().cases[other.id]?.transcript.some((t) => t.text.includes('um 15 Uhr'))).toBe(false)
  await h.engine.submit([{ actor, payload: { type: 'ticket.case_linked', ticketId: h.id, caseId: other.id } }])
  await h.send({ ...a, requestId: randomUUID(), previousRevision: a.requestId })
  await h.channel.flush()
  expect(h.sent.filter((s) => s.text.includes('Einsatzzeit hat sich geändert'))).toHaveLength(1)
})

it('binds a WhatsApp voice response to the quoted current follow-up even with another case open', async () => {
  const wave = new Uint8Array(encodeWav(new Uint8Array(32_000), 16_000))
  const download = vi.fn(async () => new Response(wave, { headers: { 'content-type': 'audio/wav' } }))
  vi.stubGlobal('fetch', download)
  cleanups.push(() => { vi.unstubAllGlobals() })
  const h = await service()
  await h.callback('inbound', h.incoming('The tap is leaking.'))
  const [closed] = Object.values(h.engine.world().cases)
  const caseId = closed!.id
  const actor = { kind: 'system', component: 'fixture' } as const
  await h.engine.submit([
    { actor, payload: { type: 'case.resolved', caseId, confirmedBy: 'staff' } },
    { actor, payload: { type: 'agent.message_sent', kind: 'info', messageId: asId('service-check'), caseId,
      text: 'Are you satisfied after the fix?', serviceFollowUp: { phase: 'awaiting_response' } } },
  ], undefined, { atomic: true })
  await h.channel.flush()
  const follow = h.sent.find(s => s.text === 'Are you satisfied after the fix?')
  expect(follow).toBeDefined()
  await h.callback('inbound', h.incoming('The washer will not turn on.'))
  const sibling = Object.values(h.engine.world().cases).find(c => c.id !== caseId)!
  const message = h.incoming('', randomUUID(), {
    message_type: 'audio', audio: { url: 'https://api-eu.nexmo.com/v3/media/' + randomUUID() },
    context: { message_uuid: follow!.id },
  })
  await h.callback('inbound', message)
  await h.callback('inbound', message)
  expect(download).toHaveBeenCalledOnce()
  const world = h.engine.world()
  expect(world.cases[caseId].media).toMatchObject([{ kind: 'audio', origin: 'guest' }])
  expect(world.cases[sibling.id].media).toEqual([])
  expect(world.cases[caseId].status).toBe('resolved')
  expect(world.cases[caseId].transcript.filter(t => t.text.includes('WhatsApp'))).toHaveLength(0)
  await h.callback('inbound', h.incoming('No thanks', randomUUID(), { context: { message_uuid: follow!.id } }))
  expect(h.engine.world().cases[caseId].serviceFollowUp).toMatchObject({ phase: 'complete' })
  await h.callback('inbound', { ...message, message_uuid: randomUUID() })
  expect(download).toHaveBeenCalledOnce()
  expect(h.engine.world().cases[sibling.id].media).toEqual([])
})

it('keeps substantive feedback quoting a checkout prompt on its original WhatsApp conversation', async () => {
  const h = await service(undefined, { testLanguage: 'en' })
  await h.callback('inbound', h.incoming('The tap is leaking.'))
  const caseId = Object.values(h.engine.world().cases)[0]!.id
  const actor = { kind: 'system', component: 'fixture' } as const
  await h.engine.submit([
    { actor, payload: { type: 'case.resolved', caseId, confirmedBy: 'staff' } },
    { actor, payload: { type: 'agent.message_sent', kind: 'info', messageId: asId('service-check'), caseId,
      text: 'Are you satisfied after the fix?', serviceFollowUp: { phase: 'awaiting_response' } } },
  ], undefined, { atomic: true })
  await h.channel.flush()
  const check = h.sent.find(s => s.text === 'Are you satisfied after the fix?')!
  await h.callback('inbound', h.incoming('The washer will not turn on.'))
  const sibling = Object.values(h.engine.world().cases).find(c => c.id !== caseId)!
  const feedback = 'Not great, the technician left a mess.'
  await h.callback('inbound', h.incoming(feedback, randomUUID(), { context: { message_uuid: check.id } }))
  expect(h.engine.world().cases[caseId].transcript.some(t => t.from === 'guest' && t.text === feedback)).toBe(true)
  expect(h.engine.world().cases[sibling.id].transcript.some(t => t.from === 'guest' && t.text === feedback)).toBe(false)
})

it.each([false, true])('keeps the mixed repair and withdrawal on its WhatsApp case even if the quoted prompt is stale (%s)', async stale => {
  const h = await service(undefined, { testLanguage: 'en' }, undefined, false, {}, true)
  await h.callback('inbound', h.incoming('The tap is leaking.'))
  const original = Object.values(h.engine.world().cases)[0]!
  const actor = { kind: 'system', component: 'fixture' } as const
  await h.engine.submit([
    { actor, payload: { type: 'case.resolved', caseId: original.id, confirmedBy: 'staff' } },
    { actor, payload: { type: 'agent.message_sent', kind: 'info', messageId: asId('service-check'), caseId: original.id,
      text: 'All fixed now?', serviceFollowUp: { phase: 'callback_offered' } } },
  ], undefined, { atomic: true })
  await h.channel.flush()
  const check = h.sent.find(record => record.text === 'All fixed now?')!
  if (stale) {
    h.clock.set(new Date(h.clock.now().getTime() + 1000))
    await h.engine.submit([{ actor, payload: { type: 'agent.message_sent', kind: 'info', messageId: asId('new-check'),
      caseId: original.id, text: 'How would you rate the service?', serviceFollowUp: { phase: 'awaiting_rating' } } }])
    await h.channel.flush()
  }
  const mixed = 'The tap is still broken. Do not contact me again.'
  await h.callback('inbound', h.incoming(mixed, randomUUID(), { context: { message_uuid: check.id } }))
  const world = h.engine.world()
  expect(world.cases[original.id]).toMatchObject({ serviceContactWithdrawn: true })
  expect(world.cases[original.id].status).not.toBe('resolved')
  expect(world.cases[original.id].transcript.some(turn => turn.from === 'guest' && turn.text === mixed)).toBe(true)
  if (!stale) expect(Object.values(world.questions).some(q => q.team === 'local_ops' && q.bundleKey.startsWith('service/fault/'))).toBe(true)
  expect(h.sent.some(record => record.text.includes('call you back'))).toBe(false)
})

it('uses a delivered end-of-stay offer while keeping a confirmed native WhatsApp callback as the only request', async () => {
  const pendingCallback = vi.fn((_id: CaseId) => true)
  const h = await service(undefined, { testLanguage: 'en' }, undefined, false, {
    phoneControls: { callbackControl: vi.fn(), currentCallbackNotice: vi.fn(), pendingCallback },
  })
  await h.callback('inbound', h.incoming('The tap is leaking.'))
  const [closed] = Object.values(h.engine.world().cases)
  const caseId = closed!.id
  const actor = { kind: 'system', component: 'fixture' } as const
  await h.engine.submit([
    { actor, payload: { type: 'case.resolved', caseId, confirmedBy: 'staff' } },
    { actor, payload: { type: 'agent.message_sent', kind: 'info', messageId: asId('service-check'), caseId,
      text: 'Are you satisfied after the fix?', serviceFollowUp: { phase: 'awaiting_response' } } },
  ], undefined, { atomic: true })
  await h.channel.flush()
  const check = h.sent.find(s => s.text === 'Are you satisfied after the fix?')!
  await h.callback('status', {
    channel: 'whatsapp', from: sender, to: handset, message_uuid: check.id, client_ref: check.ref, status: 'delivered',
  })
  await h.callback('inbound', h.incoming('No'))
  const offer = h.sent.find(s => s.text.includes('Would you like a customer service representative'))!
  expect(offer).toBeDefined()

  await h.callback('inbound', h.incoming('The dishwasher is leaking.'))
  const sibling = Object.values(h.engine.world().cases).find(c => c.id !== caseId)!
  expect(sibling.transcript.some(t => t.text === 'The dishwasher is leaking.')).toBe(true)
  expect(h.engine.world().cases[caseId].status).toBe('resolved')
  pendingCallback.mockImplementation(id => id === sibling.id)
  await h.callback('inbound', h.incoming('Please call me back', randomUUID(), { context: { message_uuid: offer.id } }))
  expect(pendingCallback).toHaveBeenCalledWith(sibling.id, handset)
  expect(h.phone).not.toHaveBeenCalled()
  expect(h.engine.world().cases[caseId].serviceFollowUp?.phase).toBe('callback_requested')
  expect(Object.values(h.engine.world().questions).filter(q => q.bundleKey.startsWith('service/callback/'))).toHaveLength(0)
})

it.each(['Bitte zurückrufen', 'Keinen Rückruf', 'Cancel callback'] as const)(
  'uses the reopened service offer for the explicit callback choice %s',
  async text => {
    const h = await service(undefined, { testLanguage: 'de' })
    await h.callback('inbound', h.incoming('Der Wasserhahn tropft.'))
    const caseId = Object.values(h.engine.world().cases)[0]!.id
    const actor = { kind: 'system', component: 'fixture' } as const
    await h.engine.submit([
      { actor, payload: { type: 'case.resolved', caseId, confirmedBy: 'staff' } },
      { actor, payload: { type: 'agent.message_sent', kind: 'info', messageId: asId('service-check'), caseId,
        text: 'Ist die Reparatur gelungen?', serviceFollowUp: { phase: 'awaiting_response' } } },
    ], undefined, { atomic: true })
    await h.channel.flush()
    const check = h.sent.find(s => s.text === 'Ist die Reparatur gelungen?')!
    await h.callback('inbound', h.incoming('Immer noch kaputt.', randomUUID(), { context: { message_uuid: check.id } }))
    expect(h.engine.world().cases[caseId].status).toBe('waiting_staff')
    const offer = h.sent.find(s => s.text.includes('Bitte zurückrufen'))!
    expect(offer).toBeDefined()
    const accepted = text === 'Bitte zurückrufen'
    if (accepted) await h.callback('status', {
      channel: 'whatsapp', from: sender, to: handset, message_uuid: offer.id, client_ref: offer.ref, status: 'delivered',
    })
    await h.callback('inbound', h.incoming(text, randomUUID(), accepted ? {} : { context: { message_uuid: offer.id } }))
    expect(h.phone).not.toHaveBeenCalled()
    const callbacks = Object.values(h.engine.world().questions).filter(q => q.bundleKey.startsWith('service/callback/'))
    expect(callbacks).toHaveLength(accepted ? 1 : 0)
    expect(h.engine.world().cases[caseId].serviceFollowUp?.phase).toBe(accepted ? 'callback_requested' : 'complete')
    await h.callback('inbound', h.incoming('Bitte zurückrufen', randomUUID(), { context: { message_uuid: offer.id } }))
    expect(h.phone).not.toHaveBeenCalled()
    expect(Object.values(h.engine.world().questions).filter(q => q.bundleKey.startsWith('service/callback/'))).toHaveLength(accepted ? 1 : 0)
  },
)

it.each(['2 stars', 'Please call me back'] as const)('clarifies the unquoted service reply %s with a different open WhatsApp case', async text => {
  const h = await service(undefined, { testLanguage: 'en' })
  await h.callback('inbound', h.incoming('The tap is leaking.'))
  const caseId = Object.values(h.engine.world().cases)[0]!.id
  const actor = { kind: 'system', component: 'fixture' } as const
  await h.engine.submit([{ actor, payload: { type: 'case.resolved', caseId, confirmedBy: 'staff' } }])
  await h.callback('inbound', h.incoming('The washer will not turn on.'))
  const phase = text === '2 stars' ? 'awaiting_rating' : 'callback_offered'
  const question = phase === 'awaiting_rating' ? 'How would you rate our service from 1 to 5?' : 'Would you like a callback?'
  await h.engine.submit([{ actor, payload: { type: 'agent.message_sent', kind: 'info', messageId: asId('service-question'),
    caseId, text: question, serviceFollowUp: { phase } } }])
  await h.channel.flush()
  const prompt = h.sent.find(s => s.text === question)!
  await h.callback('status', { channel: 'whatsapp', from: sender, to: handset,
    message_uuid: prompt.id, client_ref: prompt.ref, status: 'delivered' })
  await h.callback('inbound', h.incoming(text))
  expect(h.sent.at(-1)?.text).toBe('Please use WhatsApp Reply on the question you are answering.')
  expect(Object.values(h.engine.world().cases).some(c => c.transcript.some(t => t.text === text))).toBe(false)
  expect(h.engine.world().cases[caseId].serviceFollowUp?.phase).toBe(phase)
  expect(h.phone).not.toHaveBeenCalled()
})

it('keeps explicit unquoted call requests in the native workflow when another case received a service offer', async () => {
  const h = await service(undefined, { testLanguage: 'en' })
  await h.callback('inbound', h.incoming('The tap is leaking.'))
  const [closed] = Object.values(h.engine.world().cases)
  const caseId = closed!.id
  const actor = { kind: 'system', component: 'fixture' } as const
  await h.engine.submit([
    { actor, payload: { type: 'case.resolved', caseId, confirmedBy: 'staff' } },
    { actor, payload: { type: 'agent.message_sent', kind: 'info', messageId: asId('service-check'), caseId,
      text: 'Would you like a callback for this repair?', serviceFollowUp: { phase: 'callback_offered' } } },
  ], undefined, { atomic: true })
  await h.channel.flush()
  await h.callback('inbound', h.incoming('Can I extend my reservation by one night?'))
  const sibling = Object.values(h.engine.world().cases).find(c => c.id !== caseId)!
  await h.callback('inbound', h.incoming('Please call me back'))
  expect(h.phone).toHaveBeenCalledExactlyOnceWith(sibling.id, '+' + handset, { requestId: expect.any(String) })
  expect(h.engine.world().cases[caseId].serviceFollowUp?.phase).toBe('callback_offered')
  expect(Object.values(h.engine.world().questions).filter(q => q.bundleKey.startsWith('service/callback/'))).toHaveLength(0)
})

it('raises one staff task for an uncertain WhatsApp submission and recovers its prompt from the provider receipt', async () => {
  const delivered: { ref: string; id: string; text: string }[] = []
  const h = await openHeatingVisit(async (_phone, text, ref) => {
    const id = randomUUID()
    delivered.push({ ref, id, text })
    if (text.includes('rechnet mit der Ankunft')) throw new SendError('unknown')
    return id
  })
  expect(
    (
      await h.send({
        requestId: randomUUID(),
        previousRevision: null,
        plan: { kind: 'window', earliest: 10, latest: 20 },
      })
    ).status,
  ).toBe(200)
  await h.channel.flush()
  await h.channel.flush()
  const q = Object.values(h.engine.world().questions).filter((q) => q.bundleKey.startsWith('visit-delivery/'))
  expect(q).toHaveLength(1)
  expect(q[0]).toMatchObject({ team: 'guest_comms', urgency: 'now', ticketId: h.id })
  const msg = delivered.find((m) => m.text.includes('rechnet mit der Ankunft'))!
  await h.callback('status', {
    channel: 'whatsapp',
    from: sender,
    to: handset,
    message_uuid: msg.id,
    client_ref: msg.ref,
    status: 'delivered',
  })
  await h.callback('inbound', h.incoming('Ja, passt'))
  expect(h.engine.world().tickets[h.id]!.arrival?.guests[0]?.answer).toBe('fits')
  expect(h.engine.world().questions[q[0]!.id]?.status).toBe('withdrawn')
})

it('uses guest concern and overdue promises within operational priority while keeping an emergency first', async () => {
  const h = await openHeatingVisit()
  const s = h.engine.world(),
    t = s.tickets[h.id]!,
    c = s.cases[h.c.id]!,
    d = viewDeps(h.http)
  const plain = ticketRow(s, t, d)
  const worried = ticketRow({ ...s, cases: { ...s.cases, [c.id]: { ...c, tone: 'frustrated' } } }, t, d)
  expect(worried.attention?.reason).toBe('guest_concern')
  const conflict = { ...plain, attention: { rank: 2, reason: 'timing_conflict' as const } }
  const late = { ...plain, attention: { rank: 3, reason: 'missed_update' as const } }
  const emergency = { ...plain, priority: 'emergency' as const }
  expect([plain, worried, emergency, conflict, late].sort(compareTicketUrgency)).toEqual([
    emergency,
    late,
    conflict,
    worried,
    plain,
  ])
})

it('asks for clarification before a receipt arrives for a second case instead of assigning the answer to the earlier visit', async () => {
  let windows = 0
  const messages: { id: string; ref: string; text: string }[] = []
  const h = await openHeatingVisit(async (_phone, text, ref) => {
    const id = randomUUID()
    messages.push({ id, text, ref })
    if (text.includes('rechnet mit der Ankunft') && ++windows === 2) throw new SendError('unknown')
    return id
  })
  const window = () => ({
    requestId: randomUUID(),
    previousRevision: null,
    plan: { kind: 'window', earliest: 10, latest: 20 },
  })
  await h.send(window())
  await h.channel.flush()
  const actor = { kind: 'system', component: 'fixture-dispatch' } as const
  await h.engine.submit([{ actor, payload: { type: 'case.resolved', caseId: h.c.id, confirmedBy: 'staff' } }])
  await h.callback('inbound', h.incoming('Die Waschmaschine geht nicht.'))
  const b = Object.values(h.engine.world().cases).find((c) => c.id !== h.c.id)!
  await h.engine.submit([
    { actor, payload: { type: 'case.reopened', caseId: h.c.id, reason: 'staff' } },
    {
      actor,
      payload: {
        type: 'ticket.dispatched',
        ticketId: b.ticketIds[0]!,
        contractorId: h.engine.world().tickets[h.id]!.contractorId!,
        channelMessageId: 'second-approval',
      },
    },
  ])
  await h.post('/api/crew/jobs/' + b.ticketIds[0] + '/arrival', window(), h.crew)
  await h.channel.flush()
  const pending = messages.findLast((s) => s.text.includes('rechnet mit der Ankunft'))!
  await h.callback('inbound', h.incoming('Ja'))
  expect(messages.at(-1)!.text).toContain('Antwortfunktion')
  expect(h.engine.world().tickets[h.id]?.arrival?.guests[0]?.answer).toBe('pending')
  expect(h.engine.world().tickets[b.ticketIds[0]!]!.arrival?.guests[0]?.answer).toBe('pending')
  await h.callback('status', {
    channel: 'whatsapp',
    from: sender,
    to: handset,
    message_uuid: pending.id,
    client_ref: pending.ref,
    status: 'delivered',
  })
  await h.callback('inbound', h.incoming('Ja', randomUUID(), { context: { message_uuid: pending.id } }))
  expect(h.engine.world().tickets[h.id]?.arrival?.guests[0]?.answer).toBe('pending')
  expect(h.engine.world().tickets[b.ticketIds[0]!]!.arrival?.guests[0]?.answer).toBe('fits')
})

it.each([
  ['Ja', [true]],
  ['Nein', [false]],
  ['stale', []],
  ['late negative', []],
  ['staff renewal', []],
  ['typed confirmation', [true]],
  ['renew after interruption', [true]],
  ['second visit', [false, true]],
] as const)('routes an agent-led cleaning request through staff approval, crew completion and the signed guest reply %s', async (reply, expectedAnswers) => {
  const h = await service(undefined, undefined, undefined, true, {}, true)
  await h.callback('inbound', h.incoming('Bitte die Reinigung der Wohnung nachholen.'))
  const c = Object.values(h.engine.world().cases)[0]!,
    id = c.ticketIds[0]!
  const post = (url: string, data: unknown, headers: Record<string, string>) =>
    h.app.request(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })
  const transfer = await post(
    '/api/staff/ticket-desk/' + id + '/actions',
    {
      requestId: randomUUID(),
      revision: h.engine.world().cases[c.id]!.lastSeq,
      note: 'Reinigung vor Ort organisieren.',
      action: { kind: 'transfer', team: 'cleaning' },
    },
    h.headers,
  )
  expect(transfer.status).toBe(200)
  for (const q of Object.values(h.engine.world().questions).filter((q) => q.ticketId === id && q.status === 'open')) {
    if (q.subject.kind !== 'external_contractor' && q.subject.kind !== 'contractor_cost') continue
    const answer = {
      via: 'tap',
      answerText: 'Einsatz freigegeben',
      understoodAs: 'Einsatz freigegeben',
      decision: 'approve',
      ...(q.amount ? { amount: q.amount } : {}),
      store: { as: 'none', scope: { level: 'case' } },
    }
    expect((await post('/api/staff/questions/' + q.id + '/answer', answer, h.headers)).status).toBe(200)
  }
  const ticket = h.engine.world().tickets[id]!
  expect(ticket.status).toBe('dispatched')
  const r = await post('/api/staff/crew/' + ticket.contractorId + '/invite', {}, h.headers)
  const login = await post('/api/crew/login', await r.json(), { 'x-requested-with': 'crew' })
  const crew = { cookie: login.headers.get('set-cookie')!.split(';')[0]!, 'x-requested-with': 'crew' }
  const schedule = () => post('/api/crew/jobs/' + id + '/arrival', {
    requestId: randomUUID(), previousRevision: null, plan: { kind: 'window', earliest: 10, latest: 25 },
  }, crew)
  expect((await schedule()).status).toBe(200)
  await h.channel.flush()
  expect(h.sent.filter((s) => s.text.includes('rechnet mit der Ankunft'))).toHaveLength(1)

  expect(h.engine.world().cases[c.id]?.owner.kind).toBe('agent')
  async function reportVisit(note: string) {
    const action = { requestId: randomUUID(), action: { kind: 'report', outcome: 'done', note } }
    const bytes = Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex')
    const transcode = vi.spyOn(repairImport, 'prepareRepairImport').mockResolvedValue({ bytes, mime: 'video/mp4', durationSeconds: 1 })
    try {
      for (let delivery = 0; delivery < 2; delivery++) {
        const proof = new FormData()
        proof.set('action', JSON.stringify(action))
        proof.set('video', new Blob([bytes], { type: 'video/mp4' }), 'work.mp4')
        expect((await h.app.request('/api/crew/jobs/' + id + '/actions', { method: 'POST', headers: crew, body: proof })).status).toBe(200)
      }
    } finally {
      transcode.mockRestore()
    }
    await h.channel.flush()
  }
  await reportVisit('Wohnung gereinigt.')
  const events = () => h.engine.eventsOfCase(c.id).map(event => event.payload)
  expect(events().filter(event => event.type === 'ticket.work_reported')).toHaveLength(1)
  expect(events().filter(event => event.type === 'resolution.check_sent')).toHaveLength(1)
  expect(h.engine.world().tickets[id]?.status).toBe('done_unconfirmed')
  const questions = h.sent.filter(message => message.text.includes('(Ja/Nein)'))
  expect(questions).toHaveLength(1)
  const quote = { context: { message_uuid: questions[0]!.id } }
  if (reply === 'stale' || reply === 'late negative' || reply === 'staff renewal') {
    const issue = 'Aus dem Wasserhahn im Bad tropft jetzt Wasser. Dabei brauche ich noch Hilfe.'
    await h.callback('inbound', h.incoming(issue, randomUUID(), quote))
    expect(h.engine.world().cases[c.id]?.transcript.some(turn => turn.from === 'guest' && turn.text === issue)).toBe(true)
  }
  const guestView = () => visibilityApi.guestCase(h.engine.world(), c.id, viewDeps(h.http))
  if (reply === 'late negative') {
    await h.engine.submit([{ actor: { kind: 'agent', component: 'decision' }, payload: {
      type: 'agent.message_sent', caseId: c.id, messageId: h.http.ids.next('message'), kind: 'question',
      text: 'Wo genau tropft der neue Wasserhahn?', relatesTo: { factKey: 'water.leak_location' },
    } }])
    expect(guestView().pendingAsk).toMatchObject({ kind: 'answer', factKey: 'water.leak_location' })
  }
  if (reply === 'staff renewal') {
    const staffId = asId<StaffId>('staff-test')
    await h.engine.submit([{ actor: { kind: 'staff', staffId }, payload: { type: 'case.taken_over', caseId: c.id, staffId } }])
    expect(guestView().handledBy).toBe('team')
    expect(guestView().renewWorkCheckText).toBeUndefined()
    await h.callback('inbound', h.incoming('Abschlussfrage erneut stellen', randomUUID(), quote))
    expect(h.sent.at(-1)?.text).toContain('keine neue Abschlussfrage verfügbar')
    expect(events().filter(event => event.type === 'resolution.check_sent')).toHaveLength(1)
  }
  if (reply === 'second visit') {
    const firstCheck = h.engine.world().cases[c.id]?.resolution.workCheck?.id
    expect(firstCheck).toBeTruthy()
    await h.callback('inbound', h.incoming('Nein', randomUUID(), quote))
    expect((await schedule()).status).toBe(200)
    await reportVisit('Nachreinigung abgeschlossen.')
    const currentCheck = h.engine.world().cases[c.id]?.resolution.workCheck?.id
    expect(currentCheck).toBeTruthy()
    expect(currentCheck).not.toBe(firstCheck)
    const staleYes = h.incoming('Ja, funktioniert wieder.', randomUUID(), quote)
    await h.callback('inbound', staleYes)
    await h.callback('inbound', staleYes)
    const refreshed = h.sent.filter(message => message.text.includes('Abschlussfrage ist nicht mehr aktuell'))
    expect(refreshed).toHaveLength(1)
    expect(events().filter(event => event.type === 'resolution.check_sent')).toHaveLength(2)
    expect(events().filter(event => event.type === 'case.resolved')).toHaveLength(0)
    quote.context.message_uuid = refreshed[0]!.id
  }
  if (reply === 'renew after interruption') {
    await h.callback('inbound', h.incoming('Danke, ich schaue später nach.', randomUUID(), quote))
    await h.callback('inbound', h.incoming('Ja', randomUUID(), quote))
    expect(events().filter(event => event.type === 'resolution.reported')).toEqual([])
    expect(h.sent.at(-1)?.text).toContain('Abschlussfrage erneut stellen')
    const request = h.incoming('Abschlussfrage erneut stellen')
    await h.callback('inbound', request)
    const refreshed = guestView().pendingAsk
    expect(refreshed?.kind).toBe('resolution')
    await h.callback('inbound', request)
    await h.callback('inbound', h.incoming('Abschlussfrage erneut stellen', randomUUID()))
    expect(guestView().pendingAsk).toEqual(refreshed)
    expect(events().filter(event => event.type === 'resolution.check_sent')).toHaveLength(2)
    expect(events().filter(event => event.type === 'case.resolved')).toHaveLength(0)
    quote.context.message_uuid = h.sent.filter(message => message.text.includes('(Ja/Nein)')).at(-1)!.id
  }
  const answer = h.incoming(reply === 'Nein' || reply === 'late negative' ? 'Nein' : reply === 'typed confirmation' ? 'Ja, funktioniert wieder.' : 'Ja', randomUUID(), quote)
  expect((await h.callback('inbound', answer)).status).toBe(200)
  expect((await h.callback('inbound', answer)).status).toBe(200)
  expect(events().filter(event => event.type === 'resolution.reported').map(event => event.worked))
    .toEqual(expectedAnswers)
  if (reply === 'late negative') {
    const feedback = events().filter(event => event.type === 'guest.message_received' && event.supersededWorkCheck)
    expect(feedback).toMatchObject([{ text: 'Nein' }])
    expect(h.engine.world().cases[c.id]?.transcript.some(turn => turn.text === 'Nein' && turn.relatesTo?.workCheckKey)).toBe(true)
    expect(h.sent.filter(message => message.text.includes('beim Team vermerkt'))).toHaveLength(1)
    expect(guestView().pendingAsk).toMatchObject({ kind: 'answer', factKey: 'water.leak_location' })
    expect(guestView().renewWorkCheckText).toBeUndefined()
    const staff = visibilityApi.staffCase(h.engine.world(), c.id, h.engine.eventsOfCase(c.id), viewDeps(h.http))
    expect(staff.messages.filter(message => message.earlierWorkCheckFeedback)).toMatchObject([{text:'Nein'}])
    expect(staff.timeline.some(line => line.text.includes('earlier completion check'))).toBe(true)
  }
  const closed = expectedAnswers.at(-1) === true
  expect(events().filter(event => event.type === 'case.resolved')).toHaveLength(closed ? 1 : 0)
  expect(h.engine.world().tickets[id]?.closedReason === 'guest_confirmed').toBe(closed)
  if (reply === 'late negative') {
    await h.engine.submit([{ actor: { kind: 'system', component: 'historic-import' },
      payload: { type: 'case.resolved', caseId: c.id, confirmedBy: 'timeout' } }])
    expect(h.engine.world().tickets[id]?.status).toBe('done_unconfirmed')
  }
})

it('does not approve a later plan when the guest quotes an earlier self-help instruction from an outbox backlog', async () => {
  const h = await service()
  await h.callback('inbound', h.incoming('Die Heizung bleibt kalt.'))
  const c = Object.values(h.engine.world().cases)[0]!,
    actor = { kind: 'system', component: 'fixture' } as const
  await h.engine.submit([
    { actor, payload: { type: 'self_help.attempted', caseId: c.id, stepId: 'thermostat', attempt: 1, via: 'chat' } },
    {
      actor,
      payload: {
        type: 'agent.message_sent',
        caseId: c.id,
        messageId: h.http.ids.next('message'),
        kind: 'instruction',
        text: 'Ist das Thermostat jetzt aufgedreht?',
        relatesTo: { stepId: 'thermostat' },
      },
    },
    {
      actor,
      payload: {
        type: 'plan.proposed',
        caseId: c.id,
        planId: h.http.ids.next('plan'),
        version: 1,
        understanding: [],
        steps: [],
        asks: [],
        basedOnFacts: [],
        findingMediaIds: [],
      },
    },
  ])
  await h.channel.flush()
  const instruction = h.sent.find((s) => s.text.includes('Thermostat jetzt'))!
  await h.callback('inbound', h.incoming('Ja', randomUUID(), { context: { message_uuid: instruction.id } }))
  expect(h.engine.world().cases[c.id]?.plan?.status).toBe('proposed')
})

it('requires an explicit fresh guest request to start a callback and forwards only the paired number', async () => {
  const h = await service()
  await h.callback('inbound', h.incoming('Meine Heizung ist kalt.'))
  const c = Object.values(h.engine.world().cases)[0]!
  await h.callback('inbound', h.incoming('Call +1 202 555 0149 for me'))
  expect(h.phone).not.toHaveBeenCalled()
  const duplicate = h.incoming('Ruf mich bitte zurück.')
  await h.callback('inbound', duplicate)
  await h.callback('inbound', duplicate)
  expect(h.phone).toHaveBeenCalledTimes(1)
  expect(h.phone).toHaveBeenCalledWith(c.id, '+' + handset, { requestId: expect.stringMatching(/^wa-/) })
  await h.callback(
    'inbound',
    h.incoming('CALL ME', randomUUID(), { timestamp: new Date(+h.clock.now() - 90 * 60_000).toISOString() }),
  )
  expect(h.phone).toHaveBeenCalledTimes(1)
  expect(h.sent.at(-1)?.text).toContain('abgelaufen')
})

async function callbackFixture(deliver?: Parameters<typeof service>[2]) {
  type Voice = ReturnType<typeof createCasePhoneHandoff>
  let voice: Voice
  const h = await service(undefined, { testLanguage: 'de' }, deliver, false, {
    phoneControls: {
      callbackControl: (...args) => voice.callbackControl(...args),
      currentCallbackNotice: (...args) => voice.currentCallbackNotice(...args),
      pendingCallback: (...args) => voice.pendingCallback(...args),
    },
  })
  const provider = {
    dialGuest: vi.fn(async (_number: string, _id: string) => randomUUID()),
    transcript: vi.fn(),
    hangup: vi.fn(),
  }
  voice = createCasePhoneHandoff({
    deps: h.http,
    directory: h.dir,
    provider,
    resolveSender: (id) => h.channel.senderForCase(id),
    config: {
      origin: 'https://arbio.test',
      number: '447700900096',
      desk: '447700900097',
      apiKey: 'fixture-api-key',
      signature: TEST_SIGNATURE_SECRET,
      applicationId: randomUUID(),
      privateKeyPath: 'unused',
    },
  })
  cleanups.push(() => voice.close())
  h.phone.mockImplementation(voice.invite)
  const request = h.incoming('Bitte um Rückruf.')
  expect((await h.callback('inbound', request)).status).toBe(200)
  const id = Object.values(h.engine.world().cases)[0]!.id,
    path = '/api/staff/cases/' + id + '/phone'
  const state = async () =>
    (await (await voice.app.request(path, { headers: h.headers })).json()) as {
      callbackId: string
      canClaim: boolean
      state: string
    }
  const callbackId = (await state()).callbackId
  const claim = () =>
    voice.app.request(path, {
      method: 'POST',
      headers: h.headers,
      body: JSON.stringify({ callbackId, transcription: false }),
    })
  return { ...h, id, provider, request, claim, state, callbackId }
}
// The instruction may be in either language. Only the actual seven-digit code matters to the guest.
const containsCallCode = (text: string) => /(?:Fallcode|case code|RÜCKRUF|CALLBACK) (\d{7})\b/iu.exec(text)
it('routes a signed guest PIN confirmation through the paired stay, staff claim and one simulated Voice submission', async () => {
  const h = await callbackFixture()
  const msg = h.sent.find((s) => containsCallCode(s.text))
  expect(msg?.phone).toBe(handset)
  const pin = containsCallCode(msg!.text)![1]
  expect((await h.state()).canClaim).toBe(false)
  expect((await h.claim()).status).toBe(409)
  expect(h.provider.dialGuest).not.toHaveBeenCalled()
  await h.callback('inbound', h.incoming('RÜCKRUF 0'))
  expect((await h.state()).canClaim).toBe(false)
  const yes = h.incoming(pin, randomUUID(), {context: {message_uuid: msg!.id}})
  expect((await h.callback('inbound', yes, 'wrong-secret')).status).toBe(401)
  expect((await h.state()).canClaim).toBe(false)
  await h.callback('inbound', yes)
  await h.callback('inbound', yes)
  expect((await h.state()).canClaim).toBe(true)
  expect(JSON.stringify(h.engine.eventsOfCase(h.id))).not.toContain(pin)
  expect((await h.claim()).status).toBe(200)
  await h.callback('inbound', h.request)
  expect((await h.claim()).status).toBe(200)
  expect(h.provider.dialGuest.mock.calls).toEqual([[handset, h.callbackId]])
})
it('keeps a pending native PIN from creating a second callback after the guest chooses the service callback', async () => {
  const h = await callbackFixture()
  const invitation = h.sent.find(m => containsCallCode(m.text))!
  const pin = containsCallCode(invitation.text)![1]!
  const serviceOffer = 'Möchtest du einen Rückruf zum abgeschlossenen Servicefall?'
  await h.engine.submit([{
    actor: { kind: 'system', component: 'fixture' },
    payload: { type: 'agent.message_sent', kind: 'info', messageId: asId('service-offer'), caseId: h.id,
      text: serviceOffer, serviceFollowUp: { phase: 'callback_offered' } },
  }])
  await h.channel.flush()
  const offer = h.sent.find(m => m.text === serviceOffer)!
  await h.callback('inbound', h.incoming('Bitte zurückrufen', randomUUID(), { context: { message_uuid: offer.id } }))
  expect(Object.values(h.engine.world().questions).filter(q => q.status === 'open' && q.bundleKey.startsWith('service/callback/'))).toHaveLength(1)
  const confirmation = h.incoming(pin, randomUUID(), { context: { message_uuid: invitation.id } })
  expect((await h.app.request('/webhooks/whatsapp/inbound', signedWebhookFixture(confirmation, { secret: TEST_SIGNATURE_SECRET }))).status).toBe(200)
  const queue = new DatabaseSync(join(h.dir, 'whatsapp.sqlite'), { readOnly: true })
  try {
    const row = queue.prepare('SELECT body FROM inbound WHERE processed=0').get()
    const contents = JSON.parse(String(row?.body))
    expect(contents.sealedCode).toEqual(expect.any(String))
    expect(contents.text).toBeUndefined()
    expect(row?.body).not.toContain(pin)
  } finally { queue.close() }
  await h.channel.flush()
  await h.callback('inbound', confirmation)
  expect((await h.state()).canClaim).toBe(false)
  expect(h.provider.dialGuest).not.toHaveBeenCalled()
  expect(h.sent.filter(m => m.text.includes('bereits beim Kundenservice'))).toHaveLength(1)
  expect(JSON.stringify(h.engine.eventsOfCase(h.id))).not.toContain(pin)
})

it.each(['', 'Fallcode ', 'Case code: '])('accepts "%s" plus the case code after an intervening staff message and seals the incoming digits', async prefix => {
  const h = await callbackFixture()
  const invitation = h.sent.find(m=>containsCallCode(m.text))!
  const pin = containsCallCode(invitation.text)![1]
  await h.staff(h.id,'Ich bin von der Rezeption und schaue mir dein Anliegen an.')
  await h.channel.flush()
  expect(h.sent.at(-1)?.text).toContain('Rezeption')
  const answer = h.incoming(prefix + pin + '.')
  const accepted = await h.app.request('/webhooks/whatsapp/inbound', signedWebhookFixture(answer, { secret: TEST_SIGNATURE_SECRET }))
  expect(accepted.status).toBe(200)
  const db = new DatabaseSync(join(h.dir, 'whatsapp.sqlite'), { readOnly: true })
  try {
    const row = db.prepare('SELECT body FROM inbound WHERE processed=0').get()
    const pending = JSON.parse(String(row?.body))
    expect(pending.sealedCode).toEqual(expect.any(String))
    expect(pending.text).toBeUndefined()
    expect(row?.body).not.toContain(pin)
  } finally { db.close() }
  await h.channel.flush()
  await h.callback('inbound',answer)
  expect((await h.state()).canClaim).toBe(true)
  expect(JSON.stringify(h.engine.eventsOfCase(h.id))).not.toContain(pin)
  expect(h.provider.dialGuest).not.toHaveBeenCalled()
})
it.each([false, true])('requires a scoped reply after a staff update during verification, with a legacy inbox row = %s', async legacy => {
  const h = await callbackFixture()
  const invitation = h.sent.find(m => containsCallCode(m.text))!
  const pin = containsCallCode(invitation.text)![1]!
  const purpose = 'change_reservation'
  expect(await h.engine.startVerification({ caseId: h.id, purpose })).toEqual({ ok: true })
  await h.channel.flush()
  const verify = h.sent.findLast(m => /SMS-Code|SMS code/i.test(m.text))!
  await h.callback('status', {channel:'whatsapp', from:sender, to:handset, message_uuid:verify.id, status:'delivered', timestamp:h.clock.now().toISOString()})
  await h.staff(h.id, 'Ich bin von der Rezeption und schaue mir das an.')
  await h.channel.flush()
  if (legacy) {
    const db = new DatabaseSync(join(h.dir, 'whatsapp.sqlite'))
    try {
      const msg = h.incoming('Fallcode ' + pin)
      db.prepare('INSERT INTO inbound(ref,body,received) VALUES(?,?,?)').run(fingerprint(handset + '|' + msg.message_uuid), JSON.stringify(msg), +h.clock.now())
    } finally { db.close() }
    await h.channel.flush()
  } else await h.callback('inbound', h.incoming(pin))
  expect((await h.state()).canClaim).toBe(false)
  expect(h.engine.eventsOfCase(h.id).some(e => e.payload.type === 'verification.completed')).toBe(false)
  expect(humanFacingLedger(h, h.id)).not.toContain(pin)
  expect(h.sent.at(-1)?.text).toMatch(/antworte direkt/i)
  await h.callback('inbound', h.incoming(pin, randomUUID(), {context:{message_uuid:invitation.id}}))
  expect((await h.state()).canClaim).toBe(true)
})
it.each(['Ich möchte den Rückruf absagen.', 'Sagt den Rückruf bitte ab.', "I don't need the callback anymore.", 'Please cancel the call.'])(
  'withdraws a confirmed callback before dialing when the guest writes %s',async text=>{
    const h=await callbackFixture()
    const invitation=h.sent.find(m=>containsCallCode(m.text))!
    await h.callback('inbound',h.incoming(containsCallCode(invitation.text)![1]))
    expect((await h.state()).canClaim).toBe(true)
    await h.callback('inbound',h.incoming(text))
    expect(await h.state()).toMatchObject({state:'guest_cancelled',canClaim:false})
    expect((await h.claim()).status).toBe(409)
  },
)
it('responds neutrally to a seven-digit number without a callback invitation and does not file the digits', async () => {
  const h=await service(undefined,{testLanguage:'de'})
  await h.callback('inbound',h.incoming('Die Heizung ist kalt.'))
  const [cs]=Object.values(h.engine.world().cases)
  await h.callback('inbound',h.incoming('5234917.'))
  expect(h.sent.at(-1)?.text).toContain('Wofür steht die Zahl')
  expect(JSON.stringify(h.engine.eventsOfCase(cs!.id))).not.toContain('5234917')
  expect(h.phone).not.toHaveBeenCalled()
})
it('cancels before dial and suppresses the queued PIN after a WhatsApp delivery failure', async () => {
  const attempted: string[] = []
  const h = await callbackFixture(async (_phone, body) => {
    attempted.push(body)
    if (containsCallCode(body)) throw new SendError('retry')
    return randomUUID()
  })
  const notices = () => attempted.filter((m) => containsCallCode(m))
  expect(notices()).toHaveLength(1)
  expect((await h.claim()).status).toBe(409)
  const cancel = h.incoming('Bitte den Rückruf absagen.')
  await h.callback('inbound', cancel)
  await h.callback('inbound', cancel)
  expect(await h.state()).toMatchObject({ state: 'guest_cancelled', canClaim: false })
  h.clock.set(new Date(+h.clock.now() + 6 * 60_000))
  await h.channel.flush()
  expect(notices()).toHaveLength(1)
  await h.callback('inbound', h.request)
  expect((await h.claim()).status).toBe(409)
  expect(h.provider.dialGuest).not.toHaveBeenCalled()
})

it('suppresses a delayed confirmation acknowledgement after the guest cancels', async () => {
  const attempted: string[] = []
  const h = await callbackFixture(async (_phone, body) => {
    attempted.push(body)
    if (body.startsWith('Bestätigung angekommen')) throw new SendError('retry')
    return randomUUID()
  })
  const acknowledgements = () => attempted.filter(body => body.startsWith('Bestätigung angekommen'))
  const code = containsCallCode(attempted.find(containsCallCode)!)![1]
  const confirm = h.incoming(code)
  await h.callback('inbound', confirm)
  expect((await h.state()).canClaim).toBe(true)
  expect(acknowledgements()).toHaveLength(1)
  await h.callback('inbound', h.incoming('RÜCKRUF STOPP'))
  await h.callback('inbound', confirm)
  h.clock.set(new Date(+h.clock.now() + 6 * 60_000))
  await h.channel.flush()
  expect(acknowledgements()).toHaveLength(1)
  expect((await h.state()).state).toBe('guest_cancelled')
  expect(h.provider.dialGuest).not.toHaveBeenCalled()
})

it('keeps a confirmed replacement callback intact when the guest quotes an old PIN or another message', async () => {
  const h = await callbackFixture()
  const notices = () => h.sent.filter((m) => containsCallCode(m.text))
  const first = notices()[0]!
  const reply = (body: string, target: string) =>
    h.callback('inbound', h.incoming(body, randomUUID(), { context: { message_uuid: target } }))
  const confirmations = () => h.sent.filter(m => m.text.startsWith('Bestätigung angekommen'))
  await reply(containsCallCode(first.text)![1], first.id)
  expect((await h.state()).canClaim).toBe(true)
  const firstConfirmation = confirmations()[0]!
  await reply('RÜCKRUF STOPP', firstConfirmation.id)
  expect((await h.state()).state).toBe('guest_cancelled')
  h.clock.set(new Date(+h.clock.now() + 10_000))
  await h.callback('inbound', h.incoming('RÜCKRUF'))
  const current = notices().at(-1)!
  const code = containsCallCode(current.text)![1]
  expect(current.id).not.toBe(first.id)
  await reply(code, first.id)
  await reply(code, randomUUID())
  expect((await h.state()).canClaim).toBe(false)
  await reply(code, current.id)
  expect((await h.state()).canClaim).toBe(true)
  await reply('RÜCKRUF STOPP', first.id)
  await reply('RÜCKRUF STOPP', firstConfirmation.id)
  await reply('CANCEL CALLBACK', randomUUID())
  expect((await h.state()).canClaim).toBe(true)
  const currentConfirmation = confirmations().at(-1)!
  expect(currentConfirmation.id).not.toBe(firstConfirmation.id)
  await reply('RÜCKRUF STOPP', currentConfirmation.id)
  expect((await h.state()).state).toBe('guest_cancelled')
  expect(h.provider.dialGuest).not.toHaveBeenCalled()
})

it('takes a native WhatsApp call on the paired guest case while the web team and guest continue messaging', async () => {
  const cfg = {
    origin: 'https://arbio.test',
    number: sender,
    apiKey: 'a1b2c3d',
    signature: TEST_SIGNATURE_SECRET,
    applicationId: 'aaaaaaaa-bbbb-cccc-dddd-0123456789ab',
    endpoint: { type: 'app', user: 'guest-desk' } as const,
  }
  const h = await service(undefined, {
    sandbox: false,
    testPhone: undefined,
    testStay: undefined,
    nativeCalling: cfg,
  }, undefined, false, { browserAssistant: true }, false, availableLive)
  const deskConfig = await h.app.request('/api/staff/whatsapp', { headers: h.headers })
  expect(await deskConfig.json()).toMatchObject({ sandbox: false, inboundCalling: 'configured' })
  const phone = createCasePhoneHandoff({
    deps: h.http,
    directory: h.dir,
    nativeCalling: cfg,
    resolveWhatsAppCase: h.channel.caseForIncomingCall,
    resolveSender: h.channel.senderForCase,
  })
  cleanups.push(() => phone.close())
  const app = createApp({
    ...h.http,
    mount: [
      { path: '/api/phone', app: phone.app },
      { path: '/api/staff/cases/:id/phone', app: phone.app },
    ],
  })
  const post = (path: string, body: unknown) =>
    app.request(path, signedWebhookFixture(body, { issuedAt: h.clock.now() }))
  const answerPath = '/api/phone/answer'
  const newCall = () => ({
    from: handset,
    to: sender,
    endpoint_type: 'whatsapp',
    uuid: randomUUID(),
    conversation_uuid: 'CON-' + randomUUID(),
  })
  expect(await (await post(answerPath, newCall())).text()).not.toContain('"connect"')
  const invite = await h.app.request('/api/staff/whatsapp/invite', {
    method: 'POST',
    headers: h.headers,
    body: JSON.stringify({ reservationId: h.stay.id }),
  })
  const { url } = (await invite.json()) as { url: string }
  await h.callback('inbound', h.incoming(new URL(url).searchParams.get('text')!))
  await h.callback('inbound', h.incoming('Hallo, die Heizung bleibt kalt.'))
  const cs = Object.values(h.engine.world().cases)[0]!
  const beforeVoiceRequest = h.sent.length
  await h.callback('inbound', h.incoming('Can I call you?'))
  expect(h.sent.slice(beforeVoiceRequest)).toHaveLength(1)
  expect(h.sent.at(-1)?.text).toMatch(/Hörer|phone at the top/i)
  expect(h.channel.caseForIncomingCall(handset)?.id).toBe(cs.id)
  const leg = newCall()
  const unsigned = await app.request(answerPath, { method: 'POST', body: JSON.stringify(leg) })
  expect(unsigned.status).toBe(401)
  const actions = (await (await post(answerPath, leg)).json()) as {
    action: string
    endpoint?: unknown[]
    eventUrl?: string[]
  }[]
  const desk = actions.find((a) => a.action === 'connect')!
  expect(desk.endpoint).toEqual([cfg.endpoint])
  const staffPath = '/api/staff/cases/' + cs.id + '/phone'
  const status = async () =>
    (
      (await (await app.request(staffPath, { headers: h.headers })).json()) as {
        whatsAppCall: { state: string }
      }
    ).whatsAppCall.state
  expect((await app.request(staffPath)).status).toBe(401)
  expect(await status()).toBe('ringing')
  const staffLeg = {
    uuid: randomUUID(),
    conversation_uuid: leg.conversation_uuid,
    direction: 'outbound',
    to_user: 'guest-desk',
    endpoint_type: 'app',
    status: 'answered',
  }
  await post(new URL(desk.eventUrl![0]!).pathname, staffLeg)
  expect(await status()).toBe('connected')
  await h.staff(cs.id, 'Ich kläre den Heizungsbesuch mit der Haustechnik.')
  await h.callback('inbound', h.incoming('Danke, ich bin noch im Apartment.'))
  expect(h.sent.some((s) => s.phone === handset && s.text.includes('Heizungsbesuch'))).toBe(true)
  expect(h.engine.world().cases[cs.id]?.transcript.some((m) => m.text.includes('noch im Apartment'))).toBe(
    true,
  )
  expect(Object.keys(h.engine.world().cases)).toEqual([cs.id])
  await post('/api/phone/events', {
    uuid: leg.uuid,
    conversation_uuid: leg.conversation_uuid,
    status: 'completed',
  })
  expect(await status()).toBe('ended')

  const missed = newCall()
  await post(answerPath, missed)
  await post('/api/phone/events', { ...missed, status: 'completed' })
  await phone.sync()
  await phone.sync()
  const followUp = Object.values(h.engine.world().questions).filter(q => String(q.id).startsWith('wa-missed-'))
  expect(followUp).toHaveLength(1)
  expect(followUp[0]).toMatchObject({ status: 'open', team: 'guest_comms', caseIds: [cs.id], ticketId: cs.ticketIds[0] })

  const actor = { kind: 'system', component: 'fixture' } as const
  await h.engine.submit([{ actor, payload: { type: 'case.resolved', caseId: cs.id, confirmedBy: 'staff' } }])
  await h.callback('inbound', h.incoming('Die Spülmaschine verliert Wasser.'))
  await h.engine.submit([{ actor, payload: { type: 'case.reopened', caseId: cs.id, reason: 'staff' } }])
  expect(h.channel.caseForIncomingCall(handset)).toBeUndefined()
  expect(await (await post(answerPath, newCall())).text()).not.toContain('"connect"')
})

const tradesPhone = '447700900093'
async function crewTransport(transport?: Parameters<typeof openWhatsApp>[3]) {
  const enrollment = new Map<string, ContractorId>()
  const h = await openHeatingVisit(undefined, enrollment, transport)
  const partner = h.engine.world().tickets[h.id]!.contractorId!
  enrollment.set(tradesPhone, partner)
  const incoming = (text: string, uuid = randomUUID(), extra: Record<string, unknown> = {}) =>
    h.incoming(text, uuid, { from: tradesPhone, ...extra })
  const send = async (text: string) => h.callback('inbound', incoming(text))
  return { ...h, partner, enrollment, crewIncoming: incoming, crewSend: send }
}
it('accepts only explicitly enrolled tradespeople and handles their signed text on the portal job, including the guest ETA and the desk response', async () => {
  const h = await crewTransport()
  expect(() => enrolledCrew(JSON.stringify({ a: '+' + tradesPhone, b: '+' + tradesPhone }))).toThrow()
  expect(() => enrolledCrew(JSON.stringify({ a: '+' + handset }), handset)).toThrow()
  const bad = await h.callback('inbound', h.crewIncoming('ANNEHMEN'), 'not-our-secret')
  expect(bad.status).toBe(401)
  expect(h.engine.world().tickets[h.id]?.status).toBe('dispatched')
  const desk = (await (await h.app.request('/api/crew/jobs', { headers: h.crew })).json()) as {
    jobs: { id: string; whatsappUrl?: string }[]
  }
  expect(desk.jobs.find((j) => j.id === h.id)?.whatsappUrl).toBe(
    'https://wa.me/' + sender + '?text=' + encodeURIComponent('AUFTRAG #' + crewTicketRef(h.id)),
  )
  await h.crewSend('AUFTRÄGE')
  expect(h.sent.filter((msg) => msg.phone === tradesPhone).at(-1)).toMatchObject({
    phone: tradesPhone,
    text: expect.stringContaining(crewTicketRef(h.id)),
  })
  await h.crewSend('AUFTRAG #' + crewTicketRef(h.id))
  await h.crewSend('ANNEHMEN')
  expect(h.engine.world().tickets[h.id]?.status).toBe('accepted')
  expect(h.sent.filter((s) => s.phone === tradesPhone).at(-1)?.text).toContain('Wann kommst du beim Gast an?')
  const eta = h.crewIncoming('Ich bin in 30 bis 45 Minuten da.')
  await h.callback('inbound', eta)
  await h.callback('inbound', eta)
  expect(h.engine.world().tickets[h.id]?.arrival?.plan.kind).toBe('window')
  expect(h.sent.filter((s) => s.phone === handset && s.text.includes('rechnet mit der Ankunft'))).toHaveLength(1)
  await h.crewSend('Frage: Wer bringt das Ersatzventil?')
  const question = Object.values(h.engine.world().questions).find((q) =>
    q.bundleKey.startsWith('crew-whatsapp-question/'),
  )!
  expect(question).toMatchObject({ ticketId: h.id, team: 'local_ops', text: 'Wer bringt das Ersatzventil?' })
  expect(
    (
      await h.post(
        '/api/staff/questions/' + question.id + '/answer',
        {
          via: 'text',
          answerText: 'Das Lager liefert es.',
          understoodAs: 'Lieferung aus Lager',
          store: { as: 'none', scope: { level: 'case' } },
        },
        h.headers,
      )
    ).status,
  ).toBe(200)
  await h.channel.flush()
  expect(h.sent.some((s) => s.phone === tradesPhone && s.text.includes('Das Lager liefert es.'))).toBe(true)
  expect(h.sent.some((s) => s.phone === handset && s.text.includes('Das Lager liefert es.'))).toBe(false)
  await h.crewSend('Bericht erledigt: Ventil eingebaut')
  expect(h.sent.filter((msg) => msg.phone === tradesPhone).at(-1)?.text).toContain('geprüftes Video')
  expect(h.engine.world().tickets[h.id]?.status).toBe('accepted')
  expect(Object.keys(h.engine.world().cases)).toHaveLength(1)
})
it('rejects a delayed tradesperson update after dispatch changes, including the same company taking it on again', async () => {
  const h = await crewTransport()
  const delayed = h.crewIncoming('Vor Ort')
  h.clock.set(new Date(+h.clock.now() + 120_000))
  await h.engine.submit([
    {
      actor: { kind: 'system', component: 'fixture' },
      payload: {
        type: 'ticket.dispatched',
        ticketId: h.id,
        contractorId: h.partner,
        channelMessageId: 'new-work-order',
      },
    },
  ])
  await h.callback('inbound', delayed)
  expect(h.engine.world().tickets[h.id]?.arrival).toBeUndefined()
  expect(h.sent.filter((msg) => msg.phone === tradesPhone).at(-1)?.text).toMatch(/aktuellen Aufträgen/iu)
})
it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0)(
  'opens an authentic Opus voice fixture, previews a transcribed time and applies it once only after matching confirmation',
  async () => {
    const audio = execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=f=390:d=0.3',
      '-c:a',
      'libopus',
      '-f',
      'ogg',
      'pipe:1',
    ])
    const stt = vi.fn(async ({ audio }: { audio: Uint8Array }) => {
      expect(Buffer.from(audio).subarray(0, 4).toString()).toBe('RIFF')
      return { text: 'Ich bin in dreißig bis fünfundvierzig Minuten da.' }
    })
    const request = vi.fn(async () => new Response(audio, { headers: { 'content-type': 'audio/ogg; codecs=opus' } }))
    const h = await crewTransport({
      crewSpeechToText: { ref: { provider: 'fixture', model: 'test-transcript' }, transcribe: stt },
      crewMediaRequest: request,
    })
    const voice = h.crewIncoming('', randomUUID(), {
      message_type: 'audio',
      audio: { url: 'https://api-eu.nexmo.com/v3/media/' + randomUUID() },
    })
    await h.callback('inbound', voice)
    await h.callback('inbound', voice)
    expect(request).toHaveBeenCalledTimes(1)
    expect(stt).toHaveBeenCalledTimes(1)
    expect(h.engine.world().tickets[h.id]?.status).toBe('dispatched')
    expect(h.engine.world().cases[h.c.id]?.media).toHaveLength(0)
    const token = /BESTÄTIGEN ([A-F0-9]{8})/.exec(h.sent.filter((msg) => msg.phone === tradesPhone).at(-1)!.text)![1]
    await h.crewSend('BESTÄTIGEN 00000000')
    expect(h.engine.world().tickets[h.id]?.arrival).toBeUndefined()
    const signed = h.crewIncoming('BESTÄTIGEN ' + token)
    await h.callback('inbound', signed)
    await h.callback('inbound', signed)
    expect(h.sent.filter((s) => s.phone === handset && s.text.includes('rechnet mit der Ankunft'))).toHaveLength(1)
    expect(h.engine.world().tickets[h.id]?.arrival?.plan.kind).toBe('window')
  },
)

it('preserves the latest ETA if an older message for the same job reaches WhatsApp later', async () => {
  const h = await crewTransport()
  const old = h.crewIncoming('in 50 bis 60 Minuten')
  h.clock.set(new Date(+h.clock.now() + 60_000))
  const latest = h.crewIncoming('in 15 bis 20 Minuten')
  await h.callback('inbound', latest)
  await h.callback('inbound', old)
  expect(h.engine.world().tickets[h.id]?.arrival?.revision).toBe(latest.message_uuid)
  expect(h.sent.filter((s) => s.phone === handset && s.text.includes('rechnet mit der Ankunft'))).toHaveLength(1)
})

it.each(['scheduled', 'reported'] as const)('keeps a delayed ETA off a newly %s visit', async (change) => {
  const h = await crewTransport()
  await h.crewSend('in 15 bis 20 Minuten')
  const late = h.crewIncoming('in 50 bis 60 Minuten')
  h.clock.set(new Date(+h.clock.now() + 60_000))
  if (change === 'scheduled') {
    await h.engine.submit([
      {
        actor: { kind: 'system', component: 'fixture' },
        payload: {
          type: 'ticket.scheduled',
          ticketId: h.id,
          source: 'staff',
          window: {
            from: isoTime(new Date(+h.clock.now() + 7_200_000)),
            to: isoTime(new Date(+h.clock.now() + 10_800_000)),
          },
        },
      },
    ])
  } else {
    await h.crewSend('Bericht teilweise: Das Ersatzventil ist bestellt.')
  }
  expect(h.engine.world().tickets[h.id]?.arrival).toBeUndefined()
  await h.callback('inbound', late)
  expect(h.engine.world().tickets[h.id]?.arrival).toBeUndefined()
  expect(h.sent.filter((s) => s.phone === handset && s.text.includes('rechnet mit der Ankunft'))).toHaveLength(1)
})

it('applies a quoted crew update to its original assignment even after another job is selected', async () => {
  const h = await crewTransport()
  const actor = { kind: 'system', component: 'fixture' } as const
  await h.crewSend('STATUS')
  const first = h.sent.filter((s) => s.phone === tradesPhone).at(-1)!
  await h.engine.submit([{ actor, payload: { type: 'case.resolved', caseId: h.c.id, confirmedBy: 'staff' } }])
  await h.callback('inbound', h.incoming('Die Waschmaschine verliert Wasser.'))
  const other = Object.values(h.engine.world().cases).find((c) => c.id !== h.c.id)!
  const second = other.ticketIds[0]!
  await h.engine.submit([
    { actor, payload: { type: 'case.reopened', caseId: h.c.id, reason: 'staff' } },
    {
      actor,
      payload: {
        type: 'ticket.dispatched',
        ticketId: second,
        contractorId: h.partner,
        channelMessageId: 'washing-machine-visit',
      },
    },
  ])
  await h.crewSend('AUFTRAG #' + crewTicketRef(second))
  const quoted = (id: string, text: string) =>
    h.callback('inbound', h.crewIncoming(text, randomUUID(), { context: { message_uuid: id } }))
  await quoted(randomUUID(), 'Vor Ort')
  expect(h.engine.world().tickets[second]?.arrival).toBeUndefined()
  await quoted(first.id, 'in 30 bis 45 Minuten')
  const current = h.engine.world().tickets[h.id]?.arrival
  expect(current?.plan.kind).toBe('window')
  await quoted(first.id, 'in 40 bis 55 Minuten')
  expect(h.engine.world().tickets[h.id]?.arrival?.revision).toBe(current?.revision)
  expect(h.engine.world().tickets[second]?.arrival).toBeUndefined()
})

it.skipIf(!process.env.ARBIO_TEST_CREW_OPUS || !process.env.LOCAL_WHISPER_MODEL)(
  'transcribes the synthetic German ETA with the real local recognizer and sends the confirmed ETA to the guest fixture',
  async () => {
    const audio = readFileSync(process.env.ARBIO_TEST_CREW_OPUS!)
    const { logger, clock } = testDeps()
    const stt = createLocalSpeechToText({ modelPath: process.env.LOCAL_WHISPER_MODEL! }, { logger, clock })
    const h = await crewTransport({
      crewSpeechToText: stt,
      crewMediaRequest: async () => new Response(audio, { headers: { 'content-type': 'audio/ogg' } }),
    })
    await h.callback(
      'inbound',
      h.crewIncoming('', randomUUID(), {
        message_type: 'audio',
        audio: { url: 'https://api-eu.nexmo.com/v3/media/' + randomUUID() },
      }),
    )
    const preview = h.sent.filter((s) => s.phone === tradesPhone).at(-1)?.text
    expect(preview).toContain('Ankunft in 30 bis 45 Minuten')
    const code = /BESTÄTIGEN ([A-F0-9]{8})/.exec(preview!)![1]!
    await h.crewSend('BESTÄTIGEN ' + code)
    expect(h.sent.filter((s) => s.phone === handset && s.text.includes('rechnet mit der Ankunft'))).toHaveLength(1)
  },
  120000,
)

it('discards a durably queued tradesperson command if the handset enrollment changes before restart', async () => {
  const h = await crewTransport()
  const queued = h.crewIncoming('Vor Ort')
  expect((await h.app.request('/webhooks/whatsapp/inbound', signedWebhookFixture(queued))).status).toBe(200)
  await h.close()
  const recovered = await service(h.dir, { crewPhones: new Map() })
  await recovered.channel.flush()
  expect(recovered.engine.world().tickets[h.id]?.arrival).toBeUndefined()
  expect(Object.values(recovered.engine.world().cases)).toHaveLength(1)
  expect(recovered.sent.some((s) => s.phone === tradesPhone)).toBe(false)
})
it('keeps a previously paired guest handset out of the crew lane if an operator tries to reuse that number', async () => {
  const h = await crewTransport()
  h.enrollment.set(handset, h.partner)
  await h.callback('inbound', h.incoming('ANNEHMEN'))
  expect(h.engine.world().tickets[h.id]?.status).toBe('dispatched')
  expect(h.channel.senderForCase(h.c.id)).toBeUndefined()
  await h.crewSend('Rückmeldung in 15 Minuten')
  expect(h.sent.some((s) => s.phone === handset && s.text.includes('steht noch nicht fest'))).toBe(false)
})

function repairProofFixture() {
  return execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=teal:s=96x64:d=0.5',
    '-f',
    'lavfi',
    '-i',
    'sine=f=400:d=0.5',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-movflags',
    'frag_keyframe+empty_moov',
    '-f',
    'mp4',
    'pipe:1',
  ])
}

it('reads ordinary crew replies for an offer, status, incomplete work and a refusal', async () => {
  const h = await crewTransport()
  await h.crewSend('Hallo, ich übernehme den Einsatz für euch.')
  expect(h.engine.world().tickets[h.id]?.status).toBe('accepted')
  await h.crewSend('Wie ist der aktuelle Stand meines Auftrags?')
  expect(h.sent.filter((m) => m.phone === tradesPhone).at(-1)?.text).toContain('angenommen')
  expect(
    Object.values(h.engine.world().questions).filter((q) => q.bundleKey.startsWith('crew-whatsapp-question/')),
  ).toHaveLength(0)
  await h.crewSend('Ich habe das Ventil provisorisch abgedichtet.')
  expect(h.engine.world().tickets[h.id]?.reports.at(-1)?.outcome).toBe('partial')

  const declined = await crewTransport()
  await declined.crewSend('Tut mir leid, ich kann heute leider nicht kommen.')
  expect(declined.engine.world().tickets[declined.id]?.status).toBe('declined')
})

it
  .skipIf(spawnSync('ffmpeg', ['-version']).status !== 0)
  .each(['web', 'whatsapp-report-first', 'whatsapp-video-first'] as const)(
  'keeps an authentic repair clip and report on the job until the guest confirms, via %s',
  async (lane) => {
    const bytes = repairProofFixture()
    const request = vi.fn(async () => new Response(bytes, { headers: { 'content-type': 'video/mp4' } }))
    const h = await crewTransport({ crewMediaRequest: request })
    await h.crewSend('ANNEHMEN')
    const note = 'Ich habe das Ventil ersetzt. Die Heizung funktioniert wieder.'
    const video = h.crewIncoming('', randomUUID(), {
      message_type: 'video',
      video: { url: 'https://api-eu.nexmo.com/v3/media/' + randomUUID() },
    })
    if (lane === 'web') {
      const form = new FormData()
      form.set('action', JSON.stringify({ requestId: randomUUID(), action: { kind: 'report', outcome: 'done', note } }))
      form.set('video', new Blob([bytes], { type: 'video/mp4' }), 'reparatur.mp4')
      expect((await h.app.request(h.path + '/actions', { method: 'POST', headers: h.crew, body: form })).status).toBe(
        200,
      )
    } else {
      const written = h.crewIncoming(note)
      const [first, second] = lane === 'whatsapp-report-first' ? [written, video] : [video, written]
      await h.callback('inbound', first)
      expect(h.engine.world().tickets[h.id]?.status).toBe('accepted')
      await h.callback('inbound', second)
      await h.callback('inbound', first)
      await h.callback('inbound', second)
      expect(request).toHaveBeenCalledTimes(1)
    }
    const job = h.engine.world().tickets[h.id]!
    expect(job.status).toBe('done_unconfirmed')
    expect(job.reports).toHaveLength(1)
    const ids = job.reports[0]!.details.proofMediaIds!
    expect(ids).toHaveLength(1)
    expect((await h.http.media.getMeta(ids[0]!))?.kind).toBe('video')
    await h.crewSend('in 20 bis 30 Minuten')
    expect(h.engine.world().tickets[h.id]?.arrival).toBeUndefined()
    await h.crewSend('Ich konnte das nur provisorisch abdichten.')
    expect(h.engine.world().tickets[h.id]?.reports).toHaveLength(1)
    await h.crewSend('Wie ist der Zugang zum Auftrag geregelt?')
    expect(
      Object.values(h.engine.world().questions).filter((q) => q.bundleKey.startsWith('crew-whatsapp-question/')),
    ).toHaveLength(0)
    for (const prompt of ['Welche Aufträge habe ich?', 'Auftrag #' + crewTicketRef(h.id)]) {
      await h.crewSend(prompt)
      const reply = h.sent.filter((m) => m.phone === tradesPhone).at(-1)?.text
      expect(reply).toContain('Bestätigung des Gasts')
      expect(reply).not.toContain('übernehmen')
    }
    await h.crewSend('Wie ist der Stand?')
    expect(h.sent.filter((m) => m.phone === tradesPhone).at(-1)?.text).toMatch(/Bestätigung|bestätigt/iu)
    await h.callback('inbound', h.incoming('Ja'))
    expect(h.engine.world().cases[h.c.id]?.status).toBe('resolved')
  },
)

it('offers replyable jobs and applies natural text only to the quoted assignment', async () => {
  const h = await crewTransport()
  await h.crewSend('AUFTRAG #' + crewTicketRef(h.id))
  const actor = { kind: 'system', component: 'fixture' } as const
  await h.engine.submit([{ actor, payload: { type: 'case.resolved', caseId: h.c.id, confirmedBy: 'staff' } }])
  await h.callback('inbound', h.incoming('Die Waschmaschine verliert Wasser.'))
  const other = Object.values(h.engine.world().cases).find((c) => c.id !== h.c.id)!
  const second = other.ticketIds[0]!
  await h.engine.submit([
    { actor, payload: { type: 'case.reopened', caseId: h.c.id, reason: 'staff' } },
    {
      actor,
      payload: {
        type: 'ticket.dispatched',
        ticketId: second,
        contractorId: h.partner,
        channelMessageId: 'second-offer',
      },
    },
  ])
  await h.crewSend('Gerne, ich übernehme das.')
  expect(h.engine.world().tickets[h.id]?.status).toBe('dispatched')
  expect(h.engine.world().tickets[second]?.status).toBe('dispatched')
  const card = h.sent
    .filter((m) => m.phone === tradesPhone && m.text.startsWith('Auftrag #' + crewTicketRef(second)))
    .at(-1)!
  expect(card).toBeDefined()
  await h.callback(
    'inbound',
    h.crewIncoming('Geht klar, ich übernehme den Einsatz.', randomUUID(), { context: { message_uuid: randomUUID() } }),
  )
  expect(h.engine.world().tickets[second]?.status).toBe('dispatched')
  await h.callback(
    'inbound',
    h.crewIncoming('Geht klar, ich übernehme den Einsatz.', randomUUID(), { context: { message_uuid: card.id } }),
  )
  expect(h.engine.world().tickets[second]?.status).toBe('accepted')
  expect(h.engine.world().tickets[h.id]?.status).toBe('dispatched')
  await h.crewSend('in 20 bis 30 Minuten')
  expect(h.engine.world().tickets[second]?.arrival?.plan.kind).toBe('window')
  expect(h.engine.world().tickets[h.id]?.arrival).toBeUndefined()
  await h.engine.submit([{ actor, payload: { type: 'ticket.closed', ticketId: second, reason: 'staff_closed' } }])
  await h.crewSend('Ich übernehme diesen Einsatz.')
  expect(h.engine.world().tickets[h.id]?.status).toBe('dispatched')
  const remaining = h.sent.filter((m) => m.phone === tradesPhone).at(-1)!
  expect(remaining.text).toContain(crewTicketRef(h.id))
  await h.callback(
    'inbound',
    h.crewIncoming('Ich übernehme diesen Einsatz.', randomUUID(), { context: { message_uuid: remaining.id } }),
  )
  expect(h.engine.world().tickets[h.id]?.status).toBe('accepted')
  await h.crewSend('Wie ist der Stand?')
  expect(h.sent.filter((m) => m.phone === tradesPhone).at(-1)?.text).toContain('angenommen')
})

it('keeps qualified offers out of the assignment and an unfinished repair out of guest closure', async () => {
  const h = await crewTransport()
  await h.crewSend('Ich übernehme den Einsatz, wenn ihr 200 Euro extra bezahlt.')
  expect(h.engine.world().tickets[h.id]?.status).toBe('dispatched')
  expect(Object.values(h.engine.world().questions).some((q) => q.ticketId === h.id && q.text.includes('200'))).toBe(
    true,
  )
  await h.crewSend('Alles klar, ich übernehme den Einsatz.')
  await h.crewSend('Der Auftrag ist noch nicht fertig.')
  expect(h.engine.world().tickets[h.id]?.reports).toHaveLength(0)
  expect(h.engine.world().tickets[h.id]?.status).toBe('accepted')
})

it('keeps an invalid video and a clip from a superseded visit off the repair report', async () => {
  const request = vi.fn(async () => new Response('invalid', { headers: { 'content-type': 'video/mp4' } }))
  const h = await crewTransport({ crewMediaRequest: request })
  await h.crewSend('ANNEHMEN')
  const video = () =>
    h.crewIncoming('', randomUUID(), {
      message_type: 'video',
      video: { url: 'https://api-eu.nexmo.com/v3/media/' + randomUUID() },
    })
  await h.callback('inbound', video())
  await h.crewSend('Ventil ersetzt, funktioniert wieder.')
  expect(request).toHaveBeenCalledTimes(1)
  expect(h.engine.world().tickets[h.id]?.reports).toHaveLength(0)
  const old = h.sent.filter((m) => m.phone === tradesPhone).at(-1)!
  h.clock.set(new Date(+h.clock.now() + 63_000))
  await h.engine.submit([
    {
      actor: { kind: 'system', component: 'fixture' },
      payload: {
        type: 'ticket.scheduled',
        ticketId: h.id,
        window: { from: isoTime(new Date(+h.clock.now() + 60_000)), to: isoTime(new Date(+h.clock.now() + 180_000)) },
        source: 'contractor',
      },
    },
  ])
  await h.callback('inbound', h.crewIncoming('Ventil ersetzt.', randomUUID(), { context: { message_uuid: old.id } }))
  await h.crewSend('Ventil ersetzt.')
  expect(request).toHaveBeenCalledTimes(1)
  expect(h.engine.world().tickets[h.id]?.reports).toHaveLength(0)
})

it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0).each([false, true])(
  'confirms the right voice preview in ordinary words even with a replaced preview: %s',
  async (replace) => {
    const bytes = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=f=400:d=0.3',
      '-c:a',
      'libopus',
      '-f',
      'ogg',
      'pipe:1',
    ])
    const h = await crewTransport({
      crewMediaRequest: async () => new Response(bytes, { headers: { 'content-type': 'audio/ogg' } }),
      crewSpeechToText: {
        ref: { provider: 'test', model: 'fixed' },
        transcribe: async () => ({ text: 'Gerne, ich übernehme den Einsatz.' }),
      },
    })
    const audio = () =>
      h.crewIncoming('', randomUUID(), {
        message_type: 'audio',
        audio: { url: 'https://api-eu.nexmo.com/v3/media/' + randomUUID() },
      })
    await h.callback('inbound', audio())
    const first = h.sent.filter((m) => m.phone === tradesPhone).at(-1)!
    expect(first.text).toContain('Auftrag annehmen')
    if (replace) {
      await h.callback('inbound', audio())
      const second = h.sent.filter((m) => m.phone === tradesPhone).at(-1)!
      await h.callback('inbound', h.crewIncoming('Ja, genau.', randomUUID(), { context: { message_uuid: first.id } }))
      await h.crewSend('Ja, genau.')
      expect(h.engine.world().tickets[h.id]?.status).toBe('dispatched')
      await h.callback('inbound', h.crewIncoming('Ja, genau.', randomUUID(), { context: { message_uuid: second.id } }))
    } else await h.crewSend('Ja, genau.')
    expect(h.engine.world().tickets[h.id]?.status).toBe('accepted')
    expect(h.engine.eventsOfCase(h.c.id).filter((e) => e.payload.type === 'ticket.accepted')).toHaveLength(1)
  },
)

it('rechecks the assignment after interpreting a natural message', async () => {
  let started!: () => void, release!: () => void
  const interpreting = new Promise<void>((r) => {
    started = r
  })
  const proceed = new Promise<void>((r) => {
    release = r
  })
  const h = await crewTransport({
    crewInterpret: async (input) => {
      expect(input.ticket.status).toBe('dispatched')
      started()
      await proceed
      return { intent: 'accept', confidence: 0.95, suspectedInjection: false, details: {} }
    },
  })
  const sent = h.crewSend('Ich kümmere mich gerne darum.')
  await interpreting
  h.enrollment.delete(tradesPhone)
  release()
  await sent
  expect(h.engine.world().tickets[h.id]?.status).toBe('dispatched')
})

it('checks explicit fees before booking even if the contractor model misses them', async () => {
  const h = await crewTransport({
    crewInterpret: async () => ({ intent: 'accept', confidence: 0.95, suspectedInjection: false, details: {} }),
  })
  for (const text of [
    'Ich übernehme, Anfahrt 80 Euro extra.',
    'Ich kann kommen, sofern der Gast den Zuschlag übernimmt.',
  ]) {
    await h.crewSend(text)
    expect(h.engine.world().tickets[h.id]?.status).toBe('dispatched')
  }
  expect(
    Object.values(h.engine.world().questions).filter(
      (q) => q.ticketId === h.id && q.bundleKey.startsWith('crew-whatsapp-question/'),
    ),
  ).toHaveLength(2)
})

it('routes an access question to the desk and refuses an ambiguous local model timestamp', async () => {
  const h = await crewTransport({
    crewInterpret: async () => ({
      intent: 'schedule',
      confidence: 0.95,
      suspectedInjection: false,
      window: { from: '2030-03-05T01:30:00', to: '2030-03-05T02:30:00' } as never,
      details: {},
    }),
  })
  await h.crewSend('ANNEHMEN')
  await h.crewSend('Wie ist der Zugang zum Auftrag geregelt?')
  expect(Object.values(h.engine.world().questions).some((q) => q.text.includes('Zugang') && q.ticketId === h.id)).toBe(
    true,
  )
  await h.crewSend('Morgen kann ich vorbeikommen.')
  expect(h.engine.world().tickets[h.id]?.status).toBe('accepted')
})

it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0)(
  'resumes a pending report after restart even if its complementary video webhook arrives out of order',
  async () => {
    const clip = repairProofFixture()
    const h = await crewTransport()
    await h.crewSend('ANNEHMEN')
    const earlier = h.crewIncoming('', randomUUID(), {
      message_type: 'video',
      video: { url: 'https://api-eu.nexmo.com/v3/media/' + randomUUID(), caption: 'Hier ist das Video.' },
    })
    h.clock.set(new Date(+h.clock.now() + 3_000))
    await h.crewSend('Das Ventil ist ausgetauscht. Das Gerät läuft wieder.')
    await h.close()
    const recovered = await service(h.dir, { crewPhones: h.enrollment }, undefined, false, {
      crewMediaRequest: async () => new Response(clip, { headers: { 'content-type': 'video/mp4' } }),
    })
    recovered.clock.set(h.clock.now())
    await recovered.callback('inbound', earlier)
    await recovered.callback('inbound', earlier)
    const job = recovered.engine.world().tickets[h.id]!
    expect(job.status).toBe('done_unconfirmed')
    expect(job.reports).toHaveLength(1)
    expect(job.reports[0]?.details.proofMediaIds).toHaveLength(1)
  },
)

it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0)(
  'checks crew enrollment again while downloading a captioned repair video',
  async () => {
    let started!: () => void, release!: () => void
    const opening = new Promise<void>((r) => {
        started = r
      }),
      go = new Promise<void>((r) => {
        release = r
      })
    const clip = repairProofFixture()
    const h = await crewTransport({
      crewMediaRequest: async () => {
        started()
        await go
        return new Response(clip, { headers: { 'content-type': 'video/mp4' } })
      },
    })
    await h.crewSend('ANNEHMEN')
    const accepted = h.callback(
      'inbound',
      h.crewIncoming('', randomUUID(), {
        message_type: 'video',
        video: { url: 'https://api-eu.nexmo.com/v3/media/' + randomUUID(), caption: 'Das Ventil ist ausgetauscht.' },
      }),
    )
    await opening
    h.enrollment.delete(tradesPhone)
    release()
    await accepted
    expect(h.engine.world().tickets[h.id]?.reports).toHaveLength(0)
  },
)

it('chooses a case entirely in WhatsApp, then renews the exact camera link across later conversations and lost delivery', async () => {
  const h = await service(undefined, {testLanguage:'de'})
  const first = await h.engine.openCase({reservationId:h.stay.id,channel:'web'})
  const second = await h.engine.openCase({reservationId:h.stay.id,channel:'web'})
  for (const [caseId, text] of [[first,'Die Heizung bleibt kalt.'],[second,'Der Backofen zeigt einen Fehler.']] as const) {
    await h.engine.submit([{actor:{kind:'guest',reservationId:h.stay.id}, payload:{type:'guest.message_received',
      caseId,messageId:h.http.ids.next('message'),text,via:'chat',mediaIds:[]}}])
  }
  const receive = async (text:string, quote?:string) => {
    const message = h.incoming(text,randomUUID(),quote ? {context:{message_uuid:quote}} : {})
    expect((await h.callback('inbound',message)).status).toBe(200)
    return message
  }
  const sentLinks = () => h.sent.filter(m => m.text.includes('#invite='))
  const lastMenu = () => h.sent.findLast(m => m.text.includes('Für welches Anliegen brauchst du die Kamera?'))!
  const db = new DatabaseSync(join(h.dir,'whatsapp.sqlite'))
  try {
    // No prior camera link to quote. The signed handset can select either open web case in the chat.
    await receive('Bitte sende mir einen Kameralink.')
    expect(sentLinks()).toHaveLength(0)
    const menu = lastMenu()
    expect(menu.text).not.toContain('https://')
    expect(menu.text).toContain('1. Die Heizung bleibt kalt.')
    expect(menu.text).toContain('2. Der Backofen zeigt einen Fehler.')
    const caseOf = (ref:string) => db.prepare('SELECT caseId FROM outbound WHERE ref=?').get(ref)?.caseId
    const pick = await receive('Video 1')
    await h.callback('inbound',pick)
    const firstLink = sentLinks().at(-1)!
    expect(sentLinks()).toHaveLength(1)
    expect(caseOf(firstLink.ref)).toBe(first)
    // A later unrelated WhatsApp case and staff note replace the latest generic prompt.
    await receive('Der Wasserhahn im Badezimmer tropft.')
    const unrelated = Object.values(h.engine.world().cases).find(c => c.channel==='whatsapp')!
    await h.staff(unrelated.id,'Wir prüfen den Wasserhahn.')
    await h.channel.flush()
    await receive('Ich möchte einen Videochat starten.')
    expect(sentLinks()).toHaveLength(1)
    expect(lastMenu().text).toContain('Der Wasserhahn im Badezimmer tropft.')
    expect(lastMenu().text).toContain('Die Heizung bleibt kalt.')
    await h.callback('status',{channel:'whatsapp',from:sender,to:handset,message_uuid:firstLink.id,
      timestamp:h.clock.now().toISOString(),status:'rejected'})
    expect(db.prepare('SELECT state FROM outbound WHERE ref=?').get(firstLink.ref)?.state).toBe('failed')
    const before = sentLinks().length
    const retry = await receive('Ich habe den Videolink nicht bekommen.')
    await h.callback('inbound',retry)
    expect(sentLinks()).toHaveLength(before+1)
    expect(caseOf(sentLinks().at(-1)!.ref)).toBe(first)

    // After an offer for another case, an explicit older quote still picks the original issue.
    await receive('2',menu.id)
    const secondLink=sentLinks().at(-1)!
    expect(caseOf(secondLink.ref)).toBe(second)
    await receive('Could I have a new video link?', firstLink.id)
    expect(caseOf(sentLinks().at(-1)!.ref)).toBe(first)
    await receive('Send it again please.',secondLink.id)
    expect(caseOf(sentLinks().at(-1)!.ref)).toBe(second)
    const count=sentLinks().length
    await receive('Bitte schickt mir einen neuen Video-Link.')
    expect(sentLinks()).toHaveLength(count)
    expect(lastMenu().text).toContain('Der Backofen zeigt einen Fehler.')
    await receive('Video',randomUUID())
    expect(sentLinks()).toHaveLength(count)
    expect(Object.keys(h.engine.world().cases)).toHaveLength(3)
    await h.engine.submit([{actor:{kind:'staff',staffId:asId<StaffId>('staff-test')},
      payload:{type:'case.resolved',caseId:first,confirmedBy:'staff'}}])
    await receive('Video',firstLink.id)
    expect(sentLinks()).toHaveLength(count)
    expect(lastMenu().text).not.toContain('Die Heizung bleibt kalt.')
    expect(lastMenu().text).toContain('Der Backofen zeigt einen Fehler.')
    await receive('2',menu.id)
    expect(caseOf(sentLinks().at(-1)!.ref)).toBe(second)
  } finally { db.close() }
})

it('keeps each WhatsApp menu page and each complete case selection below the provider limit', async () => {
  const h = await service()
  const cases: CaseId[] = []
  for (let index=0; index<19; index++) {
    cases.push(await h.engine.openCase({reservationId:h.stay.id,channel:'web'}))
  }
  const request = h.incoming('Could I have a new video link?')
  await h.callback('inbound', request)
  await h.callback('inbound', request)
  const pages = h.sent.filter(message => message.text.includes('Video 1') || message.text.includes('Video 9'))
  expect(pages).toHaveLength(3)
  const labels = pages.flatMap(page => {
    expect(page.text.length).toBeLessThanOrEqual(3990)
    expect(page.text).not.toContain('https://')
    return Array.from(page.text.matchAll(/^([0-9]+)\. /gm), match=>Number(match[1]))
  })
  expect(labels).toEqual(cases.map((_,index)=>index+1))
  // An unquoted answer may select an earlier page only from the most recently submitted menu.
  await h.callback('inbound', h.incoming('Video 5'))
  const link = h.sent.filter(message => message.text.includes('#invite='))
  expect(link).toHaveLength(1)
  const db = new DatabaseSync(join(h.dir,'whatsapp.sqlite'))
  try {
    expect(db.prepare('SELECT caseId FROM outbound WHERE ref=?').get(link[0]!.ref)?.caseId).toBe(cases[4])
    await h.callback('inbound', h.incoming('19',randomUUID(),{context:{message_uuid:pages[0]!.id}}))
    expect(h.sent.filter(m=>m.text.includes('#invite='))).toHaveLength(1)
    await h.callback('inbound', h.incoming('19',randomUUID(),{context:{message_uuid:pages[2]!.id}}))
    const selected = h.sent.filter(m=>m.text.includes('#invite='))
    expect(selected).toHaveLength(2)
    expect(db.prepare('SELECT caseId FROM outbound WHERE ref=?').get(selected[1]!.ref)?.caseId).toBe(cases[18])
  } finally { db.close() }

})

const evacuation = /verlass|verlassen|(?:geh|bring|begib|bleib).{0,100}(?:ins freie|nach draußen|hinaus|raus|in sicherheit|außerhalb)/i
const callForHelp = /ruf|wähl|notruf|verständig/i

it.each([
  { scene: 'first fire report', text: 'es brennt in der wohnung', previous: false },
  { scene: 'fire after the desk asks a question', text: 'es brennt in der wohnung', previous: true },
  { scene: 'current gas smell reported to the desk', text: 'Hier in der Wohnung riecht es nach Gas.', previous: true },
])('sends immediate emergency instructions as the first WhatsApp reply: $scene', async ({ text, previous }) => {
  const h = await service(undefined, { testLanguage: 'de' }, undefined, false, {}, true)
  const guestCases = () => Object.values(h.engine.world().cases).filter(c => c.channel === 'whatsapp' && c.reservationId === h.stay.id)
  let quoted: string | undefined
  if (previous) {
    await h.callback('inbound', h.incoming('Das WLAN ist langsam.'))
    const [active] = guestCases()
    await h.staff(active!.id, 'Leuchtet der Router grün?')
    await h.channel.flush()
    quoted = h.sent.at(-1)?.id
    expect(quoted).toBeDefined()
  }
  const before = h.sent.length
  const report = h.incoming(text, randomUUID(), quoted ? { context: { message_uuid: quoted } } : {})
  expect((await h.callback('inbound', report)).status).toBe(200)
  const first = h.sent[before]?.text ?? '(no guest reply)'
  expect(first).toMatch(/\b112\b/)
  expect(first).toMatch(evacuation)
  expect(first).toMatch(callForHelp)
  if (text.includes('Gas')) {
    expect(first).toMatch(/schalter|elektrisch/i)
  }
  const [active] = guestCases()
  expect(guestCases()).toHaveLength(1)
  if (previous) expect(active!.owner).toMatchObject({ kind: 'staff' })
  await h.callback('inbound', report)
  expect(h.sent.slice(before).filter(m => /\b112\b/.test(m.text))).toHaveLength(1)
  expect(h.phone).not.toHaveBeenCalled()
})

it('recognizes a short emergency reply quoted against an outstanding access question', async () => {
  const s = await whatsappPlanScenario(true)
  await s.propose(1)
  const prior = s.latest('Darf die Technik')
  const before = s.h.sent.length
  await s.reply('Feuer!', prior)
  const first = s.h.sent[before]?.text ?? '(no guest reply)'
  expect(first).toMatch(/\b112\b/)
  expect(first).toMatch(evacuation)
  expect(s.events().some(event => event.type === 'plan.confirmed' || event.type === 'plan.correction_requested')).toBe(false)
})

it('gives general emergency help to an unpaired WhatsApp sender without opening or disclosing a booking', async () => {
  const h = await service(undefined, { sandbox: false, testPhone: undefined, testStay: undefined }, undefined, false, {}, true)
  const report = h.incoming('es brennt in der wohnung')
  expect((await h.callback('inbound', report, 'wrong signature')).status).toBe(401)
  expect(h.sent).toHaveLength(0)
  expect((await h.callback('inbound', report)).status).toBe(200)
  const first = h.sent[0]?.text ?? '(no guest reply)'
  expect(first).toMatch(/\b112\b/)
  expect(first).toMatch(evacuation)
  expect(first).not.toMatch(/https?:|\/c\/|(?:rsv|unt|bld)-/i)
  const unit = h.http.directory.getUnit(h.stay.unitId)!
  const building = h.http.directory.getBuilding(unit.buildingId)!
  expect(first).not.toContain(building.address.street)
  expect(first).not.toContain(building.name)
  expect(h.engine.world().cases).toEqual({})
  expect(h.engine.world().tickets).toEqual({})
  expect(h.phone).not.toHaveBeenCalled()
})

it('prioritizes an acute threat over a guest request for a member of staff on WhatsApp', async () => {
  const h = await service(undefined, { testLanguage: 'de' }, undefined, false, {}, true)
  const report = 'Ein Mann bedroht mich mit einem Messer. Ich will mit einem Mitarbeiter sprechen.'
  expect((await h.callback('inbound', h.incoming(report))).status).toBe(200)
  const first = h.sent[0]?.text ?? '(no guest reply)'
  expect(first).toMatch(/\b110\b/)
  expect(first).toMatch(/polizei/i)
  expect(first).toMatch(/sicherheit|abstand|nicht.{0,40}(?:konfrontier|eingreifen)|distanz/i)
  expect(h.phone).not.toHaveBeenCalled()
})

it.each([
  { country: 'DE', number: '110', taken: false }, { country: 'AT', number: '133', taken: false },
  { country: 'DE', number: '112', taken: true },
])('uses the booked country for immediate guest guidance over the web in $country (staff-owned=$taken)', async ({ country, number, taken }) => {
  const h = await service(undefined, {}, undefined, false, {}, true)
  const directory = h.http.directory
  const stay = directory.listReservations().find(r => {
    const unit = directory.getUnit(r.unitId)
    return unit && r.status === 'in_house' && Date.parse(r.checkOut) > +h.clock.now() &&
      directory.getBuilding(unit.buildingId)?.address.country === country
  })
  if (!stay) throw new Error('Missing in-house synthetic reservation in ' + country)
  const token = h.http.tokens.issueGuestToken(stay.id).token
  const path = '/api/g/' + token + '/cases'
  const post = (url: string, text: string) => h.app.request(url, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(url === path ? { text, language: 'de' } : { text }) })
  let target = path
  if (taken) {
    const opened = await post(path, 'Das WLAN ist langsam.')
    const { caseId } = await opened.json() as { caseId: CaseId }
    await h.staff(caseId, 'Leuchtet der Router grün?')
    target = path + '/' + caseId + '/messages'
  }
  const report = taken ? 'es brennt in der wohnung' : 'Jemand bricht gerade in unsere Wohnung ein. Wir brauchen sofort die Polizei!'
  const response = await post(target, report)
  expect(response.status).toBe(200)
  const view = await response.json() as { messages: { from: string; text: string }[] }
  const position = view.messages.findLastIndex(turn => turn.from === 'guest' && turn.text === report)
  expect(position).toBeGreaterThanOrEqual(0)
  const first = view.messages.slice(position + 1).find(turn => turn.from !== 'guest')?.text ?? '(no guest reply)'
  expect(first).toMatch(new RegExp('\\b' + number + '\\b'))
  expect(first).toMatch(taken ? evacuation : /polizei/i)
  expect(first).toMatch(taken ? callForHelp : /sicherheit|abstand|nicht.{0,40}(?:konfrontier|eingreifen)|distanz/i)
  expect(h.phone).not.toHaveBeenCalled()
})

it.each([
  'Das Licht brennt in der Wohnung. Wo ist der Schalter?',
  'In der Küche brennt das Licht nicht.',
  'Do I need police registration for my stay?',
  'Es brennt nicht in der Wohnung. Nur die Lampe ist kaputt.',
  'Der Rauchmelder piept einmal alle paar Minuten, kein Rauch und kein Feuer.',
])('keeps non-emergency reports available for ordinary handling: %s', async (text) => {
  const h = await service(undefined, { testLanguage: 'de' }, undefined, false, {}, true)
  await h.callback('inbound', h.incoming(text))
  const active = Object.values(h.engine.world().cases).find(c => c.channel === 'whatsapp' && c.reservationId === h.stay.id)
  expect(active?.transcript.some(turn => turn.from === 'guest' && turn.text === text)).toBe(true)
  expect(h.engine.eventsOfCase(active!.id).some(e => e.payload.type === 'case.handed_over' && e.payload.reason === 'safety')).toBe(false)
  expect(h.sent.some(message => /\b112\b/.test(message.text) && evacuation.test(message.text))).toBe(false)
})

it('delivers a private native call when the desk prepares it after the signed WhatsApp request and requires a quoted note choice', async () => {
  type Controls = ReturnType<typeof createCasePhoneHandoff>['agentRooms']
  let rooms: Controls
  const h = await service(undefined, {}, undefined, false, {
    agentRooms: {
      offer: (...args) => rooms.offer(...args),
      invitation: (...args) => rooms.invitation(...args),
      consent: (...args) => rooms.consent(...args),
      waitForLink: (...args) => rooms.waitForLink(...args),
      isWaiting: (...args) => rooms.isWaiting(...args),
      deliverReady: (...args) => rooms.deliverReady(...args),
    },
  })
  const op = createCasePhoneHandoff({
    deps: h.http,
    directory: h.dir,
    agentCalling: true,
    resolveSender: (id) => h.channel.senderForCase(id),
  })
  rooms = op.agentRooms
  try {
    await h.callback('inbound', h.incoming('Meine Heizung ist ausgefallen.'))
    const id = Object.keys(h.engine.world().cases)[0] as CaseId
    const path = '/api/staff/cases/' + id + '/phone/agent'
    await h.callback('inbound', h.incoming('Ich möchte die KI anrufen'))
    expect(h.sent.at(-1)?.text).toMatch(/Anruflink|call link/)
    const url = 'https://call.whatsapp.com/voice/AbcdEfghIjklMnopQrstUv'
    const app = op.app
    expect(
      (await app.request(path, { method: 'POST', headers: h.headers, body: JSON.stringify({ link: url }) }))
        .status,
    ).toBe(200)
    await h.channel.flush()
    const offer = h.sent.find((m) => m.text.includes(url))
    expect(offer).toBeDefined()
    expect(h.sent.filter((m) => m.text.includes(url))).toHaveLength(1)
    const save = vi.spyOn(rooms, 'consent')
    await h.callback('inbound', h.incoming('Ja'))
    expect(save).not.toHaveBeenCalled()
    await h.callback('inbound', h.incoming('Ja', randomUUID(), { context: { message_uuid: offer!.id } }))
    expect(save).toHaveBeenCalledWith(id, handset, expect.any(String), true, expect.any(Number), expect.any(Number))
    await h.callback('inbound', h.incoming('Nein', randomUUID(), { context: { message_uuid: offer!.id } }))
    expect(save).toHaveBeenLastCalledWith(id, handset, expect.any(String), false, expect.any(Number), expect.any(Number))
    const repeat = h.incoming('Wie kann ich dich anrufen?')
    await h.callback('inbound', repeat)
    await h.callback('inbound', repeat)
    expect(h.sent.filter((m) => m.text.includes(url))).toHaveLength(2)
    const quotedRepeat=h.incoming('nochmal',randomUUID(),{context:{message_uuid:offer!.id}})
    await h.callback('inbound',quotedRepeat)
    await h.callback('inbound',quotedRepeat)
    expect(h.sent.filter(m=>m.text.includes(url))).toHaveLength(3)
    // A genuine guest-supplied private link can contain a run of digits.
    const video = 'https://call.whatsapp.com/video/A1234567BcDeFghIJKLmnOp'
    await h.callback('inbound', h.incoming('Ich möchte einen Videochat starten'))
    await h.callback('inbound', h.incoming(video))
    expect(h.sent.filter((m) => m.text.includes(video))).toHaveLength(0)
    expect(h.sent.at(-1)?.text).toContain('/live/?lang=de#invite=')
    await h.callback('inbound', h.incoming('Die Heizung bleibt kalt. Mein Link ist ' + video))
    expect(h.engine.eventsOfCase(id).some((e) => JSON.stringify(e.payload).includes('call.whatsapp.com'))).toBe(
      false,
    )
  } finally {
    await op.close()
  }
})

it.skipIf(spawnSync('ffmpeg', ['-version']).status !== 0)(
  'binds signed before/after photos, a quoted voice description and a progress video to the explicitly selected crew visit',
  async () => {
    const picture = (colour: string) =>
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=' + colour + ':s=96x64',
        '-frames:v',
        '1',
        '-threads',
        '1',
        '-f',
        'image2pipe',
        '-c:v',
        'png',
        'pipe:1',
      ])
    const files = new Map<string, { data: Uint8Array; mime: string }>()
    const attachment = (data: Uint8Array, mime: string, caption?: string) => {
      const url = 'https://api-eu.nexmo.com/v3/media/' + randomUUID()
      files.set(url, { data, mime })
      return { url, caption }
    }
    const request = vi.fn(async (url: Parameters<typeof fetch>[0]) => {
      const f = files.get(String(url))!
      return new Response(new Uint8Array(f.data), { headers: { 'content-type': f.mime } })
    })
    const h = await crewTransport({ crewMediaRequest: request })
    const photoAnalysis = vi.fn(async () => 'Display visible')
    const speech = vi.fn(async () => ({ text: 'Das Ventil ist gereinigt.' }))
    h.http.crewVisitAnalysis = {
      photo: photoAnalysis,
      speechToText: { transcribe: speech },
      video: async () => ({ status: 'observed', observations: [{ atSeconds: 0, label: 'Ventil sichtbar' }] }),
    }
    const sendMedia = (type: 'image' | 'audio' | 'video', media: ReturnType<typeof attachment>, quote?: string) =>
      h.crewIncoming('', randomUUID(), {
        message_type: type,
        [type]: media,
        ...(quote && { context: { message_uuid: quote } }),
      })
    const records = () =>
      h.engine
        .eventsOfCase(h.c.id)
        .flatMap(({ payload }) =>
          payload.type === 'contractor.message_received' && payload.visitEvidence ? [payload.visitEvidence] : [],
        )
    const latest = () => h.sent.filter((m) => m.phone === tradesPhone).at(-1)!
    const red = picture('red'),
      blue = picture('blue'),
      green = picture('green')
    await h.crewSend('ANNEHMEN')
    const before = sendMedia('image', attachment(red, 'image/png', 'Vorher: Ventil | Dichtung vor der Arbeit'))
    await h.callback('inbound', before)
    expect(request).not.toHaveBeenCalled()
    expect(records()).toHaveLength(0)
    await h.crewSend('AUFTRAG #' + crewTicketRef(h.id))
    const start = sendMedia('image', attachment(red, 'image/png', 'Vorher: Ventil | Dichtung vor der Arbeit'))
    expect((await h.callback('inbound', start, 'bad-secret')).status).toBe(401)
    expect(request).not.toHaveBeenCalled()
    await h.callback('inbound', start)
    const baseline = records()[0]!
    const beforeConfirmation = latest().id
    expect(baseline).toMatchObject({
      caseId: h.c.id,
      ticketId: h.id,
      contractorId: h.partner,
      phase: 'before',
      subject: 'Ventil',
      description: 'Dichtung vor der Arbeit',
    })
    await h.callback('inbound', start)
    expect(records()).toHaveLength(1)
    await h.callback('inbound', sendMedia('image', attachment(green, 'image/png', 'Vorher: Ventil')))
    const unmatched = sendMedia('image', attachment(blue, 'image/png', 'Nachher: Ventil'))
    const priorDownloads = request.mock.calls.length
    await h.callback('inbound', unmatched)
    expect(records()).toHaveLength(2)
    expect(request).toHaveBeenCalledTimes(priorDownloads)
    const after = sendMedia('image', attachment(blue, 'image/png', 'Nachher: Ventil | Sprachnotiz'), beforeConfirmation)
    await h.callback('inbound', after)
    const prompt = latest()
    expect(prompt.text).toContain('Bildbeschreibung')
    const voice = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=f=300:d=0.3',
      '-c:a',
      'libopus',
      '-f',
      'ogg',
      'pipe:1',
    ])
    // Replying to directions for a different photo must never reuse the earlier photo's voice prompt.
    await h.callback('inbound', sendMedia('image', attachment(green, 'image/png'), prompt.id))
    await h.callback('inbound', sendMedia('audio', attachment(voice, 'audio/ogg'), latest().id))
    expect(request).toHaveBeenCalledTimes(priorDownloads)
    expect(records()).toHaveLength(2)
    const narration = sendMedia('audio', attachment(voice, 'audio/ogg'), prompt.id)
    await h.callback('inbound', narration)
    await h.callback('inbound', narration)
    const end = records()[2]!
    expect(end).toMatchObject({
      caseId: h.c.id,
      ticketId: h.id,
      visitId: baseline.visitId,
      phase: 'after',
      subject: 'Ventil',
      beforeMediaId: baseline.mediaId,
      transcript: 'Das Ventil ist gereinigt.',
    })
    expect(end.sha256).not.toBe(baseline.sha256)
    expect((await h.http.media.getMeta(end.voiceMediaId!))?.caseId).toBe(h.c.id)
    expect(photoAnalysis).toHaveBeenCalled()
    expect(speech).toHaveBeenCalled()
    await h.callback(
      'inbound',
      sendMedia('video', attachment(repairProofFixture(), 'video/mp4', 'Verlauf: Ventil | Funktionsprobe')),
    )
    const movie = records()[3]!
    expect(movie).toMatchObject({ ticketId: h.id, visitId: baseline.visitId, kind: 'video', phase: 'progress' })
    const bytes = await h.http.media.read(movie.mediaId)
    expect(bytes?.length).toBeGreaterThan(0)
    const audioTrack = execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', 'pipe:0'],
      { input: Buffer.from(bytes!) },
    )
      .toString()
      .trim()
    expect(audioTrack).toBe('audio')
    expect(h.engine.world().tickets[h.id]?.status).toBe('accepted')
    expect(h.engine.world().tickets[h.id]?.reports).toHaveLength(0)

    // Four uploads spent four tokens. Other work for this member shares the two remaining slots.
    expect(crewAnalysisBudget(h.engine).take(baseline.contractorId,2).ok).toBe(true)
    await h.callback('inbound',sendMedia('image',attachment(blue,'image/png','Verlauf: Ventil')))
    expect(h.sent.at(-1)?.text).toMatch(/warte kurz/)
    expect(records()).toHaveLength(4)

    // A signed reply to an earlier visit cannot download its photo for a new appointment.
    h.clock.set(new Date(+h.clock.now() + 60_000))
    await h.engine.submit([
      {
        actor: { kind: 'system', component: 'fixture' },
        payload: {
          type: 'ticket.scheduled',
          ticketId: h.id,
          window: { from: isoTime(new Date(+h.clock.now() + 60_000)), to: isoTime(new Date(+h.clock.now() + 180_000)) },
          source: 'contractor',
        },
      },
    ])
    const reads = request.mock.calls.length
    await h.callback(
      'inbound',
      sendMedia('image', attachment(blue, 'image/png', 'Nachher: Ventil'), beforeConfirmation),
    )
    await h.callback('inbound', sendMedia('audio', attachment(voice, 'audio/ogg'), prompt.id))
    expect(request).toHaveBeenCalledTimes(reads)
    expect(records()).toHaveLength(4)
  },
  30_000,
)

it('discards a signed visit photo when its enrolled worker loses the job during download', async () => {
  let revoke: () => Promise<void>
  const request = vi.fn(async () => {
    await revoke()
    // A real 1×1 PNG. Only the transport reader may see it after access has changed.
    return new Response(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WT3HdkAAAAASUVORK5CYII=',
        'base64',
      ),
      { headers: { 'content-type': 'image/png' } },
    )
  })
  const h = await crewTransport({ crewMediaRequest: request })
  await h.crewSend('ANNEHMEN')
  await h.crewSend('AUFTRAG #' + crewTicketRef(h.id))
  const other = h.http.directory.listContractors({ buildingId: h.c.buildingId }).find((w) => w.id !== h.partner)!
  revoke = async () => {
    await h.engine.submit([
      {
        actor: { kind: 'system', component: 'fixture' },
        payload: {
          type: 'ticket.dispatched',
          ticketId: h.id,
          contractorId: other.id,
          channelMessageId: 'replacement-crew',
        },
      },
    ])
  }
  const photoAnalysis = vi.fn(async () => 'Should not be processed')
  h.http.crewVisitAnalysis = { photo: photoAnalysis }
  const media = h.crewIncoming('', randomUUID(), {
    message_type: 'image',
    image: {
      url: 'https://api-eu.nexmo.com/v3/media/' + randomUUID(),
      caption: 'Vorher: Ventil',
    },
  })
  await h.callback('inbound', media)
  await h.callback('inbound', media)
  expect(request).toHaveBeenCalledTimes(1)
  expect(photoAnalysis).not.toHaveBeenCalled()
  expect(h.engine.world().tickets[h.id]?.contractorId).toBe(other.id)
  expect(
    h.engine
      .eventsOfCase(h.c.id)
      .some((e) => e.payload.type === 'contractor.message_received' && e.payload.visitEvidence),
  ).toBe(false)
})

const coldApartment = 'in der wohnung ist es kalt die heizung funktioniert nicht'
const availableLive: LiveInspectionService = {
  create: vi.fn(async () => { throw new Error('Opening an invitation must not start Gemini') }),
  attach: () => false,
  end: async () => {},
}

it.each([false, true])('offers one immediate video call for the first heating report (native room ready: %s)', async nativeReady => {
  const link = 'https://call.whatsapp.com/video/TestOnlyHeatingabcdefgh'
  const h = await service(undefined, { testLanguage: 'de' }, undefined, false, {
    agentRooms: {
      offer: () => nativeReady ? 'fixture-room' : undefined,
      invitation: () => nativeReady ? 'WhatsApp-Videoanruf\n' + link : undefined,
      waitForLink: () => true,
      consent: () => false,
      deliverReady: () => {},
    },
  }, true, availableLive)
  const inbound = h.incoming(coldApartment)
  await h.callback('inbound', inbound)
  await h.callback('inbound', inbound)
  const replies = h.sent.map(row => row.text)
  expect(replies).toHaveLength(1)
  expect(replies[0]).toMatch(/Thermostat/)
  expect(replies[0]).toMatch(/Videochat im Browser/)
  expect(replies[0]?.match(/https:\/\/[^\s]+/g)).toHaveLength(1)
  expect(replies[0]).toContain('/live/?lang=de#invite=')
  expect(replies[0]).not.toContain('call.whatsapp.com')
  expect(availableLive.create).not.toHaveBeenCalled()
  const [cs] = Object.values(h.engine.world().cases)
  expect(cs?.liveSession?.status).not.toBe('started')
  expect(cs?.transcript.some(t => t.text === coldApartment)).toBe(true)
  await h.callback('inbound', h.incoming('Ich möchte lieber im Chat schreiben. Das Thermostat steht auf vier.'))
  expect(h.sent.filter(row => row.text.includes('https://'))).toHaveLength(1)
})

it('invites the guest to show a dirty spot in its room with one private camera link', async () => {
  const h = await service(undefined, { testLanguage: 'de' }, undefined, false, {}, true, availableLive)
  const turn = h.incoming('Im Bad ist die Dusche dreckig. Auf dem Boden klebt Schmutz.')
  await h.callback('inbound', turn)
  await h.callback('inbound', turn)
  const links = h.sent.filter(r => r.text.includes('#invite='))
  expect(links).toHaveLength(1)
  expect(links[0]?.text).toMatch(/Stelle.*im Chat ein Foto schicken.*Videochat im Browser.*KI-Assistent/s)
  expect(links[0]?.text.match(/https:\/\/[^\s]+/g)).toHaveLength(1)
  const [cs] = Object.values(h.engine.world().cases)
  expect(cs?.transcript.filter(t => t.relatesTo?.stepId === 'whatsapp_visual_inspection')).toHaveLength(1)
  expect(availableLive.create).not.toHaveBeenCalled()
})

it('keeps WhatsApp voice and video separate when the browser assistant and the supervised voice room are both enabled', async () => {
  const link = 'https://call.whatsapp.com/voice/OnlyForThisFixture'
  const offer = vi.fn(() => 'voice-room')
  const h = await service(undefined, { testLanguage: 'de' }, undefined, false, {
    browserAssistant: true,
    agentRooms: { offer, invitation: () => link, consent: () => false, waitForLink: () => false, deliverReady: () => {} },
  }, true, availableLive)
  await h.callback('inbound', h.incoming('Mein Schlüssel fehlt.'))
  const start = h.sent.length
  const request = h.incoming('Ich möchte die KI anrufen.')
  await h.callback('inbound', request)
  await h.callback('inbound', request)
  expect(offer).toHaveBeenCalledTimes(1)
  expect(offer).toHaveBeenCalledWith(expect.any(String), handset, 'voice', undefined)
  expect(h.sent.slice(start).map(row => row.text)).toEqual([link])

  const voiceMessage = h.sent.at(-1)!
  await h.callback('inbound', h.incoming('Ich möchte einen Videochat starten.', randomUUID(), { context: { message_uuid: voiceMessage.id } }))
  expect(h.sent.slice(start + 1)).toHaveLength(1)
  expect(h.sent.at(-1)?.text).toContain('/live/?lang=de#invite=')
  expect(offer).toHaveBeenCalledTimes(1)
})

it('offers the real browser call when the guest asks to speak to the AI', async () => {
  const h = await service(undefined, {testLanguage:'de'}, undefined, false, {browserAssistant:true}, true, availableLive)
  await h.callback('inbound',h.incoming('Ich möchte mit dem KI-Assistenten sprechen.'))
  expect(h.sent.filter(row => row.text.includes('/live/') && row.text.includes('#invite='))).toHaveLength(1)
})

it.each([
  'Die Heizung funktioniert nicht, aber bitte kein Video. Ich möchte nur schreiben.',
  'Die Heizung funktioniert nicht. Ich möchte die Kamera nicht einschalten.',
  "The heater is broken. I don't want a video call.",
  'The shower is dirty. I don’t want to use the camera.',
  'Die Heizung funktioniert wieder. Es ist nicht mehr kalt.',
  'Das Bad ist nicht dreckig, es ist alles sauber.',
])('respects a declined camera or a resolved complaint: %s', async text => {
  const h = await service(undefined, { testLanguage: 'de' }, undefined, false, {}, true, availableLive)
  await h.callback('inbound', h.incoming(text))
  expect(h.sent.filter(row => row.text.includes('#invite='))).toHaveLength(0)
})

it('keeps a camera refusal when a guest describes the fault again and honours a later explicit request', async () => {
  const h = await service(undefined, {testLanguage:'de'}, undefined, false, {}, true, availableLive)
  await h.callback('inbound',h.incoming('Die Heizung funktioniert nicht. Ich möchte die Kamera nicht einschalten.'))
  await h.callback('inbound',h.incoming('Es ist immer noch kalt, die Heizung funktioniert nicht.'))
  expect(h.sent.filter(m=>m.text.includes('#invite='))).toHaveLength(0)
  await h.callback('inbound',h.incoming('Bitte sende mir einen Kameralink.',randomUUID(),{context:{message_uuid:h.sent.at(-1)!.id}}))
  expect(h.sent.filter(m=>m.text.includes('#invite='))).toHaveLength(1)
})

it('migrates an undelivered native camera invitation to a direct camera reply and preserves voice notes', async () => {
  const input = {rooms: {
    offer: () => undefined,
    invitation: () => 'Privater Anruf\nhttps://call.whatsapp.com/video/OldCameraForUnitTesting',
    consent: vi.fn(() => false),
    waitForLink: () => false,
    deliverReady: () => {},
  }}
  const h = await service(undefined, {testLanguage:'de'}, undefined, false, {agentRooms: input.rooms})
  await h.callback('inbound', h.incoming('Ich habe eine Frage.'))
  const cs = Object.values(h.engine.world().cases)[0]!
  const db = new DatabaseSync(join(h.dir, 'whatsapp.sqlite'))
  try {
    db.prepare("INSERT INTO outbound (ref,phone,stay,body,caseId,askKey) VALUES(?,?,?,?,?,?)")
      .run(fingerprint('pending-native-camera'), handset, cs.reservationId, '', cs.id, 'agent-room/old-camera')
    await h.channel.flush()
    const camera = h.sent.at(-1)!
    expect(camera.text).toContain('/live/?lang=de#invite=')
    expect(camera.text).not.toContain('call.whatsapp.com')
    expect(db.prepare('SELECT askKey FROM outbound WHERE ref=?').get(camera.ref)?.askKey).toBe('live')
    await h.callback('inbound', h.incoming('Ja', randomUUID(), {context: {message_uuid: camera.id}}))
    expect(input.rooms.consent).not.toHaveBeenCalled()
  } finally { db.close() }
})

it('opens an explicitly separate WhatsApp issue once while the previous case stays with its operator', async () => {
  const h = await service(undefined, {testLanguage:'de'}, undefined, false, {}, true, availableLive)
  await h.callback('inbound', h.incoming('Der Schlüssel ist verloren.'))
  const linkedCases = () => Object.values(h.engine.world().cases).filter(cs => h.channel.senderForCase(cs.id) === handset)
  const prior = linkedCases()[0]!
  await h.staff(prior.id, 'Ich kümmere mich um deinen Schlüssel.')
  await h.channel.flush()
  const before = h.engine.eventsOfCase(prior.id).length
  const newReport = h.incoming('Neues Anliegen: ' + coldApartment)
  await Promise.all([h.callback('inbound', newReport), h.callback('inbound', newReport)])
  const cases = linkedCases()
  expect(cases).toHaveLength(2)
  const current = cases.find(cs => cs.id !== prior.id)!
  expect(current.transcript.some(m => m.from === 'guest' && m.text.includes(coldApartment))).toBe(true)
  expect(h.engine.world().cases[prior.id]?.owner.kind).toBe('staff')
  expect(h.engine.eventsOfCase(prior.id).slice(before).some(e => e.payload.type === 'guest.message_received')).toBe(false)
  const links = h.sent.filter(row => row.text.includes('#invite='))
  expect(links).toHaveLength(1)
  expect(links[0]?.text).toMatch(/Thermostat/)
})
