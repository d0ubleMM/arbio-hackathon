import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { asId, type GeminiConfig, type MediaAnalysis, type PerceptionModel, type StaffId } from '@core/contracts'
import { SAMPLE_JPEG } from '../../adapters/gemini/media-samples'
import { createPilotApp } from './app'
import type { CameraVisionFactory } from './assistant-camera'
import { openPilotStore } from './store'
import { callLifecycle } from '../voice-handover/coordinator'

const origin = 'http://127.0.0.1:8801'
const cleanup: (() => void)[] = []
afterEach(() => { while (cleanup.length) cleanup.pop()!(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
const result: MediaAnalysis = {
  verdict:'minor', sameRoom:null, suspectedManipulation:false, findings:[], openPoints:[],
  facts:[{key:'inspection.visible_observation',value:'internet_light_red',confidence:0.9}],
}
async function fixture(analyze?: PerceptionModel['analyzeMedia'], factory?: CameraVisionFactory, gemini?: GeminiConfig) {
  const dir = mkdtempSync(join(tmpdir(),'assistant-camera-test-'))
  const store = openPilotStore(':memory:')
  cleanup.push(() => { store.close(); rmSync(dir,{recursive:true,force:true}) })
  let mainOwns = false
  const {app, reference} = createPilotApp({origin,store,mediaDir:dir,passcode:'camera-test-passcode',
    gemini, cameraVision:factory ?? (analyze && (() => ({analyzeMedia:analyze}))), mainOwnsReservation:() => mainOwns ? asId('main-camera') : false})
  const stay = reference.reservations[0]!, unit = reference.units.find(u => u.id === stay.unitId)!
  const id = await store.openCase({reservationId:stay.id,unitId:unit.id,buildingId:unit.buildingId,language:'en'})
  const token = store.tokens.issueGuestToken(stay.id).token
  const path = '/api/pilot/g/' + token + '/cases/' + id + '/call'
  const post = (key = randomUUID(), body: Uint8Array = SAMPLE_JPEG, headers: Record<string,string> = {}, revision = 0) => app.request(origin + path + '/assistant/frame?phaseRevision=' + revision,{
    method:'POST',headers:{origin,'content-type':'image/jpeg','idempotency-key':key,...headers},body:Uint8Array.from(body),
  })
  const history = () => store.engine.eventsOfCase(id)
  const heating = () => store.engine.submit([{actor:{kind:'agent',component:'perception'},
    payload:{type:'case.classified',caseId:id,category:'heating',playbookId:null,confidence:1,model:{provider:'local',model:'fixture'}}}])
  return {app, store, id, dir, token, path, post, history, heating, transfer:() => { mainOwns = true }}
}

it.each([
  ['thermostat_frost_protection','frost-protection symbol'],
  ['thermostat_heating_off','heating is switched off'],
  ['thermostat_low_battery','low-battery warning'],
  ['unknown',null],
  ['internet_light_red',null],
] as const)('interprets %s on the production Gemini transport for a cold-room case', async (observation, expected) => {
  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init)
    expect(new URL(request.url).pathname).toMatch(/\/interactions$/)
    const body = await request.json() as { input: {type:string; data?:string}[]; store:boolean; model:string }
    expect(body).toMatchObject({store:false,model:'camera-test-strong'})
    expect(body.input.filter(part => part.type === 'image')).toHaveLength(1)
    expect(JSON.stringify(body)).toContain('thermostat_heating_off')
    expect(JSON.stringify(body)).not.toContain('internet_light_red')
    const reply = {verdict:observation === 'unknown' ? 'unclear' : 'minor', findings:[], open_points:[],
      facts:{f0:{v:observation,c:0.95}}, suspected_manipulation:false}
    return Response.json({id:'camera-test-response',status:'completed',steps:[{
      type:'model_output', content:[{type:'text',text:JSON.stringify(reply)}],
    }]})
  })
  vi.stubGlobal('fetch', transport)
  const f = await fixture(undefined,undefined,{apiKey:'offline-test-key',modelFast:'camera-test-fast',modelStrong:'camera-test-strong'})
  await f.heating()
  const response = await f.post()
  expect(response.status).toBe(200)
  const reply = await response.json()
  expect(reply).toMatchObject(expected ? {text:expect.stringContaining(expected),handoff:false} : {handoff:true})
  expect(callLifecycle(f.history()).phase).toBe(expected ? 'assistant' : 'waiting')
  expect(transport).toHaveBeenCalledTimes(1)
})

