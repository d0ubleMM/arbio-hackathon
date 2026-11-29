import { randomUUID } from 'node:crypto'
import { afterEach, expect, test, vi } from 'vitest'
import { asId, isoTime, type BuildingId, type ReservationId, type UnitId } from '../../core/contracts/ids'
import type { RedactedText, Redactor } from '../../core/contracts/security'
import { openPilotStore } from './store'
import { createRealtimeRoutes, type PilotRealtimeOptions } from './realtime-routes'
import type { RealtimeProviderEvent } from './realtime-provider'
import { createRealtimeTranscriber, RealtimeTranscriptionBusy } from './realtime-transcribe'
import { SAMPLE_JPEG } from '../../adapters/gemini/media-samples'
import { encodeWav } from '../../adapters/gradium/audio'
import { heldOutDfa, heldOutGerman, publicEvaluationAudio, publicGermanEvaluationAudio } from '../../adapters/voice-emotion/test-support'
import { seedPolicyRules, seedReference } from '@data/seed'

const origin='https://pilot.example'
const cleanup: Array<()=>Promise<void>>=[]
afterEach(async()=>{ while(cleanup.length) await cleanup.pop()!() })

async function fixture(over: Partial<PilotRealtimeOptions> = {}, refreshOwnership=async()=>{}, language = 'en') {
  let time=Date.now()
  const store=openPilotStore(':memory:',{clock:{now:()=>new Date(time)}})
  const stay={reservationId:asId<ReservationId>('r1'),unitId:asId<UnitId>('u1'),buildingId:asId<BuildingId>('b1'),language}
  const id=await store.openCase(stay), token=store.tokens.issueGuestToken(stay.reservationId).token
  const second=store.tokens.issueGuestToken(stay.reservationId).token
  const reservationRedact=vi.fn((text:string)=>text.replaceAll('SecretGuest','[GUEST_NAME]') as RedactedText)
  const redactor: Redactor = {forReservation:()=>reservationRedact,generic:reservationRedact}
  let emit!: (event:RealtimeProviderEvent)=>void
  const connection={close:vi.fn(),frame:vi.fn(),selectedFrame:vi.fn(),resumeAfterSilence:vi.fn(),text:vi.fn()}
  const open=vi.fn<PilotRealtimeOptions['open']>(async cfg=>{emit=cfg.onEvent;return connection})
  const screenFrame=vi.fn(async()=>true), options={open,screenFrame,...over}
  const app=createRealtimeRoutes({store,origin,redactor,realtime:options,allowCameraStart:()=>true,getUnit:()=>undefined,refreshOwnership})
  const post=(op:string,body:unknown,t=token,source=origin)=>app.request(origin+'/api/g/'+t+'/cases/'+id+'/pilot/realtime/'+op,
    {method:'POST',headers:{origin:source,'content-type':'application/json'},body:JSON.stringify(body)})
  const key=randomUUID()
  let sessionId:string
  const start=async()=>{const res=await post('start',{key,consent:true}); expect(res.status).toBe(200);const reply=await res.json() as {sessionId:string;target:string};sessionId=reply.sessionId;return reply}
  const send=(data:Record<string,unknown>)=>post('send',{sessionId,...data})
  const still = (key:string, bytes = Buffer.from(SAMPLE_JPEG), options: {token?:string; call?:string; signal?:AbortSignal} = {}) =>
    app.request(origin+'/api/g/'+(options.token ?? token)+'/cases/'+id+'/pilot/realtime/still', {
      method:'POST', headers:{origin,'content-type':'image/jpeg','x-call-id':options.call ?? sessionId,'idempotency-key':key},
      body:Uint8Array.from(bytes), signal:options.signal,
    })
  const poll=async(after=0)=>{const res=await post('poll',{sessionId,after});expect(res.status).toBe(200);return (await res.json() as {events:Array<{type:string; seq:number; text?:string}>}).events}
  cleanup.push(async()=>{if(sessionId) await post('end',{sessionId});store.close()})
  return {store,id,token,second,post,start,send,still,poll,options,open,connection,screenFrame,emit:(e:RealtimeProviderEvent)=>emit(e),now:(delta:number)=>{time+=delta}, key,get sessionId(){return sessionId}}
}

