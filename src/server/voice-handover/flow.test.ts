import { asId, type StaffId } from '../../core/contracts/ids'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { describe, expect, it, vi } from 'vitest'
import { createVoiceHandoverDemo } from './demo-engine'
import { createVoiceCallRoutes } from './routes'
import { deferred } from '../engine/test-support'
import { encodeWav } from '../../adapters/gradium/audio'
import { heldOutDfa, heldOutGerman, publicEvaluationAudio, publicGermanEvaluationAudio } from '../../adapters/voice-emotion/test-support'

const wire = z.object({
  phase: z.enum(['assistant', 'waiting', 'staff']), callId: z.string().optional(),
  copilot: z.object({ listening: z.boolean(), sources: z.array(z.unknown()) }),
  proposal: z.object({ status: z.string(), revision: z.string(), steps: z.array(z.object({ kind: z.string(), evidence: z.string() })) }).optional(),
  tasks: z.array(z.object({ status: z.string() })), questions: z.array(z.object({ id: z.string() })),
})
async function staffView(response: Response) {
  return wire.parse(await response.json())
}

function setup(options?: Parameters<typeof createVoiceCallRoutes>[2], language: 'en' | 'de' = 'en') {
  const f = createVoiceHandoverDemo({ language })
  const transcribe = vi.fn(async () => 'I am extremely upset.')
  const app = createVoiceCallRoutes(f, f.redactor, { transcribe, ...options })
  const guest = '/api/g/' + f.guestToken + '/cases/' + f.caseId + '/call'
  const staff = '/api/staff/cases/' + f.caseId + '/call'
  const staffHeaders = { cookie: 'arbio_staff=' + f.staffSession, 'x-requested-with': 'backoffice' }
  const post = (base: string, path: string, body: unknown) => app.request(base + path, { method: 'POST',
    headers: { ...(base === staff ? staffHeaders : {}), 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const call = async () => {
    const trigger = await app.request(guest + '/turn', { method: 'POST',
      headers: { 'x-turn-id': randomUUID(), 'content-type': 'audio/wav' }, body: Uint8Array.of(1, 2) })
    expect(trigger.status).toBe(200)
    const { phase, callId } = z.object({ phase: z.string(), callId: z.string() }).parse(await trigger.json())
    expect(phase).toBe('waiting')
    expect((await post(staff, '/join', { callId })).status).toBe(200)
    return callId
  }
  return { ...f, post, app, call, guest, staff, staffHeaders, transcribe }
}

function postAudio(f: ReturnType<typeof setup>, wave: Uint8Array<ArrayBuffer>, callId?: string, role: 'guest' | 'staff' = 'guest') {
  const base = f[role]
  return f.app.request(base + '/turn', { method: 'POST', headers: {
    ...(role === 'staff' ? f.staffHeaders : {}), 'x-turn-id': randomUUID(), 'content-type': 'audio/wav',
    ...(callId ? { 'x-call-id': callId } : {}),
  }, body: wave })
}

it('authenticates guest-only acoustic evidence, even when local STT fails or a staff member speaks', async () => {
  const recognize = vi.fn(() => ({ label: 'upset', confidence: 0.93, model: 'fixture' } as const))
  const f = setup({ voiceEmotion: { recognize }, transcribe: async () => { throw Error('Local STT unavailable') } })
  const wave = new Uint8Array(encodeWav(new Uint8Array(48_000), 24_000))
  expect((await f.post(f.guest, '/turn', { key: randomUUID(), text: 'hello', voiceSource: 'call', voiceEmotion: recognize() })).status).toBe(400)
  recognize.mockClear()
  const response = await postAudio(f, wave)
  expect(response.status).toBe(200)
  const { callId } = await response.json() as { callId: string }
  expect(recognize).toHaveBeenCalledOnce()
  const guestEvents = f.engine.eventsOfCase(f.caseId).filter(e => e.payload.type === 'guest.message_received' && e.payload.voiceSource === 'call')
  expect(guestEvents).toMatchObject([{ actor: { kind: 'guest' }, payload: { text: '', voiceSource: 'call', voiceEmotion: { label: 'upset' } } }])
  expect((await f.post(f.staff, '/join', { callId })).status).toBe(200)
  expect((await postAudio(f, wave, callId, 'staff')).status).toBe(503)
  expect(recognize).toHaveBeenCalledOnce()
  expect((await postAudio(f, wave, callId)).status).toBe(503)
  expect(f.engine.eventsOfCase(f.caseId).filter(e => e.payload.type === 'guest.message_received' && e.payload.voiceSource === 'call')).toHaveLength(1)
  expect(f.engine.eventsOfCase(f.caseId).filter(e => e.payload.type === 'case.handed_over')).toMatchObject([{ payload: { reason: 'guest_distress' } }])
})

it('keeps an STT error visible when the acoustic evidence alone cannot justify handover', async () => {
  const f = setup({ voiceEmotion: { recognize: () => ({ label: 'upset', confidence: 0.7, model: 'fixture' }) },
    transcribe: async () => { throw Error('Local STT unavailable') } })
  const wave = new Uint8Array(encodeWav(new Uint8Array(48_000), 24_000))
  expect((await postAudio(f, wave)).status).toBe(503)
  expect(f.engine.eventsOfCase(f.caseId).some(e => e.payload.type === 'guest.message_received' && e.payload.voiceSource === 'call')).toBe(false)
})

it.each(['[BLANK_AUDIO]', '[coughing]'])('the no-speech transcript %s produces no guest turn', async marker => {
  const recognize = vi.fn(() => ({ label: 'upset', confidence: 0.99, model: 'fixture' } as const))
  const f = setup({ voiceEmotion: { recognize }, transcribe: async () => marker })
  const wave = new Uint8Array(encodeWav(new Uint8Array(48_000), 24_000))
  expect((await postAudio(f, wave)).status).toBe(204)
  expect(recognize).not.toHaveBeenCalled()
  expect(f.engine.eventsOfCase(f.caseId).some(e => e.payload.type === 'case.handed_over')).toBe(false)
})

it.skipIf(!publicEvaluationAudio)('hands a guest call over using the trained local model despite a neutral transcript', async () => {
  const f = setup({ transcribe: async () => 'I see the display.' })
  const response = await postAudio(f, new Uint8Array(heldOutDfa('ANG', 24_000)))
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ phase: 'waiting' })
  expect(f.engine.eventsOfCase(f.caseId).filter(e => e.payload.type === 'guest.message_received' && e.payload.voiceSource === 'call')).toMatchObject([{
    actor: { kind: 'guest' }, payload: { text: 'I see the display.', voiceSource: 'call', voiceEmotion: { label: 'upset' } },
  }])
})

it.skipIf(!publicGermanEvaluationAudio)('uses the trained German model in an authenticated German guest call', async () => {
  const f = setup({ transcribe: async () => 'Ich sehe die Anzeige.' }, 'de')
  const response = await postAudio(f, new Uint8Array(heldOutGerman('anger', 24_000)))
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ phase: 'waiting' })
  expect(f.engine.eventsOfCase(f.caseId).filter(e => e.payload.type === 'guest.message_received' && e.payload.voiceSource === 'call')).toMatchObject([{
    payload: { text: 'Ich sehe die Anzeige.', voiceEmotion: { label: 'upset', model: 'emodb-acoustic-v1' } },
  }])
})