it('queues a staff handoff on a model deadline while the guest request remains active', async () => {
  const modelDeadline = new AbortController()
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal,'timeout').mockImplementation(ms => ms === 18_000 ? modelDeadline.signal : timeout(ms))
  const f = await fixture(async () => {
    modelDeadline.abort()
    return new Promise<MediaAnalysis>(() => {})
  })
  const reply = await f.post()
  expect(reply.status).toBe(200)
  expect(await reply.json()).toMatchObject({handoff:true})
  expect(callLifecycle(f.history()).phase).toBe('waiting')
})

it('sends only a cleaned transient still and returns one localized observation for repeated consent', async () => {
  let resume!: () => void, started!: () => void
  const pending = new Promise<void>(ok => {resume = ok})
  const entered = new Promise<void>(ok => {started = ok})
  const analyze = vi.fn<PerceptionModel['analyzeMedia']>(async input => {
    expect(input.submitted).toHaveLength(1)
    expect(input.submitted[0].mime).toBe('image/jpeg')
    expect(input.reference).toEqual([])
    expect(Buffer.from(input.submitted[0].bytes).includes('private camera tag')).toBe(false)
    started()
    await pending
    return {...result, openPoints:['arbitrary provider text']}
  })
  const f = await fixture(analyze)
  const key = randomUUID()
  const comment = Buffer.from('private camera tag')
  const frame = Buffer.concat([SAMPLE_JPEG.subarray(0,2), Uint8Array.of(255,254,0,comment.length+2), comment, SAMPLE_JPEG.subarray(2)])
  const first = f.post(key,frame)
  await entered
  const concurrent = f.post(key,frame)
  resume()
  const responses = await Promise.all([first, concurrent])
  for (const response of responses) {
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({text:expect.stringContaining('indicator appears red'),handoff:false})
  }
  expect((await f.post(key,frame)).status).toBe(200)
  expect((await f.post(key,SAMPLE_JPEG)).status).toBe(409)
  expect(analyze).toHaveBeenCalledTimes(1)
  expect(f.history().filter(e => e.payload.type === 'agent.message_sent')).toHaveLength(1)
  expect(f.history().some(e => e.payload.type === 'guest.media_received')).toBe(false)
  expect(JSON.stringify(f.history())).not.toContain('arbitrary provider text')
  expect(readdirSync(f.dir).filter(name => name.endsWith('.bin'))).toEqual([])
})

it.each(['unconfigured','unclear','unavailable'] as const)('opens one staff call when vision is %s', async mode => {
  const f = await fixture(mode === 'unconfigured' ? undefined : async () => {
    if (mode === 'unavailable') throw new Error('test provider unavailable')
    return {...result, facts:[{...result.facts[0],confidence:0.2}]}
  })
  const key = randomUUID()
  const first = await f.post(key)
  expect(first.status).toBe(200)
  const response = await first.json()
  expect(response).toMatchObject({handoff:true})
  expect(await (await f.post(key)).json()).toEqual(response)
  expect((await f.post(key,SAMPLE_JPEG,{},callLifecycle(f.history()).phaseRevision)).status).toBe(409)
  expect(callLifecycle(f.history()).phase).toBe('waiting')
  expect(f.history().filter(e => e.payload.type === 'case.handed_over')).toHaveLength(1)
  expect(await (await f.app.request(origin + f.path)).json()).toMatchObject({phase:'waiting'})
  expect((await f.post()).status).toBe(409)
})

it('binds the shot to its phase at capture across a staff takeover and return', async () => {
  const analyze = vi.fn<PerceptionModel['analyzeMedia']>(async () => result)
  const f = await fixture(analyze)
  const context = () => f.app.request(origin + f.path + '/assistant/frame/context')
  const before = await context()
  expect(before.headers.get('cache-control')).toContain('no-store')
  expect(await before.json()).toEqual({phaseRevision:0})
  const staffId = asId<StaffId>('technician')
  await f.store.engine.submit([{actor:{kind:'staff',staffId},payload:{type:'case.taken_over',caseId:f.id,staffId}}])
  expect((await context()).status).toBe(409)
  await f.store.engine.submit([{actor:{kind:'staff',staffId},payload:{type:'case.returned_to_agent',caseId:f.id,staffId}}])
  expect((await f.post()).status).toBe(409)
  expect(analyze).not.toHaveBeenCalled()
  const {phaseRevision} = await (await context()).json() as {phaseRevision:number}
  expect(phaseRevision).toBeGreaterThan(0)
  expect((await f.post(randomUUID(),SAMPLE_JPEG,{},phaseRevision)).status).toBe(200)
})