test('a consented guest opens one provider session, bound to the exact case grant and an approved diagnostic target',async()=>{
  const f=await fixture()
  expect((await f.post('start',{consent:false,key:f.key})).status).toBe(400)
  expect((await f.post('start',{consent:true,key:f.key},f.token,'https://other.example')).status).toBe(403)
  const [s1,s2]=await Promise.all([f.start(),f.start()])
  expect(s1).toEqual(s2)
  expect(f.open).toHaveBeenCalledTimes(1)
  expect(s1.target).toBeTruthy()
  expect((await f.post('send',{sessionId:s1.sessionId,kind:'text',text:'hi'},f.second)).status).toBe(410)
  expect((await f.post('start',{key:randomUUID(),consent:true})).status).toBe(409)
})

test('audio-only guests can talk, type and request a person, and their call cannot accept either kind of picture',async()=>{
  const f = await fixture({transcribe: async () => 'The heating is cold.'})
  const request = {consent:true,key:f.key,mode:'audio'}
  const opened = await f.post('start',request)
  const {sessionId} = await opened.json() as {sessionId:string}
  expect(opened.status).toBe(200)
  expect(typeof sessionId).toBe('string')
  try {
    expect(await (await f.post('start',request)).json()).toEqual({sessionId})
    expect((await f.post('start',{...request,mode:'camera'})).status).toBe(409)
    expect(f.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({context:expect.stringContaining('audio-only')}))
    expect((await f.post('send',{sessionId,kind:'frame',data:Buffer.from(SAMPLE_JPEG).toString('base64')})).status).toBe(403)
    expect((await f.still(randomUUID(),Buffer.from(SAMPLE_JPEG),{call:sessionId})).status).toBe(403)
    expect(f.screenFrame).not.toHaveBeenCalled()
    expect(f.connection.frame).not.toHaveBeenCalled()
    expect(f.connection.selectedFrame).not.toHaveBeenCalled()
    const wave = Buffer.from(encodeWav(new Uint8Array(4), 24_000))
    expect((await f.post('send',{sessionId,kind:'audio',data:wave.toString('base64')})).status).toBe(204)
    expect((await f.post('send',{sessionId,kind:'text',text:'The thermostat says 18.'})).status).toBe(204)
    expect(f.connection.text.mock.calls.flat()).toEqual(['The heating is cold.', 'The thermostat says 18.'])
    expect((await f.post('send',{sessionId,kind:'handoff'})).status).toBe(204)
    expect(f.store.engine.world().cases[f.id].status).toBe('handed_over')
  } finally { await f.post('end',{sessionId}) }
})

test('locally transcribes before sending redacted text, streams audio, saves whole redacted assistant sentences',async()=>{
  const transcribe=vi.fn(async()=> 'SecretGuest sees a small dot.')
  const f=await fixture({transcribe})
  await f.start()
  const wave = Buffer.from(encodeWav(new Uint8Array(4), 24_000))
  expect((await f.send({kind:'audio',data:wave.toString('base64')})).status).toBe(204)
  expect(transcribe).toHaveBeenCalledOnce()
  expect(f.connection.text).toHaveBeenCalledWith('[GUEST_NAME] sees a small dot.')
  f.emit({type:'audio',data:'AQACAA=='})
  f.emit({type:'caption',text:'Secret'})
  f.emit({type:'caption',text:'Guest, I see the control.'})
  f.emit({type:'turn_end'})
  const events=await f.poll()
  // The upstream voice would read the name unredacted, so only the redacted caption can leave.
  expect(events.map((x:{type:string})=>x.type)).toEqual(['text','turn_end'])
  expect(events[0].text).toBe('[GUEST_NAME], I see the control.')
  expect(f.store.engine.world().cases[f.id].transcript.map(x=>x.text)).toEqual(['[GUEST_NAME] sees a small dot.','[GUEST_NAME], I see the control.'])
  expect(f.store.engine.world().cases[f.id].media).toEqual([])
})