it.skipIf(!publicGermanEvaluationAudio)('uses verified spoken German instead of the booking’s English when local detection is confident', async () => {
  const f = setup({ transcribe: async () => ({ text: 'Ich sehe die Anzeige.', detectedLanguage: { language: 'de', confidence: 0.98 } }) }, 'en')
  expect((await postAudio(f, new Uint8Array(heldOutGerman('anger', 24_000)))).status).toBe(200)
  expect(f.engine.eventsOfCase(f.caseId).filter(e => e.payload.type === 'guest.message_received' && e.payload.voiceSource === 'call')).toMatchObject([{
    payload: { voiceEmotion: { model: 'emodb-acoustic-v1', label: 'upset' } },
  }])
})
it.skipIf(!publicGermanEvaluationAudio || !process.env.LOCAL_WHISPER_MODEL)(
  'recognizes and attributes real German audio through the configured Voice Calls mount',
  async () => {
    const f = setup({ transcribe: undefined }, 'en')
    expect(await (await f.app.request(f.guest)).json()).toMatchObject({ audio: { transcription: true } })
    expect((await postAudio(f, new Uint8Array(heldOutGerman('anger', 24_000)))).status).toBe(200)
    expect(f.engine.eventsOfCase(f.caseId).filter(e => e.payload.type === 'guest.message_received' && e.payload.voiceSource === 'call'))
      .toMatchObject([{ actor: { kind: 'guest' }, payload: {
        text: expect.stringMatching(/wochenenden|besucht/i), voiceEmotion: { model: 'emodb-acoustic-v1', label: 'upset' },
      } }])
    expect(f.engine.eventsOfCase(f.caseId).filter(e => e.payload.type === 'case.handed_over')).toHaveLength(1)
  },
  90_000,
)

