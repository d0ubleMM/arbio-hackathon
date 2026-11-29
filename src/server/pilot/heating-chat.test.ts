import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { CaseId, MediaId, PlanId } from '../../core/contracts/ids'
import { createPilotApp } from './app'
import { legacyClarification, reportsHeatingFault } from './heating'
import { openPilotStore } from './store'

const original = 'in der wohnung ist es kalt die heizung funktioniert nicht'
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })
type View = {
  handledBy: string
  messages: { id: string; seq?: number; from: string; text: string; mediaRequest?: string }[]
  plan?: { id: PlanId; version: number }
  resumeHeatingVideo?: true
  tasks: unknown[]
}
async function fixture(language = 'de', country?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-heating-chat-'))
  const store = openPilotStore(join(dir, 'cases.sqlite'))
  cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const origin = 'http://127.0.0.1:8801', passcode = randomUUID()
  const { app, reference } = createPilotApp({store, origin, passcode, mediaDir: dir})
  const post = (path: string, data: unknown, headers: Record<string, string> = {}) => app.request(origin + path, {
    method: 'POST', headers: {origin, 'content-type': 'application/json', ...headers}, body: JSON.stringify(data),
  })
  const login = await post('/api/pilot/login', {passcode}, {'x-requested-with': 'backoffice'})
  const staff = {cookie: login.headers.get('set-cookie')!.split(';')[0], 'x-requested-with': 'backoffice'}
  const desk = await (await app.request(origin + '/api/pilot/desk', {headers: staff})).json() as {reservations: {id: string; buildingLabel: string}[]}
  const stay = country ? desk.reservations.find(r => reference.buildings.some(b => b.name === r.buildingLabel && b.address.country === country)) : desk.reservations[0]
  if (!stay) throw new Error('Missing pilot reservation for ' + country)
  const opened = await (await post('/api/pilot/cases', {reservationId: stay.id, language}, staff)).json() as {caseId: CaseId; guestUrl: string}
  const token = new URL(opened.guestUrl).pathname.split('/').at(-2)!
  const base = '/api/pilot/g/' + token + '/cases/' + opened.caseId
  const view = async () => await (await app.request(origin + base + '/pilot')).json() as View
  const say = async (text: string) => expect((await post(base + '/call/turn', {key: randomUUID(), text})).status).toBe(200)
  return { store, app, base, origin, post, token, view, say, staff, id: opened.caseId }
}

it.each([
  { report: 'es brennt in der wohnung', owned: false, action: /rauchfrei/i },
  { report: 'Im Flur riecht es nach Gas.', owned: true, action: /von draußen/i },
  { report: 'Das WLAN ist aus. Die Küche brennt. Ich möchte mit einem Menschen sprechen.', owned: false, action: /rauchfrei/i },
])('gives immediate safety guidance in the guest chat for "$report" (staff-owned=$owned)', async ({ report, owned, action }) => {
  const f = await fixture()
  let callId: string | undefined
  if (owned) {
    await f.say('Ich möchte mit einem Menschen sprechen.')
    callId = f.store.engine.eventsOfCase(f.id).findLast(e => e.payload.type === 'case.handed_over')?.id
    expect(callId).toBeDefined()
    expect((await f.post('/api/pilot/cases/' + f.id + '/call/join', { callId }, f.staff)).status).toBe(200)
  }
  const body = { key: randomUUID(), text: report, callId }
  for (let delivery = 0; delivery < 2; delivery++) expect((await f.post(f.base + '/call/turn', body)).status).toBe(200)
  const view = await f.view()
  const guest = view.messages.findIndex(m => m.text === report)
  expect(guest).toBeGreaterThanOrEqual(0)
  const first = view.messages[guest + 1]
  expect(first?.from).toBe('assistant')
  expect(first?.text).toMatch(/\b112\b/)
  expect(first?.text).toMatch(action)
  expect(view.handledBy).toBe('team')
  const events = f.store.engine.eventsOfCase(f.id)
  expect(events.filter(e => e.payload.type === 'agent.message_sent' && e.payload.kind === 'safety')).toHaveLength(1)
  expect(events.filter(e => e.payload.type === 'case.handed_over' && e.payload.reason === 'safety')).toHaveLength(1)
  expect(events.filter(e => e.payload.type === 'case.handed_over')).toHaveLength(owned ? 2 : 1)
  if (owned) expect(f.store.engine.world().cases[f.id].owner.kind).toBe('staff')
})

it('uses the Austrian booking for a police emergency reported in English', async () => {
  const f = await fixture('de', 'AT')
  await f.say('Someone is attacking me. I need the police.')
  const response = (await f.view()).messages.at(-1)?.text
  expect(response).toMatch(/call 133/i)
  expect(response).toMatch(/police/i)
})