test('normalized consecutive video frames reach one connection without saving a recording; held frames request reframing',async()=>{
  let allow=false
  const f=await fixture({screenFrame:async()=>allow})
  await f.start()
  const frame={kind:'frame',data:Buffer.from(SAMPLE_JPEG).toString('base64')}
  expect((await f.send(frame)).status).toBe(204)
  expect(f.connection.frame).not.toHaveBeenCalled()
  const [hold]=await f.poll();expect(hold.type).toBe('reframe')
  allow=true;f.now(1_000)
  expect((await f.send(frame)).status).toBe(204)
  expect((await f.poll(hold.seq))[0].type).toBe('frame_clear')
  f.now(1_000)
  expect((await f.send(frame)).status).toBe(204)
  expect(f.connection.frame).toHaveBeenCalledTimes(2)
  expect(f.open).toHaveBeenCalledTimes(1)
  expect(f.store.engine.world().cases[f.id].media).toHaveLength(0)
})

test.each(['direct','spoken','provider'])('%s escalation rings staff in the same case and stops further audio capture',async branch=>{
  const f=await fixture();await f.start()
  if (branch==='direct') expect((await f.send({kind:'handoff'})).status).toBe(204)
  else if (branch==='spoken') expect((await f.send({kind:'text',text:'I want to speak to a human.'})).status).toBe(204)
  else f.emit({type:'handoff'})
  await vi.waitFor(()=>expect(f.connection.close).toHaveBeenCalledTimes(1))
  expect((await f.poll()).at(-1)?.type).toBe('handoff')
  expect((await f.send({kind:'text',text:'More'})).status).toBe(410)
  const cs=f.store.engine.world().cases[f.id]
  expect(cs.status).toBe('handed_over')
  expect(cs.transcript.at(-1)?.text).toContain('join this call')
  expect(f.store.engine.eventsOfCase(f.id).filter(e=>e.payload.type==='case.handed_over')).toHaveLength(1)
})

test('an ordinary realtime request cannot consume a separately offered service callback', async () => {
  const f = await fixture()
  await f.start()
  await f.store.engine.submit([{
    actor: { kind: 'agent', component: 'decision' },
    payload: {
      type: 'agent.message_sent', caseId: f.id, messageId: f.store.ids.next('message'), kind: 'info',
      text: 'Would you like a callback?' as RedactedText, serviceFollowUp: { phase: 'callback_offered' },
    },
  }])
  expect((await f.send({ kind: 'text', text: 'Please call me back.' })).status).toBe(204)
  const events = f.store.engine.eventsOfCase(f.id)
  expect(events.filter(e => e.payload.type === 'guest.message_received')).toMatchObject([{ payload: { serviceReply: false } }])
  expect(events.filter(e => e.payload.type === 'case.handed_over')).toHaveLength(1)
  expect(f.store.engine.world().cases[f.id].serviceFollowUp).toMatchObject({ phase: 'callback_offered' })
  expect(f.store.engine.world().cases[f.id].serviceFollowUp?.reply).toBeUndefined()
})

test('stopping during local transcription discards late results and frees the provider',async()=>{
  let finish!: (value:string)=>void
  let signal: AbortSignal | undefined
  const transcribe=vi.fn<NonNullable<PilotRealtimeOptions['transcribe']>>((_wave,_language,_detect,active) => {
    signal = active
    return new Promise<string>(resolve=>{finish=resolve})
  })
  const f=await fixture({transcribe});await f.start()
  const wave = Buffer.from(encodeWav(new Uint8Array(4), 24_000))
  const work=f.send({kind:'audio',data:wave.toString('base64')})
  await vi.waitFor(()=>expect(transcribe).toHaveBeenCalled())
  expect((await f.post('end',{sessionId:f.sessionId})).status).toBe(204)
  expect(signal?.aborted).toBe(true)
  finish('Late remark')
  expect((await work).status).toBe(410)
  expect(f.connection.text).not.toHaveBeenCalled()
  expect(f.connection.close).toHaveBeenCalledOnce()
})