const whisperedRequest = process.env.ARBIO_VOICE_WHISPERED_REQUEST_WAV
it.skipIf(!whisperedRequest || !process.env.LOCAL_WHISPER_MODEL)(
  'recognizes a locally synthesized whispered guest request and rings the team once',
  async () => {
    const f = setup({ transcribe: undefined })
    const response = await postAudio(f, new Uint8Array(readFileSync(whisperedRequest!)))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ phase: 'waiting' })
    const events = f.engine.eventsOfCase(f.caseId)
    expect(events.filter(e => e.payload.type === 'guest.message_received' && e.payload.voiceSource === 'call')).toMatchObject([{
      payload: { text: expect.stringMatching(/speak.*person/i), via: 'voice' },
    }])
    expect(events.filter(e => e.payload.type === 'case.handed_over')).toMatchObject([{
      payload: { reason: 'guest_requested' },
    }])
  },
  90_000,
)

it.each(['Please do not call me.', 'Bitte rufen Sie mich nicht an.'])('records distress without ringing after refusal %s', async refusal => {
  const f = setup({ transcribe: async () => refusal, voiceEmotion: {
    recognize: () => ({ label: 'upset', confidence: 0.96, model: 'fixture' }),
  } })
  const wave = new Uint8Array(encodeWav(new Uint8Array(48_000), 24_000))
  const response = await postAudio(f, wave)
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ phase: 'assistant' })
  const events = f.engine.eventsOfCase(f.caseId)
  expect(events.filter(e => e.payload.type === 'case.handed_over')).toHaveLength(0)
  expect(events.filter(e => e.payload.type === 'signal.raised')).toMatchObject([{ payload: { signal: 'negative_tone' } }])
})

