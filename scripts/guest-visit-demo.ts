import { signedWebhookFixture } from '@adapters/vonage/testing'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { asId, type HttpDeps, type StaffId } from '@core/contracts'
import { decisionApi } from '@core/decision'
import { visibilityApi } from '@core/visibility'
import { createEngine, createIdGenerator } from '../src/server/engine'
import { fakeCore, testDeps } from '../src/server/engine/test-support'
import { createApp } from '../src/server/http/app'
import { createHarness } from '../src/server/http/test-support'
import { createSqliteEventStore } from '../src/server/store'
import { openWhatsApp } from '../src/server/whatsapp'
import { checkArrivalDeadlines } from '../src/server/crew/arrival'

// Isolate the training process from any pilot listener on this workstation.
process.env.PILOT_URL = 'http://127.0.0.1:1'
const port = Number(process.env.VISIT_DEMO_PORT || '18841')
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid VISIT_DEMO_PORT')
const origin = 'http://127.0.0.1:' + port
const dir = mkdtempSync(join(tmpdir(), 'arbio-visit-training-'))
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
const harness = createHarness({ demo: false, env: { DATA_DIR: dir, PUBLIC_BASE_URL: origin } }).deps
const http: HttpDeps = {
  ...harness,
  engine,
  ids,
  clock,
  directory: deps.directory,
  tokens: deps.security.tokens,
  redactor: deps.security.redactor,
  core: { knowledge: core.knowledge, visibility: visibilityApi },
}
const stay = deps.directory
  .listReservations()
  .find((r) => r.status === 'in_house' && Date.parse(r.checkOut) > +clock.now())!
const messages: { from: 'guest' | 'team'; text: string; at: string; id: string }[] = []
const guestNumber = '447700900091',
  businessNumber = '447700900092',
  signatureSecret = randomUUID()
const channel = openWhatsApp(
  http,
  store,
  {
    testPhone: guestNumber,
    testStay: stay.id,
    whatsappNumber: businessNumber,
    sandbox: true,
    apiKey: 'local',
    apiSecret: 'local',
    signatureSecret,
    applicationId: '',
    privateKeyPath: '',
  },
  {
    send: async (_number, text) => {
      const id = randomUUID()
      messages.push({ from: 'team', text, at: clock.now().toISOString(), id })
      return id
    },
  },
)
const native = createApp({ ...http, mount: [{ path: '/api/staff/whatsapp', app: channel.app }] })
const operator = asId<StaffId>('training-guest-service')
const staffCookie = () => 'arbio_staff=' + http.tokens.issueStaffSession(operator).sessionId
const since = Date.now(),
  start = +clock.now()
let fastForward = 0
const syncClock = () => clock.set(new Date(start + Date.now() - since + fastForward))
async function guest(text: string, quoted?: string) {
  syncClock()
  const id = randomUUID(),
    at = clock.now().toISOString()
  const r = await channel.app.request(
    '/webhooks/whatsapp/inbound',
    signedWebhookFixture({
      channel: 'whatsapp',
      from: guestNumber,
      to: businessNumber,
      message_uuid: id,
      message_type: 'text',
      timestamp: at,
      text,
      ...(quoted ? { context: { message_uuid: quoted } } : {}),
    }, { secret: signatureSecret }),
  )
  if (!r.ok) throw Error('Local handset rejected')
  messages.push({ from: 'guest', text, at, id })
  await channel.flush()
}
await guest('Hallo, die Heizung in meiner Ferienwohnung bleibt kalt. Wann kann jemand vorbeikommen?')
const cs = Object.values(engine.world().cases)[0]!,
  ticketId = cs.ticketIds[0]!