test('a busy transcription worker is retryable and does not become an acoustic handover', async () => {
  const recognize = vi.fn(() => ({ label: 'stressed', confidence: 0.95, model: 'fixture' } as const))
  const f = await fixture({ transcribe: async () => { throw new RealtimeTranscriptionBusy() }, voiceEmotion: { recognize } })
  await f.start()
  const data = Buffer.from(encodeWav(new Uint8Array(48_000), 24_000)).toString('base64')
  expect((await f.send({ kind: 'audio', data })).status).toBe(429)
  expect(recognize).not.toHaveBeenCalled()
  expect(f.store.engine.eventsOfCase(f.id).some(e => e.payload.type === 'guest.message_received' || e.payload.type === 'case.handed_over')).toBe(false)
})

test('a German refusal is preserved even with a high-confidence acoustic indication', async () => {
  const f = await fixture({ transcribe: async () => 'Bitte rufen Sie mich nicht an.',
    voiceEmotion: { recognize: () => ({ label: 'upset', confidence: 0.95, model: 'fixture' }) } }, undefined, 'de')
  await f.start()
  const data = Buffer.from(encodeWav(new Uint8Array(48_000), 24_000)).toString('base64')
  expect((await f.send({ kind: 'audio', data })).status).toBe(204)
  expect(f.connection.close).not.toHaveBeenCalled()
  expect(f.store.engine.eventsOfCase(f.id).some(e => e.payload.type === 'case.handed_over')).toBe(false)
})

test.each(['text', 'still'] as const)('new %s cancels a checked assistant reply before release', async operation => {
  let release!: (speech: string) => void
  let signal: AbortSignal | undefined
  const f = await fixture({ transcribe: async (_wave, _language, _detectLanguage, active) => {
    signal = active
    return new Promise<string>(resolve => { release = resolve })
  } })
  await f.start()
  f.emit({ type: 'audio', data: 'AQACAA==' })
  f.emit({ type: 'caption', text: 'The old display was dim.' })
  f.emit({ type: 'turn_end' })
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  if (operation === 'text') expect((await f.send({ kind: 'text', text: 'The new display is bright.' })).status).toBe(204)
  else expect(await (await f.still(randomUUID())).json()).toEqual({ shared: true })
  expect(signal?.aborted).toBe(true)
  release('The old display was dim.')
  f.emit({ type: 'caption', text: 'The new display is readable.' })
  f.emit({ type: 'turn_end' })
  const packets = await f.poll()
  expect(packets.map(p => p.type)).toEqual(['text', 'turn_end'])
  expect(packets[0].text).toBe('The new display is readable.')
  expect(f.store.engine.world().cases[f.id].transcript.some(t => t.text.includes('old display'))).toBe(false)
})

test('local acoustics can transfer a guest when local transcription is unavailable', async () => {
  const recognize = vi.fn(() => ({ label: 'stressed', confidence: 0.90, model: 'fixture' } as const))
  const f = await fixture({ voiceEmotion: { recognize } })
  await f.start()
  const data = Buffer.from(encodeWav(new Uint8Array(48_000), 24_000)).toString('base64')
  expect((await f.send({ kind: 'audio', data })).status).toBe(204)
  expect(recognize).toHaveBeenCalledOnce()
  expect(f.connection.text).not.toHaveBeenCalled()
  const ledger = f.store.engine.eventsOfCase(f.id)
  expect(ledger.filter(e => e.payload.type === 'guest.message_received')).toMatchObject([{
    actor: { kind: 'guest' }, payload: { text: '', voiceSource: 'call', voiceEmotion: { label: 'stressed' } },
  }])
  expect(ledger.filter(e => e.payload.type === 'case.handed_over')).toMatchObject([{ payload: { reason: 'guest_distress' } }])
  expect(ledger.filter(e => e.payload.type === 'signal.raised')).toMatchObject([{ payload: { signal: 'negative_tone' } }])
  expect(f.store.engine.world().cases[f.id].tone).toBe('distressed')
})