it.each(['revoked','staff','main'] as const)('discards an in-flight answer when ownership changes: %s', async mode => {
  let resume!: () => void, started!: () => void
  const paused = new Promise<void>(ok => {resume = ok}), entered = new Promise<void>(ok => {started = ok})
  const f = await fixture(async () => { started(); await paused; return result })
  const response = f.post()
  await entered
  if (mode === 'revoked') f.store.tokens.revokeGuestToken(f.token)
  if (mode === 'main') f.transfer()
  if (mode === 'staff') await f.store.engine.submit([{actor:{kind:'staff',staffId:asId('team')},payload:{
    type:'case.taken_over',caseId:f.id,staffId:asId('team')}}])
  resume()
  expect((await response).status).toBe(mode === 'revoked' ? 401 : 409)
  expect(f.history().some(e => e.payload.type === 'agent.message_sent' && e.payload.messageId.startsWith('camera-'))).toBe(false)
})

it('rechecks the owner at the outbound adapter checkpoint before any deferred provider attempt', async () => {
  let resume!: () => void, started!: () => void
  const paused = new Promise<void>(ok => {resume = ok}), entered = new Promise<void>(ok => {started = ok})
  const send = vi.fn(async () => result)
  const f = await fixture(undefined, checkAccess => ({ analyzeMedia:async () => {
    started()
    await paused
    await checkAccess()
    return send()
  }}))
  const response = f.post()
  await entered
  f.transfer()
  resume()
  expect((await response).status).toBe(409)
  expect(send).not.toHaveBeenCalled()
  expect(f.history().some(e => e.payload.type === 'case.handed_over')).toBe(false)
})

it('validates consent, reservation, body size and JPEG format before model access', async () => {
  const analyze = vi.fn<PerceptionModel['analyzeMedia']>(async () => result)
  const f = await fixture(analyze)
  expect((await f.post(randomUUID(), SAMPLE_JPEG, {origin:'https://elsewhere.example'})).status).toBe(403)
  expect((await f.post(randomUUID(), SAMPLE_JPEG, {'idempotency-key':''})).status).toBe(400)
  expect((await f.post(randomUUID(), new Uint8Array(1024*1024+1))).status).toBe(413)
  expect((await f.post(randomUUID(), SAMPLE_JPEG, {'content-type':'image/png'})).status).toBe(415)
  const other = f.store.tokens.issueGuestToken(asId('other-reservation')).token
  const denied = await f.app.request(origin+f.path.replace(f.token,other)+'/assistant/frame',{
    method:'POST',headers:{origin,'content-type':'image/jpeg','idempotency-key':randomUUID()},body:Uint8Array.from(SAMPLE_JPEG),
  })
  expect(denied.status).toBe(404)
  expect(analyze).not.toHaveBeenCalled()
})

it('reserves upload slots before reading a frame and releases them after the pending requests finish', async () => {
  const f = await fixture(async () => result)
  const key = randomUUID()
  const pending = Array.from({length:4}, () => {
    let entered!: () => void, release!: () => void
    const reading = new Promise<void>(ok => {entered = ok})
    const go = new Promise<void>(ok => {release = ok})
    const body = new ReadableStream<Uint8Array>({async pull(controller) {
      entered()
      await go
      controller.enqueue(SAMPLE_JPEG)
      controller.close()
    }},{highWaterMark:0})
    const init = {method:'POST',headers:{origin,'content-type':'image/jpeg','idempotency-key':key}, body, duplex:'half'} as const
    return {reading,release,done:f.app.request(origin+f.path+'/assistant/frame?phaseRevision=0',init)}
  })
  await Promise.all(pending.map(p => p.reading))
  try {
    const extra = await f.post()
    expect(extra.status).toBe(429)
    expect(extra.headers.get('retry-after')).toBe('2')
  } finally { pending.forEach(p => p.release()) }
  expect((await Promise.all(pending.map(p => p.done))).every(r => r.status === 200)).toBe(true)
  expect((await f.post()).status).toBe(200)
})

it('a guest closing the camera during evaluation withdraws the pending result and handoff', async () => {
  let entered!: () => void
  const reading = new Promise<void>(ok => {entered = ok})
  const f = await fixture(async () => { entered(); return new Promise<MediaAnalysis>(() => {}) })
  const controller = new AbortController()
  const response = f.app.request(origin+f.path+'/assistant/frame?phaseRevision=0',{method:'POST',signal:controller.signal,
    headers:{origin,'content-type':'image/jpeg','idempotency-key':randomUUID()},body:Uint8Array.from(SAMPLE_JPEG)})
  await reading
  controller.abort()
  expect((await response).status).toBe(408)
  expect(f.history().some(e => e.payload.type === 'agent.message_sent' || e.payload.type === 'case.handed_over')).toBe(false)
})