it('recognizes cold rooms and inflected heating reports without confusing shower or water heater issues', () => {
  for (const report of [original, 'Die Heizungen werden nicht warm.', 'Heizkörper bleiben kalt.', 'Es ist eiskalt im Schlafzimmer.',
    'Our apartment is freezing.', "The radiators aren't working.", 'My heater isn’t working.', 'We have no heat.']) expect(reportsHeatingFault(report), report).toBe(true)
  for (const report of ['The shower is cold.', 'Der Wasserhahn tropft.', 'The water heater is broken.',
    'Die Heizung funktioniert, aber die Mikrowelle ist kaputt.', 'There is no problem with the heating. The window won’t shut.',
    'Die Heizung ist nicht kaputt.', 'The heater isn’t broken.']) expect(reportsHeatingFault(report), report).toBe(false)
})

const videoTools = ['ffmpeg', 'ffprobe'].every(bin => spawnSync(bin, ['-version'], {stdio: 'ignore'}).status === 0)
it.skipIf(!videoTools)('sends one contextual video request and immediately offers maintenance after a narrated clip arrives', async () => {
  const f = await fixture()
  await f.say(original)
  const before = await f.view()
  expect(before.messages.at(-1)).toMatchObject({from: 'assistant', mediaRequest: 'video'})
  expect(before.messages.at(-1)?.text).toMatch(/Thermostat.*erzähl/)
  expect(before.messages.at(-1)?.text).not.toContain(legacyClarification.de)
  const video = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=32x32:r=2',
    '-f', 'lavfi', '-i', 'sine=frequency=400:sample_rate=16000', '-t', '0.5', '-c:v', 'libvpx-vp9', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'])
  expect(video.status).toBe(0)
  const upload = () => f.app.request(f.origin + f.base + '/pilot/media', {method: 'POST',
    headers: {origin: f.origin, 'content-type': 'video/webm'}, body: Uint8Array.from(video.stdout)})
  const sent = await upload()
  expect(sent.status).toBe(201)
  const {mediaId} = await sent.json() as {mediaId: MediaId}
  expect((await upload()).status).toBe(201)
  const after = await f.view()
  expect(after.messages.filter(m => m.mediaRequest)).toEqual([])
  expect(after.messages.filter(m => m.text.includes('Video ist angekommen'))).toHaveLength(1)
  expect(after.plan).toBeDefined()
  expect(after.tasks).toHaveLength(0)
  const ledger = f.store.engine.eventsOfCase(f.id)
  const receipt = ledger.find(e => e.payload.type === 'guest.media_received')
  expect(receipt?.seq).toBeGreaterThan(before.messages.at(-1)!.seq!)
  expect(after.messages.at(-1)!.seq).toBeGreaterThan(receipt!.seq)
  expect(f.store.engine.world().cases[f.id].plan?.findingMediaIds).toContain(mediaId)
  expect((await f.post(f.base + '/plan-confirm', {id: after.plan!.id, version: after.plan!.version})).status).toBe(200)
  const job = Object.values(f.store.engine.world().tickets)[0]
  expect(job).toMatchObject({category:'heating', team:'maintenance', brief:{evidence:[{mediaId}]}})
})

it('continues in writing without insisting on a recording, and gives handover priority', async () => {
  const f = await fixture('en')
  await f.say("The radiators aren't working.")
  expect((await f.view()).messages.at(-1)?.mediaRequest).toBe('video')
  await f.say("I can't film. The display is blank.")
  expect((await f.view()).plan).toBeDefined()
  const other = await fixture()
  await other.say(original)
  await other.say('Ich möchte mit einem Menschen sprechen.')
  const handedOver = await other.view()
  expect(handedOver.handledBy).toBe('team')
  expect(handedOver.messages.some(m => m.mediaRequest)).toBe(false)
  expect(handedOver.plan).toBeUndefined()
})

it('resumes the exact legacy conversation once, even when two tabs reopen it; other cases stay untouched', async () => {
  const f = await fixture()
  expect((await f.view()).resumeHeatingVideo).toBeUndefined()
  expect((await f.post(f.base + '/pilot/resume', {})).status).toBe(200)
  const reservationId = f.store.engine.world().cases[f.id].reservationId
  await f.store.transact(() => [
    {actor:{kind:'guest', reservationId}, payload:{type:'guest.message_received',caseId:f.id, messageId:f.store.ids.next('message'),text:original,via:'chat',mediaIds:[]}},
    {actor:{kind:'agent',component:'decision'},payload:{type:'case.classified',caseId:f.id,playbookId:'unsupported',category:'unsupported',confidence:1,model:{provider:'local',model:'pilot-playbook'}}},
    {actor:{kind:'agent',component:'decision'},payload:{type:'agent.message_sent',caseId:f.id,messageId:f.store.ids.next('message'),kind:'question',text:legacyClarification.de}},
  ])
  const old = await f.view()
  expect(old.resumeHeatingVideo).toBe(true)
  const resume = () => f.post(f.base + '/pilot/resume', {})
  expect((await Promise.all([resume(), resume()])).map(r => r.status)).toEqual([200,200])
  const current = await f.view()
  expect(current.messages.slice(0, -1)).toEqual(old.messages)
  expect(current.resumeHeatingVideo).toBeUndefined()
  expect(current.messages.at(-1)?.mediaRequest).toBe('video')
  f.store.tokens.revokeGuestToken(f.token)
  expect((await resume()).status).toBe(401)
})
