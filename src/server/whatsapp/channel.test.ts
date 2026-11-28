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
import { visibilityApi } from '@core/visibility'
import { decisionApi } from '@core/decision'
import { createEngine, createIdGenerator } from '../engine'
import { fakeCore, testDeps } from '../engine/test-support'
import { createHarness } from '../http/test-support'
import { createApp } from '../http/app'
import { createSqliteEventStore } from '../store'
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
  }
  const { deps, clock } = testDeps({ core, store })
  deps.ids = ids
  delete deps.sinks.tickets
  const engine = createEngine(deps)
  await engine.start()
  const stay = deps.directory
    .listReservations()
    .find((r) => r.status === 'in_house' && Date.parse(r.checkOut) > +deps.clock.now())!
  const harness = createHarness({ demo: false, env: { DATA_DIR: dir, PUBLIC_BASE_URL: 'https://arbio.test' } })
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
  return { dir, app, headers, channel, engine, stay, callback, incoming, sent, phone, staff, close, clock }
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
  await pair(second)
  expect(h.channel.senderForCase(id)).toBe(second)
  expect(h.sent.filter((s) => s.phone === second).map((s) => s.text)).not.toContain(
    'Only the original handset should see this historical note.',
  )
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