describe('A human-led call and the approved work after it', () => {
  it('keeps the call authenticated when consent is withdrawn during transcription', async () => {
    const f = setup()
    const started = deferred(), finish = deferred()
    let allowed = true
    const app = createVoiceCallRoutes(f, f.redactor, {
      captureAllowed: () => allowed,
      transcribe: async () => { started.resolve(); await finish.promise; return 'This must not be recorded.' },
    })
    const before = f.engine.world().seq
    const pending = app.request(f.guest + '/turn', {method: 'POST',
      headers: {'x-turn-id': randomUUID(), 'content-type': 'audio/wav'}, body: Uint8Array.of(1, 2)})
    await started.promise
    allowed = false
    finish.resolve()
    const response = await pending
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({error: 'transcription_disabled'})
    expect(f.engine.world().seq).toBe(before)
    expect((await app.request(f.guest)).status).toBe(200)
  })
  it('submits a guest handover and a staff-approved plan as atomic commands', async () => {
    const f = setup(), writes = vi.spyOn(f.engine,'submit')
    const callId = await f.call()
    expect(writes.mock.calls.find(([events]) => events.some(e => e.payload.type === 'case.handed_over'))?.[2]).toEqual({atomic:true})
    await f.post(f.staff,'/turn',{key:randomUUID(),callId,text:'Send maintenance.'})
    const {proposal} = await staffView(await f.post(f.staff,'/return',{callId}))
    const savedSeq = f.engine.world().seq
    writes.mockImplementationOnce(async (_events,_guard,options) => {
      expect(options).toEqual({atomic:true})
      throw Error('fixture transaction rejected')
    })
    const decision = {callId,revision:proposal!.revision}
    expect((await f.post(f.staff,'/approve',decision)).status).toBe(500)
    expect(f.engine.world().seq).toBe(savedSeq)
    expect(f.ticketSystem.list()).toHaveLength(0)
    expect((await f.post(f.staff,'/approve',decision)).status).toBe(200)
    expect(f.ticketSystem.list()).toHaveLength(1)
  })
  it('coaches live from real unit data, freezes the plan, asks for a decision, then executes once and resumes from a targeted answer', async () => {
    const f = setup(), callId = await f.call()
    const guestTurn = { key: randomUUID(), text: 'The bathroom tap is dripping again. My email is demo@example.test.', callId }
    expect((await f.post(f.guest, '/turn', guestTurn)).status).toBe(200)
    // The pre-handover dictation is submitted as audio/wav; the guest types the next turn in the active call.
    expect(f.engine.eventsOfCase(f.caseId).flatMap(e => e.payload.type === 'guest.message_received' ? [e.payload.via] : []).slice(-2)).toEqual(['voice','chat'])
    const message = { key: randomUUID(), text: 'Please send maintenance tomorrow morning. Then please send cleaning.', callId }
    const live = await staffView(await f.post(f.staff, '/turn', message))
    expect(live.copilot.listening).toBe(true)
    expect(live.copilot.sources.length).toBeGreaterThan(0)
    expect(JSON.stringify(live)).not.toContain('demo@example.test')
    expect((await f.post(f.staff, '/turn', message)).status).toBe(200)
    await f.post(f.staff, '/turn', { key: randomUUID(), text: 'Maybe contact the local team.', callId })
    expect(await (await f.app.request(f.guest)).json()).toEqual({
      phase: 'staff', callId, audio: { transcription: true, transport: null },
    })
    expect(f.ticketSystem.list()).toHaveLength(0)
    expect(Object.keys(f.engine.world().questions)).toHaveLength(0)
    const end = await staffView(await f.post(f.staff, '/return', { callId }))
    expect(end.proposal!.status).toBe('review')
    expect(end.proposal!.steps.map((s: {kind:string}) => s.kind)).toEqual(['task', 'task', 'clarify'])
    expect(end.proposal!.steps[0].evidence).toContain('tomorrow morning')
    expect(f.ticketSystem.list()).toHaveLength(0)
    expect((await f.post(f.staff, '/approve', { callId, revision: '0'.repeat(64) })).status).toBe(409)
    const decision = { callId, revision: end.proposal!.revision }
    const results = await Promise.all([f.post(f.staff, '/approve', decision), f.post(f.staff, '/approve', decision)])
    expect(results.map(r => r.status)).toEqual([200, 200])
    const done = await staffView(results[0])
    expect(done.proposal!.status).toBe('approved')
    expect(done.tasks.map((t: {status:string}) => t.status)).toEqual(['queued', 'queued'])
    expect(f.ticketSystem.list()).toHaveLength(2)
    expect(done.questions).toHaveLength(1)
    const answer = { key: randomUUID(), questionId: done.questions[0].id, text: 'Contact the local team.' }
    expect((await f.post(f.guest, '/turn', answer)).status).toBe(409)
    expect((await f.post(f.staff, '/turn', { ...answer, text: 'Maybe later.' })).status).toBe(409)
    const answered = await staffView(await f.post(f.staff, '/turn', answer))
    expect(answered.questions).toEqual([])
    expect(answered.tasks).toHaveLength(3)
    expect(f.ticketSystem.list()).toHaveLength(3)
    expect((await f.post(f.staff, '/turn', answer)).status).toBe(200)
    expect(f.ticketSystem.list()).toHaveLength(3)
    expect((await f.post(f.staff, '/decline', decision)).status).toBe(409)
  })
  it('rejects forged roles, unauthorized review, and stale microphone turns; a decline creates no work', async () => {
    const f = setup(), callId = await f.call()
    expect((await f.app.request(f.staff)).status).toBe(401)
    expect((await f.app.request(f.staff + '/turn', { method: 'POST', headers: { cookie: f.staffHeaders.cookie } })).status).toBe(403)
    expect((await f.app.request(f.guest.replace(f.caseId, 'other'))).status).toBe(404)
    expect((await f.post(f.guest, '/turn', { key: randomUUID(), callId, text: 'Send a cleaner.', role: 'staff' })).status).toBe(400)
    await f.post(f.staff, '/turn', { key: randomUUID(), callId, text: 'Send a cleaner.' })
    const { proposal } = await staffView(await f.post(f.staff, '/return', { callId }))
    expect(proposal!.steps).toHaveLength(1)
    const body = { callId, revision: proposal!.revision }
    expect((await f.post(f.guest, '/approve', body)).status).toBe(404)
    expect((await f.post(f.staff, '/decline', body)).status).toBe(200)
    expect((await f.post(f.staff, '/approve', body)).status).toBe(409)
    expect((await f.post(f.staff, '/turn', { key: randomUUID(), callId, text: 'Send a cleaner.' })).status).toBe(409)
    expect(f.ticketSystem.list()).toHaveLength(0)
  })
  it('turns a spoken retraction into a clarification, and never converts it into the retracted work', async () => {
    const f = setup(), callId = await f.call()
    for (const text of ['Send a cleaner.', 'Actually, cancel that.']) await f.post(f.staff, '/turn', { key: randomUUID(), callId, text })
    const { proposal } = await staffView(await f.post(f.staff, '/return', { callId }))
    expect(proposal!.steps).toHaveLength(1)
    expect(proposal!.steps[0].kind).toBe('clarify')
    await f.post(f.staff, '/approve', { callId, revision: proposal!.revision })
    expect(f.ticketSystem.list()).toHaveLength(0)
    expect(Object.keys(f.engine.world().questions)).toHaveLength(1)
  })
})

