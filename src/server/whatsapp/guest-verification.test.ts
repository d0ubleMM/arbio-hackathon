import { afterEach, expect, it, vi } from 'vitest'
import { asId, RESERVED_FACTS, type Engine, type HttpDeps, type PlanId, type ReservationId, type VerificationPurpose } from '@core/contracts'
import { visibilityApi } from '@core/visibility'
import { decisionApi } from '@core/decision'
import { createMockVerification } from '@adapters/mock'
import { createEngine } from '../engine'
import { inHouseReservation, testDeps } from '../engine/test-support'
import { createHarness } from '../http/test-support'
import { COST, viewDeps } from '../http/guards'
import { answerVerification, currentVerificationAsk, verificationAskKey, verificationCommand, type VerificationCommand } from './guest-verification'

const engines: Engine[] = []
afterEach(async () => { while (engines.length) await engines.pop()!.stop() })

async function harness(purpose: VerificationPurpose = 'change_reservation') {
  const {deps: base, clock} = testDeps()
  base.core.visibility = visibilityApi
  base.core.decision.react = decisionApi.react
  const provider = createMockVerification({clock})
  base.channels.verification = provider
  base.verificationRecipient = () => '+12025550139'
  const engine = createEngine(base)
  await engine.start()
  engines.push(engine)
  const stay = inHouseReservation(base)
  const caseId = await engine.openCase({reservationId: stay.id, channel: 'whatsapp', language: 'de'})
  const http = createHarness().deps
  const deps: HttpDeps = {...http, engine, clock, directory: base.directory, playbooks: base.playbooks, policyRules: base.policyRules, core: {...http.core, visibility: visibilityApi}}
  const state = () => engine.world().cases[caseId]!
  const visible = () => deps.core.visibility.guestCase(engine.world(), caseId, viewDeps(deps)).pendingAsk
  const key = () => verificationAskKey(engine, state(), currentVerificationAsk(engine, state(), visible()))!
  let paired = true
  const answer = (command: VerificationCommand, expectedKey = key(), stayId = stay.id) => answerVerification(deps, {
    command, expectedKey, stayId, caseId, stillAuthorized: () => paired,
  })
  const confirm = async (version: number, access = 'entry_allowed', until = new Date(+clock.now() + 60_000)) => {
    const planId = asId<PlanId>('synthetic-visit')
    await engine.submit([{actor: {kind: 'agent', component: 'decision'}, payload: {
      type: 'plan.proposed', caseId, planId, version, understanding: [], steps: [], basedOnFacts: [], findingMediaIds: [],
      asks: [{id: 'access', kind: 'entry_consent', question: 'May we enter?'}, {id: 'when', kind: 'presence_window', question: 'When?'}],
    }}])
    await engine.submit([{actor: {kind: 'guest', reservationId: stay.id}, payload: {type: 'plan.confirmed', caseId, planId, version, answers: {access, when: clock.now().toISOString() + '/' + until.toISOString()}}}])
  }
  const start = () => engine.startVerification({caseId, purpose})
  if (purpose === 'entry_consent') await confirm(1)
  else expect(await start()).toEqual({ok:true})
  const pending = () => base.verificationRequests.find(caseId, purpose)!
  const code = () => provider.codeFor(pending().requestId)!
  return {deps, engine, clock, caseId, state, provider, start, pending, code, key, visible, answer, confirm, base,
    revoke: () => { paired = false }, stay, check: () => answer({kind:'check', code:code()})}
}

it('recognizes explicit codes and resend commands without extracting numbers from ordinary messages', () => {
  for (const value of ['  Code 85 34 29 ', '853429', 'Code:853429', 'Code: 853429', 'Mein Code ist 853429.',
    'My code is 853429!', 'SMS-Code 853429', 'Mein SMS-Code lautet: 853429', 'My SMS code is: 853 429',
    'Verification code: 853429', 'Code:\u00a0853\u202f429']) {
    expect(verificationCommand(value)).toEqual({kind:'check',code:'853429'})
  }
  expect(verificationCommand('0123456789')).toEqual({kind:'check',code:'0123456789'})
  expect(verificationCommand('new code')).toEqual({kind:'resend'})
  expect(verificationCommand('CODE NEU')).toEqual({kind:'resend'})
  for (const value of ['Das Zimmer ist 4812','123','12345678901','Rückruf 853429','CODE 23A45','My code is',
    'Code: 853429, die Heizung bleibt kalt.', 'The Wi-Fi is down. My code is 853429', 'Mein Code ist 853429 oder 4567',
    '1234 5678', 'Code: 12 34 5678', 'Mein Code ist 1234\n5678', 'My code is 853429, 1234', '853429?']) {
    expect(verificationCommand(value)).toBeUndefined()
  }
})

