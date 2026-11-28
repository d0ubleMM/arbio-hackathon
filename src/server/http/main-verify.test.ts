import { describe, expect, it, vi } from 'vitest'
import { asId, RESERVED_FACTS } from '@core/contracts'
import type { CaseId, Engine, PlanAsk, PlanId, ReservationId } from '@core/contracts'
import { createMockVerification } from '@adapters/mock'
import { decisionApi } from '@core/decision'
import { seedReference } from '@data/seed'
import { createApp } from './app'
import { createHarness, json } from './test-support'
import { loadConfig } from '../config'
import { fixtureVerifyHandset } from '../directory/verify-handset'
import { createEngine } from '../engine/create-engine'
import { testDeps } from '../engine/test-support'
import { selectAdapters } from './wiring/adapters'

const windowFrom = '2027-01-10T12:00:00.000Z'
const windowTo = '2027-01-10T14:00:00.000Z'

async function confirmVisit(engine: Engine, caseId: CaseId, reservationId: ReservationId, version: number, options: { entry?: string; windowAnswer?: string | null; asksWindow?: boolean } = {}) {
  const asks: PlanAsk[] = [{ id: 'access', kind: 'entry_consent', question: 'May we enter?' }]
  if (options.asksWindow !== false) asks.push({ id: 'when', kind: 'presence_window', question: 'When?' })
  const answer = options.windowAnswer === undefined ? windowFrom + '/' + windowTo : options.windowAnswer
  const answers: Record<string, string> = { access: options.entry ?? 'entry_allowed' }
  if (options.asksWindow !== false && answer !== null) answers.when = answer
  const planId = asId<PlanId>('test-visit')
  await engine.submit([{ actor: { kind: 'agent', component: 'decision' }, payload: {
    type: 'plan.proposed', caseId, planId, version, understanding: [], steps: [], basedOnFacts: [], findingMediaIds: [],
    asks,
  } }])
  await engine.submit([{ actor: { kind: 'guest', reservationId }, payload: {
    type: 'plan.confirmed', caseId, planId, version, answers,
  } }])
}

const phone = '+12025550139'
const auth = { DEMO_MODE:'1', VONAGE_VERIFY_ONLY:'1', VONAGE_API_KEY:'test-key', VONAGE_API_SECRET:'test-secret' }