test('preserves the retryable error if local transcription and actionable acoustics are unavailable', async () => {
  const f = await fixture({ voiceEmotion: { recognize: () => ({ label: 'upset', confidence: 0.7, model: 'fixture' }) } })
  await f.start()
  const data = Buffer.from(encodeWav(new Uint8Array(48_000), 24_000)).toString('base64')
  expect((await f.send({ kind: 'audio', data })).status).toBe(503)
  expect(f.connection.text).not.toHaveBeenCalled()
  expect(f.store.engine.eventsOfCase(f.id).filter(e => e.payload.type === 'guest.message_received')).toEqual([])
})

test.each([
  { booking: 'fr', spoken: undefined },
  { booking: 'en', spoken: { language: 'fr', confidence: 0.98 } },
])('pilot SER abstains on unsupported spoken or booking language $booking', async ({ booking, spoken }) => {
  const f = await fixture({ transcribe: async () => ({ text: 'Je vois le voyant.', detectedLanguage: spoken }) }, undefined, booking)
  await f.start()
  const data = Buffer.from(encodeWav(new Uint8Array(48_000), 24_000)).toString('base64')
  expect((await f.send({ kind: 'audio', data })).status).toBe(204)
  expect(f.store.engine.eventsOfCase(f.id).find(e => e.payload.type === 'guest.message_received')).toMatchObject({
    payload: { text: 'Je vois le voyant.', voiceEmotion: { label: 'unknown', model: 'unsupported-language' } },
  })
  expect(f.connection.text).toHaveBeenCalledWith('Je vois le voyant.')
})

test('pilot drops an acoustically negative clip if successful transcription found no spoken words', async () => {
  const recognize = vi.fn(() => ({ label: 'upset', confidence: 0.99, model: 'fixture' } as const))
  const f = await fixture({ voiceEmotion: { recognize }, transcribe: async () => '[BLANK_AUDIO]' })
  await f.start()
  const data = Buffer.from(encodeWav(new Uint8Array(48_000), 24_000)).toString('base64')
  expect((await f.send({ kind: 'audio', data })).status).toBe(204)
  expect(recognize).not.toHaveBeenCalled()
  expect(f.store.engine.eventsOfCase(f.id).filter(e => e.payload.type === 'guest.message_received')).toEqual([])
})

test('an authenticated realtime distress turn schedules staff make-right and the configured goodwill voucher', async () => {
  const f = await fixture({
    transcribe: async () => 'The light is on.',
    voiceEmotion: { recognize: () => ({ label: 'upset', confidence: 0.93, model: 'fixture' }) },
  })
  const c = f.store.engine.world().cases[f.id]
  const booking = { ...seedReference.reservations.find(r => r.status === 'in_house')!,
    id: c.reservationId, unitId: c.unitId,
    checkOut: isoTime(new Date(+f.store.clock.now() + 12 * 3_600_000)),
  }
  f.store.configureServiceRecovery({
    directory: { getReservation: id => id === booking.id ? booking : undefined },
    policyRules: { ...seedPolicyRules, money: { ...seedPolicyRules.money, fixFirst: false } },
  })
  await f.store.engine.submit([{ actor: { kind: 'agent', component: 'perception' }, payload: {
    type: 'case.classified', caseId: f.id, category: 'wifi', playbookId: 'wifi', confidence: 1,
    model: { provider: 'test', model: 'fixture' },
  } }])
  await f.start()
  const data = Buffer.from(encodeWav(new Uint8Array(48_000), 24_000)).toString('base64')
  expect((await f.send({ kind: 'audio', data })).status).toBe(204)
  const cases = f.store.engine.world()
  expect(cases.cases[f.id]).toMatchObject({ status: 'handed_over', tone: 'distressed' })
  expect(Object.values(cases.questions).map(q => q.bundleKey)).toEqual(expect.arrayContaining([
    'service/make-right/' + f.id, 'service/deliver-voucher/' + f.id,
  ]))
  expect(cases.cases[f.id].compensation).toContainEqual(expect.objectContaining({
    ruleId: 'service_recovery_voucher', status: 'approved', amount: { currency: 'EUR', amountMinor: 500 },
  }))
})