it('reads the frozen plan only to its reviewer and only when explicitly played', async () => {
  const f = setup(), callId = await f.call()
  const request = vi.fn<typeof fetch>(async () => new Response(Uint8Array.of(1, 2), { headers: { 'content-type': 'audio/wav' } }))
  const app = createVoiceCallRoutes(f, f.redactor, { speech: { apiKey: 'fixture' }, logger: { info() {}, warn() {}, error() {} }, fetch: request })
  await f.post(f.staff, '/turn', { key: randomUUID(), callId, text: 'Send a cleaner to the bathroom.' })
  const { proposal } = await staffView(await f.post(f.staff, '/return', { callId }))
  const suffix = '/proposal-speech?revision=' + proposal!.revision
  expect((await app.request(f.guest + suffix)).status).toBe(404)
  expect((await app.request(f.staff + suffix)).status).toBe(401)
  expect((await app.request(f.staff + suffix, { method: 'HEAD', headers: f.staffHeaders })).status).toBe(200)
  expect(request).not.toHaveBeenCalled()
  const r = await app.request(f.staff + suffix, { headers: f.staffHeaders })
  expect(r.status).toBe(200)
  await r.arrayBuffer()
  expect(JSON.parse(String(request.mock.calls[0][1]?.body)).text).toContain('Arrange cleaning')
  expect(JSON.parse(String(request.mock.calls[0][1]?.body)).text).not.toContain('bathroom')
  expect(f.ticketSystem.list()).toHaveLength(0)
  const started = deferred(), rendered = deferred<Response>()
  request.mockImplementationOnce(async () => { started.resolve(); return rendered.promise })
  const pending = app.request(f.staff + suffix, {headers:f.staffHeaders})
  await started.promise
  await f.post(f.staff, '/decline', { callId, revision: proposal!.revision })
  rendered.resolve(new Response(Uint8Array.of(1),{headers:{'content-type':'audio/wav'}}))
  const stale = await pending
  expect(stale.status).toBe(409)
  expect((await stale.bytes()).length).toBe(0)
  expect((await app.request(f.staff + suffix, { headers: f.staffHeaders })).status).toBe(409)
})

