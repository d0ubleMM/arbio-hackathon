import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  asId,
  type CaseId,
  type HttpDeps,
  type MessageId,
  type StaffId,
  type TicketId,
  type ContractorId,
} from '@core/contracts'
import { compareTicketUrgency } from '../../core/ticket-urgency'
import { ticketRow } from '../../core/visibility/staff-rows'
import { viewDeps } from '../http/guards'
import { visibilityApi } from '@core/visibility'
import { reconcilerApi } from '@core/reconciler'
import { knowledgeApi } from '@core/knowledge'
import { selectAdapters } from '../http/wiring/adapters'
import { decisionApi } from '@core/decision'
import { createEngine, createIdGenerator } from '../engine'
import { fakeCore, testDeps } from '../engine/test-support'
import { createHarness } from '../http/test-support'
import { createApp } from '../http/app'
import { createSqliteEventStore } from '../store'
import { checkArrivalDeadlines } from '../crew/arrival'
import * as repairImport from '../pilot/repair-import'
import { openWhatsApp } from './index'
import { SendError, type WhatsAppConfig } from './provider'

const handset = '447700900091'
const sender = '447700900092'
const key = 'whatsapp-callback-local-test-key-12345678'
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

async function service(
  existing?: string,
  override?: Partial<WhatsAppConfig>,
  attempt?: (phone: string, body: string, ref: string) => Promise<string>,
  realDispatch=false,
) {
  const dir = existing ?? mkdtempSync(join(tmpdir(), 'arbio-whatsapp-'))
  if (!existing) cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const ids = createIdGenerator()
  const store = createSqliteEventStore({ path: join(dir, 'events.sqlite'), ids })
  const core = {
    ...fakeCore({
      decisionReact: (world, event, deps) =>
        event.payload.type === 'ticket.work_reported' ? decisionApi.react(world, event, deps) : [],
    }),
    visibility: visibilityApi,
    ...(realDispatch ? {reconciler:reconcilerApi,knowledge:knowledgeApi} : {}),
  }
  const { deps, clock } = testDeps({ core, store })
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
  const phone = vi.fn(async (_case: CaseId, _number: string) => 'AUDIO ROOM')
  const cfg: WhatsAppConfig = {
    sandbox: true,
    apiKey: 'fixture',
    apiSecret: 'fixture',
    applicationId: '',
    privateKeyPath: '',
    webhookKey: key,
    whatsappNumber: sender,
    testPhone: handset,
    testStay: stay.id,
    ...override,
  }
  const channel = openWhatsApp(http, store, cfg, { send, phone })
  const app = createApp({
    ...http,
    mount: [
      { path: '/webhooks/whatsapp', app: channel.app },
      { path: '/api/staff/whatsapp', app: channel.app },
    ],
  })
  const operator = asId<StaffId>('staff-test')
  const headers = {
    'content-type': 'application/json',
    cookie: 'arbio_staff=' + http.tokens.issueStaffSession(operator).sessionId,
    'x-requested-with': 'backoffice',
  }
  const callback = async (kind: string, value: unknown, k = key) => {
    const result = await app.request('/webhooks/whatsapp/' + kind + '/' + k, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    })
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
  return { dir, app, headers, channel, engine, http, stay, callback, incoming, sent, phone, staff, close, clock }
}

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
  expect(h.sent.filter((s) => s.text.includes('Anliegen'))).toHaveLength(1)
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
  const video = h.sent.find((s) => s.text.includes('?live=1'))!
  const url = new URL(video.text.slice(video.text.indexOf('https://')))
  expect(url.pathname.endsWith('/case/' + cs!.id)).toBe(true)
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
  expect(((await status.json()) as { deliveries: unknown[] }).deliveries).toContainEqual({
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
  const received = await h.app.request('/webhooks/whatsapp/inbound/' + key, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(msg),
  })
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

it('opens the first VIDEO request in the designated handset language and asks for camera access through the same case', async () => {
  const h = await service(undefined, { testLanguage: 'de' })
  await h.callback('inbound', h.incoming('VIDEO'))
  const [cs] = Object.values(h.engine.world().cases)
  expect(cs?.language).toBe('de')
  expect(Object.values(h.engine.world().tickets)[0]?.title).toBe('Live-Kamera angefragt')
  expect(
    h.sent.some((s) => s.text.startsWith('Live-Kamera öffnen: ') && s.text.endsWith('/case/' + cs?.id + '?live=1')),
  ).toBe(true)
})

async function openHeatingVisit(attempt?: Parameters<typeof service>[2]) {
  const h = await service(undefined, undefined, attempt)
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

it('routes a WhatsApp service request through the real dispatch policy and staff approvals into an authenticated crew inbox', async () => {
  const h = await service(undefined, undefined, undefined, true)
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
  expect(
    (
      await post(
        '/api/crew/jobs/' + id + '/arrival',
        { requestId: randomUUID(), previousRevision: null, plan: { kind: 'window', earliest: 10, latest: 25 } },
        crew,
      )
    ).status,
  ).toBe(200)
  await h.channel.flush()
  expect(h.sent.filter((s) => s.text.includes('rechnet mit der Ankunft'))).toHaveLength(1)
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