test.skipIf(!publicEvaluationAudio)('the realtime route uses the trained model and never sends upset guest audio or transcript to the provider', async () => {
  const f = await fixture({ transcribe: async () => 'I see the display.' })
  await f.start()
  const data = Buffer.from(heldOutDfa('ANG', 24_000)).toString('base64')
  expect((await f.send({ kind: 'audio', data })).status).toBe(204)
  expect(f.connection.text).not.toHaveBeenCalled()
  expect(f.connection.close).toHaveBeenCalledOnce()
  const ledger = f.store.engine.eventsOfCase(f.id)
  expect(ledger.filter(e => e.payload.type === 'guest.message_received')).toMatchObject([{
    actor: { kind: 'guest' }, payload: { text: 'I see the display.', voiceSource: 'call', voiceEmotion: { label: 'upset' } },
  }])
  expect(ledger.filter(e => e.payload.type === 'case.handed_over')).toMatchObject([{ payload: { reason: 'guest_distress' } }])
})

test.skipIf(!publicGermanEvaluationAudio)('the realtime guest route uses its active German model before forwarding text', async () => {
  const f = await fixture({ transcribe: async () => 'Ich sehe die Anzeige.' }, undefined, 'de')
  await f.start()
  const data = Buffer.from(heldOutGerman('anger', 24_000)).toString('base64')
  expect((await f.send({ kind: 'audio', data })).status).toBe(204)
  expect(f.connection.text).not.toHaveBeenCalled()
  expect(f.store.engine.eventsOfCase(f.id).find(e => e.payload.type === 'guest.message_received')).toMatchObject({
    payload: { voiceEmotion: { label: 'upset', model: 'emodb-acoustic-v1' } },
  })
  expect(f.store.engine.world().cases[f.id].tone).toBe('distressed')
})

const whisperModel = process.env.LOCAL_WHISPER_MODEL?.trim()
test.skipIf(!publicEvaluationAudio || !whisperModel)(
  'keeps a real English guest turn local while handing off with its acoustic evidence',
  async () => {
    const f = await fixture({ transcribe: createRealtimeTranscriber(whisperModel!, process.env.LOCAL_WHISPER_BIN?.trim()) })
    await f.start()
    const data = Buffer.from(heldOutDfa('ANG', 24_000)).toString('base64')
    expect((await f.send({ kind: 'audio', data })).status).toBe(204)
    expect(f.connection.text).not.toHaveBeenCalled()
    expect(f.connection.close).toHaveBeenCalledOnce()
    const events = f.store.engine.eventsOfCase(f.id)
    expect(events.filter(e => e.payload.type === 'guest.message_received')).toMatchObject([{
      actor: { kind: 'guest' }, payload: {
        text: expect.stringMatching(/forget|jacket/i), voiceEmotion: { model: 'crema-d-acoustic-v1', label: 'upset' },
      },
    }])
    expect(events.filter(e => e.payload.type === 'case.handed_over')).toHaveLength(1)
  },
  90_000,
)

test('expired calls return to idle even when the browser never posts end',async()=>{
  const f=await fixture();await f.start(); f.now(9*60_000)
  expect((await f.send({kind:'text',text:'late'})).status).toBe(410)
  expect(f.connection.close).toHaveBeenCalledOnce()
})