it('charges the same guest and resend buckets as web and binds the response to one exact request even at the same timestamp',async () => {
  const h = await harness(), first = h.key(), old = h.code()
  const rate = vi.spyOn(h.deps.rateLimiter,'take')
  expect(await h.answer({kind:'resend'})).toBe('sent')
  expect(rate.mock.calls).toEqual([[`guest:${h.stay.id}`,COST.verification],[`verify:${h.caseId}:change_reservation`,COST.verificationStart]])
  const second = h.key()
  expect(second).not.toEqual(first)
  const check = vi.spyOn(h.provider,'check')
  expect(await h.answer({kind:'check',code:old},first)).toBe('stale')
  expect(await h.answer({kind:'check',code:h.code()},second,asId<ReservationId>('some-other-stay'))).toBe('stale')
  expect(check).not.toHaveBeenCalled()
  const code = h.code(), handle = h.pending().requestId
  const wrong = code[0] === '9' ? '1'+code.slice(1) : '9'+code.slice(1)
  expect(await h.answer({kind:'check',code:wrong})).toBe('wrong_code')
  expect(h.key()).toEqual(second)
  expect(await h.answer({kind:'check',code})).toBe('verified')
  const events = h.engine.eventsOfCase(h.caseId)
  expect(JSON.stringify(events)).not.toContain(handle)
  const messages = events.flatMap(({payload}) => payload.type === 'agent.message_sent' || payload.type === 'guest.message_received' ? [payload.text] : [])
  for (const secret of [code,wrong]) expect(messages.join(' ')).not.toContain(secret)
  expect(await h.answer({kind:'check',code},second)).toBe('stale')
})

it('uses the browser release grant for access credentials and refuses exhausted shared limits before provider work',async () => {
  const access = await harness('reveal_access_secret')
  const call = vi.spyOn(access.provider,'check')
  expect(await access.check()).toBe('private_web')
  expect(call).not.toHaveBeenCalled()
  const h = await harness(), starts = vi.spyOn(h.provider,'start'), checks = vi.spyOn(h.provider,'check')
  vi.spyOn(h.deps.rateLimiter,'take').mockReturnValue({ok:false,retryAfterSeconds:12})
  expect(await h.check()).toBe('limited')
  expect(await h.answer({kind:'resend'})).toBe('limited')
  expect(starts).not.toHaveBeenCalled()
  expect(checks).not.toHaveBeenCalled()
})

it('requires authorization again when a queued reply reaches the engine',async () => {
  const h = await harness(), check = vi.spyOn(h.provider,'check')
  let release!: () => void
  const held = h.engine.withMediaWriter(()=>new Promise<void>(done=>{release=done}))
  await vi.waitFor(()=>expect(release).toBeTypeOf('function'))
  const result = h.check()
  h.revoke(); release(); await held
  expect(await result).toBe('stale')
  expect(check).not.toHaveBeenCalled()
})

it.each(['pairing','recipient','window'] as const)('rechecks %s after the asynchronous provider check before granting entry',async change => {
  const h = await harness('entry_consent')
  const check = h.provider.check.bind(h.provider)
  h.provider.check = async input => {
    const result = await check(input)
    expect(result.ok).toBe(true)
    if (change==='pairing') h.revoke()
    if (change==='recipient') h.base.verificationRecipient=()=>'+12025550140'
    if (change==='window') h.clock.set(new Date(+h.clock.now()+65_000))
    return result
  }
  expect(await h.check()).toBe('stale')
  expect(h.state().facts[RESERVED_FACTS.accessMode]).toBeUndefined()
  expect(h.state().verifications).not.toContainEqual(expect.objectContaining({status:'passed'}))
})

