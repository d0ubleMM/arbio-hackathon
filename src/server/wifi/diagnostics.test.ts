import { expect, it, vi } from 'vitest'
import { asId, type ReservationId } from '@core/contracts'
import { decisionApi } from '@core/decision'
import { reconcilerApi } from '@core/reconciler'
import { visibilityApi } from '@core/visibility'
import { createEngine } from '../engine'
import { createHarness, S06 } from '../engine/io/test-support'
import { configuredWifiProbe } from './probe'
import { WIFI_CHECK } from '../../core/wifi'

it('checks a fresh apartment measurement, any providers and other reservations after one failed instruction, then closes the existing ticket', async () => {
  const h = createHarness()
  h.deps.core.decision = decisionApi
  h.deps.core.reconciler = reconcilerApi
  h.deps.core.visibility = visibilityApi
  const search = vi.fn(async () => ['provider-one.test','provider-two.test'].map(host => ({
    title:'Internet outage in Wien / Vienna', url:'https://' + host + '/status', extract:'Glasfaser-Störung', publishedAt:h.clock.now().toISOString(),
  })))
  h.deps.extensions.lookup = {checkAreaOutage:search, findTradespeople:async()=>[],findApplianceHelp:async()=>[]}
  const probe = vi.fn(async () => 'dns_failed' as const)
  h.deps.extensions.wifiProbe = probe
  const engine = createEngine(h.deps)
  await engine.start()
  const open = (reservationId: ReservationId) => engine.openCase({reservationId,language:'de',channel:'web'})
  const say = async (id: Awaited<ReturnType<typeof open>>, text: string) => engine.submit([{ actor:{kind:'guest',reservationId:engine.world().cases[id].reservationId},
    payload:{type:'guest.message_received',messageId:h.deps.ids.next('message'),caseId:id,text,mediaIds:[],via:'chat'} }])
  const other = await open(S06.berger)
  await say(other, 'Das WLAN funktioniert nicht.')
  const id = await open(S06.hoffmann)
  await say(id,'Das WLAN funktioniert nicht.')
  expect(engine.world().cases[id].selfHelp).toHaveLength(1)
  expect(engine.world().cases[id].ticketIds).toEqual([])
  expect(search).not.toHaveBeenCalled()
  await say(id,'Es funktioniert immer noch nicht.')
  const jobs = () => Object.values(engine.world().tickets).filter(t => t.caseIds.includes(id) && t.derivedFrom.workRuleId === WIFI_CHECK)
  expect(jobs()).toHaveLength(1)
  const job = jobs()[0]
  expect(job).toMatchObject({team:'central_ops',needsAccess:false,externalId:expect.any(String)})
  expect(job.brief.problem.join(' ')).toContain('1 in 24 Stunden')
  for (const host of ['provider-one.test','provider-two.test']) expect(job.brief.problem.join(' ')).toContain(host)
  expect(h.tickets.list().find(t => t.externalId === job.externalId)?.description).toContain('DNS-Test fehlgeschlagen')
  expect(search.mock.calls[0]).toEqual([{kind:'internet',city:expect.any(String),postalCode:expect.any(String)}])
  await say(id,'Es geht immer noch nicht.')
  await engine.tick()
  expect(probe).toHaveBeenCalledTimes(1)
  expect(jobs()).toHaveLength(1)
  await engine.submit([{actor:{kind:'system',component:'live-test'},payload:{type:'live.session_started',caseId:id,sessionId:'live-wifi-test'}}])
  await engine.completeLiveSession({caseRef:id,sessionId:'live-wifi-test',startedAt:h.clock.now().toISOString(),endedAt:h.clock.now().toISOString(),
    endReason:'complete',facts:[],selfHelp:[{stepId:'reconnect_device',worked:true,observation:'Green lights'}],
    transcript:[],summary:[],missingEvidence:[],stills:[],clips:[]})
  expect(jobs()[0].status).toBe('open')
  await say(id,'Jetzt funktioniert es wieder.')
  expect(engine.world().cases[id].status).toBe('resolved')
  expect(jobs()[0].status).toBe('closed')
})

it('only accepts fresh unit-bound probe readings', async () => {
  const unit = asId<import('@core/contracts').UnitId>('unit-1')
  const config = JSON.stringify({[unit]:{url:'https://probe.test/health',token:'private-unit-token-000000001'}})
  const reader = configuredWifiProbe(config,async (_url,opts) => Response.json({unitId:unit, challenge:new Headers(opts?.headers).get('x-measurement-id'), dns:false, https:true}))!
  expect(await reader(unit)).toBe('dns_failed')
  const stale = configuredWifiProbe(config,async () => Response.json({unitId:unit,challenge:'old',dns:true,https:true}))!
  expect(await stale(unit)).toBe('unreachable')
  expect(await reader(asId('other-unit'))).toBe('unconfigured')
})
