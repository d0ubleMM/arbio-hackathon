import { signedWebhookFixture } from '@adapters/vonage/testing'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { asId, type ContractorId, type HttpDeps, type StaffId } from '@core/contracts'
import { createGeminiDecisionModel, createGeminiPerception } from '@adapters/gemini'
import { coreModules } from '../src/server/engine/core-modules'
import { createGuestVoiceRoutes } from '../src/server/voice'
import { createEngine, createIdGenerator } from '../src/server/engine'
import { testDeps } from '../src/server/engine/test-support'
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
const core = coreModules()
const useGemini = process.env.VISIT_DEMO_GEMINI === '1' && !!process.env.GEMINI_API_KEY?.trim()
const harness = createHarness({ demo: false, env: {
  DATA_DIR: dir, PUBLIC_BASE_URL: origin, FEATURE_VOICE_CALL: '1', FEATURE_LIVE_INSPECTION: '0',
  ...(useGemini ? { GEMINI_API_KEY: process.env.GEMINI_API_KEY } : {}),
} }).deps
const { deps, clock } = testDeps({ core, store })
deps.ids = ids
deps.config.publicBaseUrl = origin
delete deps.sinks.tickets
if (useGemini && harness.config.gemini) {
  const modelDeps = { clock, logger: deps.logger }
  deps.models.perception = createGeminiPerception(harness.config.gemini, modelDeps)
  deps.models.decision = createGeminiDecisionModel(harness.config.gemini, modelDeps)
}
const engine = createEngine(deps)
await engine.start()
const http: HttpDeps = {
  ...harness,
  engine,
  ids,
  clock,
  directory: deps.directory,
  tokens: deps.security.tokens,
  redactor: deps.security.redactor,
  core,
}
const stay = deps.directory
  .listReservations()
  .find((r) => r.status === 'in_house' && Date.parse(r.checkOut) > +clock.now())!
type Handset = 'guest' | 'crew'
type Message = { from: Handset | 'team'; text: string; at: string; id: string }
const chats: Record<Handset, Message[]> = { guest: [], crew: [] }
const crewPhones = new Map<string, ContractorId>()
const guestNumber = '447700900091',
  crewNumber = '447700900093',
  businessNumber = '447700900092',
  signatureSecret = randomUUID()
// The fixture has a provider-shaped media URL, but only this in-memory transport can read it.
const sampleUrl = 'https://api-eu.nexmo.com/v3/media/' + randomUUID()
let sample: Promise<Buffer> | undefined
function sampleVideo() {
  if (!sample)
    sample = promisify(execFile)(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=gray:s=192x128:d=1',
        '-f',
        'lavfi',
        '-i',
        'sine=f=350:d=1',
        '-vf',
        'drawbox=x=82:y=42:w=28:h=28:color=green:t=fill',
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
      ],
      { encoding: 'buffer', maxBuffer: 1024 * 1024, timeout: 10_000 },
    )
      .then((r) => r.stdout)
      .catch((error) => {
        sample = undefined
        throw error
      })
  return sample
}
const channel = openWhatsApp(
  http,
  store,
  {
    testPhone: guestNumber,
    crewPhones,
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
    crewInterpret: useGemini ? input=>deps.models.perception.interpretContractorMessage(input) : undefined,
    crewMediaRequest: async (input) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url !== sampleUrl) return new Response(null,{status:404})
      return new Response(new Uint8Array(await sampleVideo()),{headers:{'content-type':'video/mp4'}})
    },
    send: async (number, text) => {
      if (number !== guestNumber && number !== crewNumber) throw Error('Unknown training handset')
      const id = randomUUID()
      chats[number === guestNumber ? 'guest' : 'crew'].push({ from: 'team', text, at: clock.now().toISOString(), id })
      return id
    },
  },
)
const voice = createGuestVoiceRoutes(http, deps.security.redactor)
const native = createApp({ ...http, mount: [
  { path: '/api/staff/whatsapp', app: channel.app },
  { path: '/api/g/:token/cases/:caseId/call', app: voice },
  { path: '/api/staff/cases/:caseId/call', app: voice },
] })
const operator = asId<StaffId>('training-guest-service')
const staffCookie = () => 'arbio_staff=' + http.tokens.issueStaffSession(operator).sessionId
const since = Date.now(),
  start = +clock.now()
