import { describe, expect, it, vi } from 'vitest'
import { seedReference } from '@data/seed'
import { createApp } from './app'
import { createHarness, json } from './test-support'
import { loadConfig } from '../config'
import { fixtureVerifyHandset } from '../directory/verify-handset'
import { createEngine } from '../engine/create-engine'
import { testDeps } from '../engine/test-support'
import { selectAdapters } from './wiring/adapters'

const phone = '+12025550139'
const auth = { DEMO_MODE:'1', VONAGE_VERIFY_ONLY:'1', VONAGE_API_KEY:'test-key', VONAGE_API_SECRET:'test-secret' }

describe('main guest Verify v2', () => {
  it('selects Verify independently and rejects an explicitly configured handset without credentials', () => {
    const { logger } = testDeps()
    const adapters = selectAdapters(loadConfig(auth), {logger})
    expect(adapters.report.find(a => a.port === 'verification')).toMatchObject({real:true})
    expect(adapters.contractor).toBe(adapters.replayChannel)
    expect(loadConfig({...auth, VONAGE_APPLICATION_ID:'jwt-app', VONAGE_PRIVATE_KEY_PATH:'/unused'}).vonage).toBeUndefined()
    expect(() => loadConfig({DEMO_MODE:'1', PILOT_VERIFY_TEST_PHONE:phone})).toThrow(/Verify requires/)
  })

  it('starts and checks the provider on the authorized booking using the guest HTTP routes', async () => {
    const {deps, logger, clock} = testDeps()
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
        expect(data.workflow).toEqual([{channel:'sms',to:phone.slice(1)},{channel:'voice',to:phone.slice(1)}])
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
    // A policy may already have requested a challenge before the guest opens the code card.
    for (const id of [current,otherCase]) await engine.submit([{actor:{kind:'agent',component:'decision'},payload:{
      type:'verification.requested',caseId:id,purpose:'entry_consent',channel:'sms',effectId:deps.ids.next('effect')}}])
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
    expect(await (await check(path,'entry_consent','912345')).json()).toEqual({ok:true})
    expect(engine.world().cases[current].verifications).toContainEqual(expect.objectContaining({purpose:'entry_consent',status:'passed'}))
    expect(JSON.stringify(engine.eventsOfCase(current))).not.toContain(requestId)
    expect(JSON.stringify(logger.lines)).not.toContain(phone)
  })
})