it('binds entry to the original consent and commits its verification and access facts together', async () => {
  const h = await harness('entry_consent'), oldKey=h.key(), oldCode=h.code()
  await h.confirm(2)
  expect(h.key()).not.toEqual(oldKey)
  expect(await h.answer({kind:'check',code:oldCode},oldKey)).toBe('stale')
  expect(await h.check()).toBe('verified')
  const id=h.state().plan!.confirmationEventId, records=h.engine.eventsOfCase(h.caseId)
  const pass=records.findLast(e=>e.payload.type==='verification.completed' && e.payload.ok)!
  expect(pass.causedBy).toEqual(id)
  expect(records.find(e=>e.seq===pass.seq+1)).toMatchObject({causedBy:id,payload:{type:'facts.asserted'}})
  expect(h.state().facts[RESERVED_FACTS.accessMode]).toMatchObject({value:'entry_consented',sourceEventId:id})
})

it('rejects a provider request belonging to a different ledger challenge before spending an attempt',async () => {
  const h=await harness(), check=vi.spyOn(h.provider,'check')
  const requestEventId=h.pending().requestEventId!
  const code=h.code()
  const store=h.base.verificationRequests
  store.clear(h.caseId,'change_reservation')
  store.save({caseId:h.caseId,purpose:'change_reservation',requestId:'other-handle',createdAt:h.state().openedAt,recipient:'+12025550139'})
  expect(h.key()).toContain(requestEventId)
  expect(await h.answer({kind:'check',code})).toBe('stale')
  expect(check).not.toHaveBeenCalled()
  expect(h.pending().attempts).toBe(0)
})

it('restarts a terminal challenge without reviving its code or displacing a different pending question',async () => {
  const h=await harness(), first=h.key(), code=h.code(), wrong=(code[0]==='9'?'1':'9')+code.slice(1)
  for(let n=0;n<h.base.policyRules.verification.maxAttempts;n++) await h.answer({kind:'check',code:wrong},first)
  expect(h.visible()?.kind).toBe('human_offer')
  const retry=h.key()
  expect(retry).toMatch(/^verification\/retry\//)
  expect(await h.answer({kind:'check',code},retry)).toBe('stale')
  expect(await h.answer({kind:'resend'},first)).toBe('stale')
  expect(await h.answer({kind:'resend'},retry)).toBe('sent')
  expect(h.key()).not.toBe(retry)
  expect(await h.check()).toBe('verified')
  await h.start()
  const pending=h.key(), newerCode=h.code(), wrongAgain=(newerCode[0]==='9'?'1':'9')+newerCode.slice(1)
  for(let n=0;n<h.base.policyRules.verification.maxAttempts;n++) await h.answer({kind:'check',code:wrongAgain},pending)
  // The still-open offer belongs to the earlier failure, so its own answer takes priority.
  expect(h.visible()?.kind).toBe('human_offer')
  expect(currentVerificationAsk(h.engine,h.state(),h.visible())).toBeUndefined()
})

it('does not reuse an earlier provider handle for a new challenge',async () => {
  const h=await harness(), key=h.key(), code=h.code(), earlier=h.pending()
  vi.spyOn(h.provider,'start').mockResolvedValue({requestId:earlier.requestId})
  expect(await h.answer({kind:'resend'},key)).toBe('unavailable')
  expect(h.pending()).toBeUndefined()
  expect(await h.engine.checkVerification({caseId:h.caseId,purpose:'change_reservation',code})).toMatchObject({ok:false,reason:'not_found'})
  expect(await h.answer({kind:'check',code},key)).toBe('stale')
  expect(h.state().verifications).not.toContainEqual(expect.objectContaining({status:'passed'}))
})

it('keeps an independent newer assistant question in front of the failed-code retry',async () => {
  const h=await harness(), key=h.key(), code=h.code(), wrong=(code[0]==='9'?'1':'9')+code.slice(1)
  for(let i=0;i<h.base.policyRules.verification.maxAttempts;i++) await h.answer({kind:'check',code:wrong},key)
  expect(h.key()).toMatch(/^verification\/retry\//)
  await h.engine.submit([{actor:{kind:'agent',component:'decision'},payload:{type:'agent.message_sent',caseId:h.caseId,
    messageId:h.deps.ids.next('message'),kind:'question',text:'When are you available?',relatesTo:{factKey:'arrival_time'}}}])
  expect(currentVerificationAsk(h.engine,h.state(),h.visible())).toBeUndefined()
})