it('discards a pending guest turn if a different call episode has started and ended before commit', async () => {
  const f = setup(), queued = deferred(), resume = deferred()
  const app = createVoiceCallRoutes({...f,engine:{...f.engine,submit:async (events,when) => {
    queued.resolve()
    await resume.promise
    return f.engine.submit(events,when)
  }}},f.redactor)
  const pending = app.request(f.guest+'/turn',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({key:randomUUID(),text:'Please note this detail.'})})
  await queued.promise
  const callId = await f.call()
  await f.post(f.staff,'/return',{callId})
  const seq = f.engine.world().seq
  resume.resolve()
  expect((await pending).status).toBe(409)
  expect(f.engine.world().seq).toBe(seq)
})

it('posts the approved guest update itself; replaying approval does not post another message', async () => {
  const f = setup(), callId = await f.call()
  for (const text of ['Send maintenance.', 'Inform the guest.']) await f.post(f.staff, '/turn', { key: randomUUID(), callId, text })
  const { proposal } = await staffView(await f.post(f.staff, '/return', { callId }))
  expect(proposal!.steps[1].kind).toBe('task')
  const updates = () => f.engine.eventsOfCase(f.caseId).filter(e => e.payload.type === 'agent.message_sent' && e.payload.messageId.startsWith('follow-up-'))
  expect(updates()).toHaveLength(0)
  const approval = { callId, revision: proposal!.revision }
  for (let i = 0; i < 2; i++) expect((await f.post(f.staff, '/approve', approval)).status).toBe(200)
  expect(f.ticketSystem.list()).toHaveLength(1)
  expect(updates()).toHaveLength(1)
  expect(updates()[0].payload).toMatchObject({ text: expect.stringContaining('request for maintenance') })
})


it('binds a shared staff login to its verified call session and drops the old audio room on the guest poll after logout', async () => {
  const f = createVoiceHandoverDemo({ language: 'en' })
  const sessions = new Map([['session-one', asId<StaffId>('operator-one')], ['session-two', asId<StaffId>('operator-two')]])
  const tokens = { ...f.tokens,
    verifyStaffSession(cookie: string) {
      const sessionRef = sessions.get(cookie)
      return sessionRef ? { staffId: f.staffId, sessionRef } : undefined
    },
    hasActiveStaffSession(ref: string) { return [...sessions.values()].some(id => id === ref) },
  }
  const app = createVoiceCallRoutes({ ...f, tokens }, f.redactor)
  const guest = '/api/g/'+f.guestToken+'/cases/'+f.caseId+'/call'
  const staff = '/api/staff/cases/'+f.caseId+'/call'
  const post = (url: string, body: unknown, cookie = '', id = '') => app.request(url, { method:'POST',
    headers:{'content-type':'application/json','x-requested-with':'backoffice',cookie:'arbio_staff='+cookie,'x-call-id':id},
    body:JSON.stringify(body) })
  const { callId } = z.object({callId:z.string()}).parse(await (await post(guest+'/turn',{key:randomUUID(),text:'I want a human.'})).json())
  expect((await post(staff+'/join',{callId},'session-one')).status).toBe(200)
  expect((await post(staff+'/join',{callId},'session-two')).status).toBe(409)
  expect((await post(staff+'/turn',{callId,key:randomUUID(),text:'Please send a cleaner.'},'session-two')).status).toBe(409)
  expect((await post(staff+'/return',{callId},'session-two')).status).toBe(409)
  const guestDevice = randomUUID(), staffDevice = randomUUID()
  expect((await post(guest+'/signal',{op:'join',connection:guestDevice},'',callId)).status).toBe(200)
  expect((await post(staff+'/signal',{op:'join',connection:staffDevice},'session-one',callId)).status).toBe(200)
  sessions.delete('session-one')
  const sync = {op:'sync',epoch:1,connection:guestDevice,cursor:0,writes:[]}
  expect(await (await post(guest+'/signal',sync,'',callId)).json()).toEqual({restart:true,epoch:2})
  expect(await (await post(guest+'/signal',{...sync,epoch:2},'',callId)).json()).toEqual({cursor:0,signals:[]})
  expect((await post(staff+'/join',{callId},'session-two')).status).toBe(200)
  expect((await post(staff+'/signal',{op:'join',connection:randomUUID()},'session-two',callId)).status).toBe(200)
})