let fastForward = 0
const syncClock = () => clock.set(new Date(start + Date.now() - since + fastForward))
async function inbound(handset: Handset, text: string, quoted?: string, video=false) {
  syncClock()
  const id = randomUUID(),
    at = clock.now().toISOString()
  const r = await channel.app.request(
    '/webhooks/whatsapp/inbound',
    signedWebhookFixture({
      channel: 'whatsapp',
      from: handset === 'guest' ? guestNumber : crewNumber,
      to: businessNumber,
      message_uuid: id,
      timestamp: at,
      ...(video ? {message_type:'video',video:{url:sampleUrl,...(text ? {caption:text} : {})}} : {message_type:'text',text}),
      ...(quoted ? { context: { message_uuid: quoted } } : {}),
    }, { secret: signatureSecret }),
  )
  if (!r.ok) throw Error('Local handset rejected')
  chats[handset].push({ from: handset, text:video ? ['Reparaturvideo · 1 Sek.',text].filter(Boolean).join(' · ') : text, at, id })
  await channel.flush()
}
await inbound('guest', 'Hallo, die Heizung in meiner Ferienwohnung bleibt kalt. Wann kann jemand vorbeikommen?')
const cs = Object.values(engine.world().cases).find(c => c.channel === 'whatsapp' && c.reservationId === stay.id)!,
  ticketId = cs.ticketIds[0]!
const assigned = deps.directory.listContractors({ team: 'maintenance', buildingId: cs.buildingId })[0]!
crewPhones.set(crewNumber, assigned.id)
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
app.on('GET', ['/', '/handwerker'], (c) => c.html(page))
const chatPaths = ['/training/chat', '/training/crew-chat']
const role = (path: string): Handset => path === '/training/crew-chat' ? 'crew' : 'guest'
app.on('GET', chatPaths, async (c) => {
  syncClock()
  await channel.flush()
  return c.json({ messages: chats[role(c.req.path)], now: clock.now().toISOString() })
})
app.on('POST', chatPaths, async (c) => {
  const handset = role(c.req.path)
  const data = await c.req.json().catch(() => null)
  if (
    !data ||
    typeof data.text !== 'string' ||
    (!data.text.trim() && data.video!==true) ||
    (data.video!==undefined && (handset!=='crew' || data.video!==true)) ||
    data.text.length > 2000 ||
    (data.quote && !chats[handset].some((m) => m.from === 'team' && m.id === data.quote))
  )
    return c.body(null, 400)
  await inbound(handset, data.text.trim(), data.quote, data.video===true)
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
app.get('/gast', c => {
  const token = http.tokens.issueGuestToken(stay.id).token
  return c.redirect('/c/' + encodeURIComponent(token))
})
app.post('/training/guest', c => {
  const token = http.tokens.issueGuestToken(stay.id).token
  const guestCase = '/c/' + encodeURIComponent(token) + '/case/' + encodeURIComponent(cs.id)
  return c.redirect(guestCase + (c.req.query('call') === '1' ? '#team-call' : ''), 303)
})
app.post('/training/staff', (c) => {
  c.header('Set-Cookie', staffCookie() + '; Path=/; HttpOnly; SameSite=Strict')
  return c.redirect('/staff', 303)
})
app.get('/api/crew/repairs', async (c) => {
  // The exercise has a native crew job and an empty pilot list for the same signed-in member.
  const desk = await native.request('/api/crew/jobs', { headers: c.req.raw.headers })
  if (!desk.ok) return desk
  const { crewId } = await desk.json()
  return c.json({ crewId, available: true, jobs: [] })
})
// The exercise uses no external field-service, phone or provider proxy.
app.all('*', (c) =>
  /^(?:\/c\/|\/crew(?:\/|$)|\/staff(?:\/|$)|\/api\/(?:g|crew|staff)(?:\/|$)|\/assets\/|\/crew-sw\.js$|\/manifest|\/favicon)/.test(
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
