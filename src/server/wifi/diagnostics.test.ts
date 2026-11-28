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
  // A failed connection is a prior report even when the previous guest did not answer a repair question.
  await say(other, 'Ich komme nicht ins WLAN.')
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

it.each([
  ['de','Nein.',false], ['en','No!',false], ['de','Ja!',true], ['en','Yes.',true],
] as const)('applies the guest’s %s reconnect answer %s without asking for the same information again', async (language,answer,worked) => {
  const h = createHarness()
  Object.assign(h.deps.core,{decision:decisionApi,reconciler:reconcilerApi,visibility:visibilityApi})
  h.deps.extensions.wifiPublicReports = null
  const engine = createEngine(h.deps)
  await engine.start()
  try {
    const reservationId = S06.hoffmann
    const id = await engine.openCase({reservationId,language,channel:'web'})
    const say = (text:string) => engine.submit([{actor:{kind:'guest',reservationId},payload:{
      type:'guest.message_received',messageId:h.deps.ids.next('message'),caseId:id,text,mediaIds:[],via:'chat',
    }}])
    await say(language === 'de' ? 'Das WLAN funktioniert nicht.' : 'The Wi-Fi is not working.')
    if (language === 'en') {
      h.deps.models.perception.analyzeMedia = async () => ({verdict:'significant',sameRoom:null,findings:[],openPoints:[],
        suspectedManipulation:false,facts:[{key:'wifi.router_light',value:'all_normal',confidence:worked ? 0.91 : 0.4}]})
      const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFklEQVR4nGNkYPjPQApgIUn1qAYiAQCcCgEdQ89xQwAAAABJRU5ErkJggg==','base64')
      const uploaded = await engine.ingestGuestMedia({caseId:id,kind:'photo',declaredMime:'image/png',bytes,capturedLive:false})
      expect(uploaded.ok).toBe(true)
      expect(engine.world().cases[id].transcript.at(-1)?.text).toContain(worked ? 'visible indicators look normal' : 'can’t read the router lights clearly')
    }
    await say(answer)
    const c = engine.world().cases[id]
    expect(c.selfHelp).toMatchObject([{stepId:'reconnect_device',worked}])
    if (worked) {
      expect(c.status).toBe('resolved')
      expect(c.ticketIds).toHaveLength(0)
    } else {
      expect(c.ticketIds).toHaveLength(1)
      expect(engine.world().tickets[c.ticketIds[0]]).toMatchObject({team:'central_ops',derivedFrom:{workRuleId:WIFI_CHECK}})
    }
  } finally {await engine.stop()}
})

it('does not treat a short answer after a different question as a Wi-Fi repair outcome', async () => {
  const h = createHarness()
  Object.assign(h.deps.core,{decision:decisionApi,reconciler:reconcilerApi,visibility:visibilityApi})
  const engine = createEngine(h.deps)
  await engine.start()
  try {
    const reservationId = S06.hoffmann
    const id = await engine.openCase({reservationId,language:'de',channel:'web'})
    const say = (text:string) => engine.submit([{actor:{kind:'guest',reservationId},payload:{type:'guest.message_received',
      caseId:id,messageId:h.deps.ids.next('message'),text,mediaIds:[],via:'chat'}}])
    await say('Das WLAN funktioniert nicht.')
    await engine.submit([{actor:{kind:'agent',component:'decision'},payload:{type:'agent.message_sent',caseId:id,
      messageId:h.deps.ids.next('message'),kind:'question',text:'Möchtest du ein Bild zeigen?',relatesTo:{mediaPurpose:'device_error'}}}])
    await say('Ja.')
    const c = engine.world().cases[id]
    expect(c.selfHelp.at(-1)?.worked).toBeUndefined()
    expect(c.status).not.toBe('resolved')
    expect(c.ticketIds).toHaveLength(0)
  } finally {await engine.stop()}
})