describe('main guest Verify v2', () => {
  it('selects Verify independently and rejects an explicitly configured handset without credentials', () => {
    const { logger } = testDeps()
    const adapters = selectAdapters(loadConfig(auth), {logger})
    expect(adapters.report.find(a => a.port === 'verification')).toMatchObject({real:true})
    expect(adapters.contractor.channel).toBe('web')
    expect(loadConfig({...auth, VONAGE_APPLICATION_ID:'jwt-app', VONAGE_PRIVATE_KEY_PATH:'/unused'}).vonage).toBeUndefined()
    expect(() => loadConfig({DEMO_MODE:'1', PILOT_VERIFY_TEST_PHONE:phone})).toThrow(/Verify requires/)
  })

  it('starts and checks the provider on the authorized booking using the guest HTTP routes', async () => {
    const {deps, logger, clock} = testDeps()
    deps.core.decision.react = decisionApi.react
    const binding = fixtureVerifyHandset(deps.directory, phone, undefined, clock.now, seedReference.guests)!
    const bind = (target: string | undefined, id?: string) => fixtureVerifyHandset(deps.directory, target, id, clock.now, seedReference.guests)
    expect(bind(undefined)).toBeUndefined()
    expect(bind(phone, 'unknown-booking')).toBeUndefined()
    expect(bind(seedReference.guests.find(g => g.phoneE164)?.phoneE164)).toBeUndefined()
    const config = loadConfig(auth)
    const requestId = 'a0d0dca0-b827-422a-a921-f2ab1eee2323'
    let blocked = true
    const remote = vi.fn<typeof fetch>(async (url, options) => {
      const data = JSON.parse(String(options?.body))
      if (String(url).endsWith('/v2/verify')) {
        expect(data.workflow).toEqual([{channel:'sms',to:phone.slice(1)}])
        return Response.json(blocked ? {title:'Disabled'} : {request_id:requestId}, {status:blocked ? 403 : 202})
      }
      expect(String(url)).toMatch(new RegExp(requestId + '$'))
      return data.code === '912345' ? Response.json({status:'completed'}) : Response.json({title:'Invalid code'},{status:400})
    })
    const adapters = selectAdapters(config, {logger, fetch:remote})
    deps.channels.verification = adapters.verification
    deps.verificationRecipient = binding.recipient
    const engine = createEngine(deps)
    await engine.start()
    const app = createApp({...createHarness().deps, config, engine, directory:deps.directory, tokens:deps.security.tokens})
    const booking = binding.reservationId
    const other = deps.directory.listReservations().find(r => r.id !== booking && r.status === 'in_house')!
    const current = await engine.openCase({reservationId:booking,channel:'web'})
    const otherCase = await engine.openCase({reservationId:other.id,channel:'web'})
    const base = (token: string, id: string) => '/api/g/' + token + '/cases/' + id + '/verification'
    const mine = deps.security.tokens.issueGuestToken(booking).token
    const theirs = deps.security.tokens.issueGuestToken(other.id).token
    const path = base(mine,current)
    const start = (path: string) => app.fetch(json('POST',path,{purpose:'entry_consent'}))
    const check = (path: string, purpose: string, code: string) => app.fetch(json('POST',path+'/check',{purpose,code}))
    expect(await engine.startVerification({caseId:current,purpose:'entry_consent'})).toEqual({ok:false})
    expect(remote).not.toHaveBeenCalled()
    await confirmVisit(engine, current, booking, 1)
    await confirmVisit(engine, otherCase, other.id, 1)
    expect(remote).toHaveBeenCalledTimes(1)
    remote.mockClear()
    expect((await start(base(theirs,current))).status).toBe(404)
    expect((await start(base('invalid',current))).status).toBe(401)
    expect(await (await start(base(theirs,otherCase))).json()).toMatchObject({ok:false})
    expect(remote).not.toHaveBeenCalled()
    expect(await (await start(path)).json()).toEqual({ok:false})
    blocked = false
    expect(await (await start(path)).json()).toEqual({ok:true})
    const count = remote.mock.calls.length
    expect(await (await check(path,'reveal_access_secret','912345')).json()).toMatchObject({ok:false})
    expect((await check(base(theirs,current),'entry_consent','912345')).status).toBe(404)
    expect(remote).toHaveBeenCalledTimes(count)
    deps.verificationRecipient = () => '+12025550149'
    expect(await (await check(path,'entry_consent','912345')).json()).toMatchObject({ok:false})
    expect(remote).toHaveBeenCalledTimes(count)
    deps.verificationRecipient = binding.recipient
    expect(await (await check(path,'entry_consent','912345')).json()).toMatchObject({ok:false})
    expect(await (await start(path)).json()).toEqual({ok:true})
    expect(await (await check(path,'entry_consent','999999')).json()).toMatchObject({ok:false,reason:'wrong_code'})
    const beforeCheck = engine.world().seq
    const append = deps.store.append.bind(deps.store)
    let refuseGrant = true
    deps.store.append = (events, at) => {
      if (refuseGrant && events.some(e => e.payload.type === 'facts.asserted' && e.payload.assertions.some(a => a.key === RESERVED_FACTS.accessMode))) {
        expect(events[0]?.payload).toMatchObject({type:'verification.completed',purpose:'entry_consent',ok:true})
        throw Error('fixture rejected the consent transaction')
      }
      return append(events, at)
    }
    expect(engine.world().cases[current].facts[RESERVED_FACTS.accessFrom]).toBeUndefined()
    expect(await (await check(path,'entry_consent','912345')).json()).toEqual({ok:false,reason:'check_failed'})
    expect(await deps.store.readFrom(beforeCheck)).toEqual([])
    expect(engine.world().cases[current].facts[RESERVED_FACTS.accessMode]).toBeUndefined()

    refuseGrant = false
    expect(await (await start(path)).json()).toEqual({ok:true})
    expect(await (await check(path,'entry_consent','912345')).json()).toEqual({ok:true})
    const confirmationId = engine.world().cases[current].plan!.confirmationEventId!
    const ledger = await deps.store.readFrom(beforeCheck)
    const pass = ledger.find(e => e.payload.type === 'verification.completed' && e.payload.ok)!
    const facts = ledger.find(e => e.causedBy === confirmationId && e.payload.type === 'facts.asserted')!
    expect([pass.causedBy, facts.causedBy, facts.seq]).toEqual([confirmationId, confirmationId, pass.seq + 1])
    expect(engine.world().cases[current].facts).toMatchObject({
      [RESERVED_FACTS.accessMode]: {value:'entry_consented',provenance:'guest_confirmed',sourceEventId:confirmationId},
      [RESERVED_FACTS.accessFrom]: {value:windowFrom,sourceEventId:confirmationId},
      [RESERVED_FACTS.accessTo]: {value:windowTo,sourceEventId:confirmationId},
    })
    expect(engine.world().cases[current].verifications).toContainEqual(expect.objectContaining({purpose:'entry_consent',status:'passed'}))
    // A fresh visit replaces the previous approval, even when it names the same hours.
    await confirmVisit(engine, current, booking, 2)
    expect(engine.world().cases[current].facts[RESERVED_FACTS.accessMode]).toBeUndefined()
    expect(engine.world().cases[current].facts[RESERVED_FACTS.accessFrom]).toBeUndefined()
    await confirmVisit(engine, current, booking, 3, {entry:'guest_present'})
    const checkCalls = () => remote.mock.calls.filter(([,options]) => String(options?.body).includes('"code"')).length
    const checksBefore = checkCalls()
    expect(await engine.checkVerification({caseId:current,purpose:'entry_consent',code:'912345'})).toMatchObject({ok:false,reason:'consent_changed'})
    expect(checkCalls()).toBe(checksBefore)
    expect(engine.world().cases[current].facts[RESERVED_FACTS.accessMode]?.value).toBe('guest_present')
    expect(JSON.stringify(engine.eventsOfCase(current))).not.toContain(requestId)
    expect(JSON.stringify(logger.lines)).not.toContain(phone)
  })
  it('enforces the requested window before issuance and at check while supporting a deliberately windowless plan', async () => {
    const {deps, clock} = testDeps()
    deps.core.decision.react = decisionApi.react
    const provider = createMockVerification({clock})
    const start = vi.spyOn(provider, 'start')
    deps.channels.verification = provider
    const engine = createEngine(deps)
    await engine.start()
    const reservation = deps.directory.listReservations().find(r => r.status === 'in_house')!
    const caseId = await engine.openCase({reservationId:reservation.id,channel:'web'})
    const input = {caseId,purpose:'entry_consent' as const}
    for (const [i, answer] of [null, '', 'tomorrow', '2020-01-01/2020-01-02'].entries()) {
      await confirmVisit(engine, caseId, reservation.id, i + 1, {windowAnswer:answer})
      expect(await engine.startVerification(input)).toEqual({ok:false})
      expect(engine.world().cases[caseId].facts[RESERVED_FACTS.accessMode]).toBeUndefined()
    }
    expect(start).not.toHaveBeenCalled()

    const end = new Date(clock.now().getTime() + 60_000)
    await confirmVisit(engine, caseId, reservation.id, 5, {windowAnswer:clock.now().toISOString() + '/' + end.toISOString()})
    const pending = deps.verificationRequests.find(caseId, input.purpose)!
    const code = provider.codeFor(pending.requestId)!
    const check = provider.check.bind(provider)
    provider.check = async request => {
      const result = await check(request)
      expect(result.ok).toBe(true)
      clock.set(end)
      return result
    }
    expect(await engine.checkVerification({...input,code})).toEqual({ok:false,reason:'consent_changed'})
    expect(engine.world().cases[caseId].facts[RESERVED_FACTS.accessMode]).toBeUndefined()
    provider.check = check

    await confirmVisit(engine, caseId, reservation.id, 6, {asksWindow:false})
    const next = deps.verificationRequests.find(caseId, input.purpose)!
    expect(await engine.checkVerification({...input,code:provider.codeFor(next.requestId)!})).toEqual({ok:true})
    expect(engine.world().cases[caseId].facts[RESERVED_FACTS.accessMode]?.value).toBe('entry_consented')
    expect(engine.world().cases[caseId].facts[RESERVED_FACTS.accessFrom]).toBeUndefined()
  })

})