test('hanging up during an accepted handoff stops local media without cancelling the request for staff',async()=>{
  let release!:()=>void
  const refresh=vi.fn(()=>new Promise<void>(r=>{release=r}))
  const f=await fixture({},refresh)
  await f.start()
  f.emit({type:'audio',data:'AQACAA=='})
  const transferring=f.send({kind:'handoff'})
  await vi.waitFor(()=>expect(refresh).toHaveBeenCalled())
  expect((await f.send({kind:'text',text:'late turn'})).status).toBe(429)
  expect((await f.post('end',{sessionId:f.sessionId})).status).toBe(204)
  expect((await f.poll()).map(x=>x.type)).toEqual(['interrupted'])
  release()
  expect((await transferring).status).toBe(204)
  expect(f.store.engine.world().cases[f.id].status).toBe('handed_over')
})

test('a selected frame is locally screened and shared once in the exact call; repeats return the original decision',async()=>{
  let allowed = false
  const screenFrame = vi.fn<NonNullable<PilotRealtimeOptions['screenFrame']>>(async () => allowed)
  const f = await fixture({screenFrame}), key=randomUUID()
  await f.start()
  expect((await f.still(key, undefined, {token:f.second})).status).toBe(410)
  expect((await f.still('invalid')).status).toBe(400)
  expect((await f.still(key, Buffer.alloc(1024 * 1024 + 1))).status).toBe(413)
  expect((await f.still(key, Buffer.from('unreadable'))).status).toBe(415)
  expect(await (await f.still(key)).json()).toEqual({shared:false})
  allowed = true
  expect(await (await f.still(key)).json()).toEqual({shared:false})
  const selected = randomUUID()
  expect(await (await f.still(selected)).json()).toEqual({shared:true})
  expect(await (await f.still(selected)).json()).toEqual({shared:true})
  expect((await f.still(selected, Buffer.concat([Buffer.from(SAMPLE_JPEG), Buffer.from([0])]))).status).toBe(409)
  expect(screenFrame).toHaveBeenCalledTimes(2)
  expect(f.connection.selectedFrame).toHaveBeenCalledTimes(1)
  expect(f.connection.selectedFrame).toHaveBeenCalledWith(screenFrame.mock.calls[1]?.[0])
  expect(f.connection.frame).not.toHaveBeenCalled()
  expect(f.store.engine.world().cases[f.id].media).toEqual([])
  expect(f.store.engine.eventsOfCase(f.id).some(({payload})=>payload.type==='guest.media_received')).toBe(false)
})

test.each(['end','withdraw','takeover','speech'] as const)('a delayed still cannot reach the model after %s', async reason=>{
  let release!: (allowed:boolean)=>void
  const screenFrame = vi.fn(()=>new Promise<boolean>(resolve=>{release=resolve}))
  const f = await fixture({screenFrame})
  await f.start()
  const controller = new AbortController(), key = randomUUID()
  const pending = f.still(key, undefined, {signal:controller.signal})
  await vi.waitFor(()=>expect(screenFrame).toHaveBeenCalledOnce())
  expect((await f.still(key)).status).toBe(429)
  if (reason==='end') await f.post('end',{sessionId:f.sessionId})
  if (reason==='withdraw') controller.abort()
  if (reason==='speech') await f.send({kind:'interrupt'})
  if (reason==='takeover') {
    const staffId=asId<import('../../core/contracts/ids').StaffId>('agent')
    await f.store.engine.submit([{actor:{kind:'staff',staffId},payload:{type:'case.taken_over',caseId:f.id,staffId}}])
  }
  release(true)
  const response = await pending
  expect(response.status).toBe(reason==='end' ? 410 : reason==='withdraw' ? 408 : 409)
  expect(f.connection.selectedFrame).not.toHaveBeenCalled()
  if (reason==='speech') {
    expect(await response.json()).toEqual({error:'speech_changed'})
    screenFrame.mockResolvedValueOnce(true)
    expect(await (await f.still(key)).json()).toEqual({shared:true})
    expect(f.connection.selectedFrame).toHaveBeenCalledOnce()
  }
})

test('a screener outage lets the guest retry the same picture without another capture',async()=>{
  const screenFrame=vi.fn<NonNullable<PilotRealtimeOptions['screenFrame']>>()
    .mockRejectedValueOnce(new Error('helper busy')).mockResolvedValueOnce(true)
  const f=await fixture({screenFrame}), key=randomUUID()
  await f.start()
  expect((await f.still(key)).status).toBe(503)
  expect(f.connection.selectedFrame).not.toHaveBeenCalled()
  expect(await (await f.still(key)).json()).toEqual({shared:true})
  expect(f.connection.selectedFrame).toHaveBeenCalledOnce()
})