const assigned = deps.directory.listContractors({ team: 'maintenance', buildingId: cs.buildingId })[0]!
async function staffPost(path: string, body: unknown) {
  const r = await native.request(path, {
    method: 'POST',
    headers: { cookie: staffCookie(), 'x-requested-with': 'backoffice', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw Error('Training desk could not perform ' + path + ' (' + r.status + ')')
  return r
}
await staffPost('/api/staff/ticket-desk/' + ticketId + '/actions', {
  requestId: randomUUID(),
  revision: engine.world().cases[cs.id]!.lastSeq,
  note: 'Heizungsbesuch im Trainingsapartment.',
  action: { kind: 'transfer', team: 'maintenance' },
})
// The exercise starts at handover with an approved assignment. Credentials and outbound adapters are fictional.
await engine.submit([
  {
    actor: { kind: 'staff', staffId: operator },
    payload: { type: 'case.taken_over', caseId: cs.id, staffId: operator },
  },
  {
    actor: { kind: 'system', component: 'training-dispatch' },
    payload: {
      type: 'ticket.dispatched',
      ticketId,
      contractorId: assigned.id,
      channelMessageId: 'training-assignment',
    },
  },
])
const page = readFileSync(new URL('./guest-visit-demo.html', import.meta.url), 'utf8')
const app = new Hono()
app.use('*', async (c, next) => {
  if (
    c.req.header('host') !== '127.0.0.1:' + port ||
    (c.req.header('origin') && c.req.header('origin') !== origin) ||
    (c.req.method !== 'GET' && c.req.header('sec-fetch-site') === 'cross-site')
  )
    return c.body(null, 403)
  c.header('Cache-Control', 'no-store')
  return next()
})
app.get('/', (c) => c.html(page))
app.get('/training/chat', async (c) => {
  syncClock()
  await channel.flush()
  return c.json({ messages, now: clock.now().toISOString() })
})
app.post('/training/chat', async (c) => {
  const data = await c.req.json().catch(() => null)
  if (
    !data ||
    typeof data.text !== 'string' ||
    !data.text.trim() ||
    data.text.length > 2000 ||
    (data.quote && !messages.some((m) => m.from === 'team' && m.id === data.quote))
  )
    return c.body(null, 400)
  await guest(data.text.trim(), data.quote)
  return c.json({ ok: true })
})
app.post('/training/advance', async (c) => {
  fastForward += 15 * 60_000
  syncClock()
  await checkArrivalDeadlines(http)
  await channel.flush()
  return c.json({ ok: true })
})
app.post('/training/crew', async (c) => {
  const invite = await staffPost('/api/staff/crew/' + assigned.id + '/invite', {})
  const login = await native.request('/api/crew/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'crew' },
    body: await invite.text(),
  })
  if (!login.ok) return c.body(null, 503)
  c.header('Set-Cookie', login.headers.get('set-cookie')!)
  return c.redirect('/crew/maintenance', 303)
})
app.post('/training/staff', (c) => {
  c.header('Set-Cookie', staffCookie() + '; Path=/; HttpOnly; SameSite=Strict')
  return c.redirect('/staff', 303)
})
app.get('/api/crew/repairs', (c) => c.json({ available: false, jobs: [] }))
// The exercise uses no external field-service, phone or provider proxy.
app.all('*', (c) =>
  /^(?:\/crew(?:\/|$)|\/staff(?:\/|$)|\/api\/(?:crew|staff)(?:\/|$)|\/assets\/|\/crew-sw\.js$|\/manifest|\/favicon)/.test(
    c.req.path,
  )
    ? native.fetch(c.req.raw)
    : c.body(null, 404),
)
const timer = setInterval(() => {
  syncClock()
  void checkArrivalDeadlines(http)
    .then(() => channel.flush())
    .catch(() => console.error('Guest training update failed'))
}, 3000)
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, () =>
  console.log('Guest visit training ' + origin),
)
async function stop() {
  clearInterval(timer)
  server.close()
  await channel.stop()
  await engine.stop()
  rmSync(dir, { recursive: true, force: true })
  process.exit(0)
}
process.once('SIGTERM', () => void stop())
process.once('SIGINT', () => void stop())