test('an interruption that transcribes as silence returns control to the selected visual turn',async()=>{
  const f=await fixture({transcribe:async()=>''})
  await f.start()
  await f.send({kind:'interrupt'})
  const wave = Buffer.from(encodeWav(new Uint8Array(4), 24_000))
  expect((await f.send({kind:'audio',data:wave.toString('base64')})).status).toBe(204)
  expect(f.connection.resumeAfterSilence).toHaveBeenCalledOnce()
})

test.each([
  ['The display reads 20 degrees.', 'The display reads 20 degrees.', true],
  ['The display reads twenty degrees.', 'The display reads 20 degrees.', true],
  ['The display reads 20 degrees.', 'Would you like to book a late checkout for €20?', false],
  ['Would you like to book a parking space for €20?', 'The display reads 20 degrees.', false],
])('checks complete assistant audio and captions before releasing a turn: %s / %s', async (caption, spoken, play) => {
  const f = await fixture({ transcribe: async () => spoken })
  await f.start()
  f.emit({ type: 'audio', data: 'AQACAA==' })
  f.emit({ type: 'caption', text: caption })
  f.emit({ type: 'turn_end' })
  const packets = await f.poll()
  expect(packets.some((p: {type: string}) => p.type === 'audio')).toBe(play)
  const reply = packets.find((p: {type: string}) => p.type === 'text')?.text
  expect(reply).toBe(play ? caption : 'Let’s focus on the issue you reported. What still needs attention?')
  expect(f.store.engine.world().cases[f.id].transcript.at(-1)?.text).toBe(reply)
})

test('keeps a checked caption and drops mismatched audio even when the speech has no known commercial terms', async () => {
  const f = await fixture({ transcribe: async () => 'Please press the other button.' })
  await f.start()
  f.emit({ type: 'audio', data: 'AQACAA==' })
  f.emit({ type: 'caption', text: 'The display reads 20 degrees.' })
  f.emit({ type: 'turn_end' })
  const events = await f.poll()
  expect(events.map((event: { type: string }) => event.type)).toEqual(['text', 'turn_end'])
  expect(events[0].text).toBe('The display reads 20 degrees.')
})

test('queues later captions in arrival order while an earlier audio turn is under review', async () => {
  let finishSpeech!: (speech: string) => void
  const f = await fixture({ transcribe: async () => new Promise<string>(done => { finishSpeech = done }) })
  await f.start()
  f.emit({type:'audio', data:'AQACAA=='})
  f.emit({type:'caption', text:'First observation.'})
  f.emit({type:'turn_end'})
  f.emit({type:'turn_end'})
  f.emit({type:'caption', text:'Second observation.'})
  f.emit({type:'turn_end'})
  await vi.waitFor(() => expect(finishSpeech).toBeTypeOf('function'))
  finishSpeech('First observation.')
  await vi.waitFor(() => expect(f.store.engine.world().cases[f.id].transcript.map(t => t.text))
    .toEqual(['First observation.', 'Second observation.']))
})

test('discards oversized assistant audio while preserving the caption and the next turn', async () => {
  const f = await fixture()
  await f.start()
  f.emit({type:'audio', data:'a'.repeat(512 * 1024 + 1)})
  f.emit({type:'caption', text:'The display is readable.'})
  f.emit({type:'turn_end'})
  expect((await f.poll()).map(event => event.type)).toEqual(['text', 'turn_end'])
  expect(f.connection.close).not.toHaveBeenCalled()
  f.emit({type:'caption', text:'Thank you.'})
  f.emit({type:'turn_end'})
  await vi.waitFor(() => expect(f.store.engine.world().cases[f.id].transcript.at(-1)?.text).toBe('Thank you.'))
})
