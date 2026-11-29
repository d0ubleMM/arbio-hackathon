import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { reportsWifiFault } from '../../core/wifi'
import { createPilotApp } from './app'
import { openPilotStore } from './store'
import { routerPhotoReader } from './router-photo'
import { asId, type MediaAnalysis, type MediaInput, type WifiMeasurement } from '@core/contracts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAIAAAB/FOjAAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAFklEQVR4nGNkYPjPQApgIUn1qAYiAQCcCgEdQ89xQwAAAABJRU5ErkJggg==','base64')
it('receives an optional router photo, mirrors one remote ticket, updates the reading and accepts the guest’s recovery button', async () => {
  const mediaDir = mkdtempSync(join(tmpdir(),'arbio-wifi-'))
  let now = Date.parse('2026-11-28T10:00:00Z')
  const store = openPilotStore(':memory:',{clock:{now:() => new Date(now)}})
  const origin = 'http://127.0.0.1:8801'
  const connector = {name:'test-wifi-connector',create:vi.fn(async()=>({externalId:'NET-1'})), update:vi.fn(async()=>{}), close:vi.fn(async()=>{}),comment:vi.fn(async()=>{})}
  const readRouterPhoto = vi.fn(async (_photo:MediaInput, _language:string) => 'Die Internetanzeige scheint rot.')
  const probe = vi.fn(async ():Promise<WifiMeasurement> => 'dns_failed')
  const pilot = createPilotApp({origin,store,mediaDir,passcode:'wifi-test-passcode',readRouterPhoto,wifi:{probe},external:{connector,webhookToken:'test-independent-ticket-webhook-00001'}})
  const post = (path:string, body:unknown, headers: Record<string,string>={}) => pilot.app.request(origin+path,{method:'POST',headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(body)})
  try {
    const login = await post('/api/pilot/login',{passcode:'wifi-test-passcode'},{'x-requested-with':'backoffice'})
    const staff = {cookie:login.headers.get('set-cookie')!.split(';')[0], 'x-requested-with':'backoffice'}
    const desk = await (await pilot.app.request(origin+'/api/pilot/desk',{headers:staff})).json() as {reservations:{id:string}[]}
    const first = await (await post('/api/pilot/cases',{reservationId:desk.reservations[0].id,language:'de'},staff)).json() as {caseId:string;guestUrl:string}
    const base = '/api/pilot/g/'+new URL(first.guestUrl).pathname.split('/').at(-2)+'/cases/'+first.caseId
    const say = (text:string) => post(base+'/call/turn',{key:randomUUID(),text})
    expect((await say('Das WLAN funktioniert nicht.')).status).toBe(200)
    const view = async () => await (await pilot.app.request(origin+base+'/pilot')).json() as {tasks:unknown[];messages:{text:string}[];canConfirmResolution:boolean;status:string}
    expect((await view()).tasks).toHaveLength(0)
    expect((await view()).messages.at(-1)?.text).toContain('Öffne eine Webseite')
    expect(probe).not.toHaveBeenCalled()
    const photo = await pilot.app.request(origin+base+'/pilot/media',{method:'POST',headers:{origin,'content-type':'image/png','x-arbio-read-router':'1'},body:png})
    expect(photo.status).toBe(201)
    expect((await view()).messages.at(-1)?.text).toBe('Die Internetanzeige scheint rot.')
    expect(readRouterPhoto).toHaveBeenCalledTimes(1)
    expect((await say('Es funktioniert immer noch nicht.')).status).toBe(200)
    await pilot.bridge.sync()
    expect(connector.create).toHaveBeenCalledTimes(1)
    expect(connector.create).toHaveBeenCalledWith(expect.objectContaining({team:'central_ops',description:expect.stringContaining('DNS-Test fehlgeschlagen')}),expect.anything())
    expect((await view()).tasks).toHaveLength(1)
    expect((await post(base+'/resolution',{worked:false})).status).toBe(200)
    expect((await view()).tasks).toHaveLength(1)
    now += 31 * 60_000
    probe.mockResolvedValue('online')
    await pilot.refreshWifi()
    await pilot.bridge.sync()
    expect(connector.update.mock.calls).toEqual(expect.arrayContaining([['NET-1',expect.objectContaining({description:expect.stringContaining('DNS und HTTPS erreichbar')}),expect.anything()]]))
    const agentDone = async (revision:number) => {
      const result = await post('/api/pilot/integrations/jobs',{externalId:'NET-1',receiptId:'done-' + revision,revision,status:'done'},
        {authorization:'Bearer test-independent-ticket-webhook-00001'})
      expect(await result.json()).toEqual({result:'applied'})
    }
    const remote = () => Object.values(store.engine.world().tickets)[0]
    await agentDone(1)
    expect(remote().status).toBe('done_unconfirmed')
    expect((await post(base+'/resolution',{worked:false})).status).toBe(200)
    await pilot.bridge.sync()
    expect(remote().status).toBe('open')
    expect(connector.update).toHaveBeenCalledWith('NET-1',{status:'open'},expect.anything())
    await agentDone(2)
    expect((await say('Es funktioniert immer noch nicht.')).status).toBe(200)
    expect(remote().status).toBe('open')
    expect((await view()).canConfirmResolution).toBe(true)
    expect((await post(base+'/resolution',{worked:true})).status).toBe(200)
    await pilot.bridge.sync()
    expect((await view()).status).toBe('resolved')
    expect(connector.close).toHaveBeenCalledTimes(1)
    expect((await say('Das WLAN funktioniert wieder nicht.')).status).toBe(200)
    expect((await view()).messages.at(-1)?.text).toContain('Öffne eine Webseite')
    expect(Object.values(store.engine.world().tickets).filter(job => job.status !== 'closed')).toHaveLength(0)
    expect((await say('Nein')).status).toBe(200)
    expect(Object.values(store.engine.world().tickets).filter(job => job.status !== 'closed')).toHaveLength(1)
  } finally { store.close(); rmSync(mediaDir,{recursive:true,force:true}) }
})

it('explains only a supported visible light and withholds an uncertain visual inference',async()=>{
  const base:MediaAnalysis = {verdict:'significant',sameRoom:null,findings:[],openPoints:[],suspectedManipulation:false,
    facts:[{key:'wifi.router_light',value:'internet_light_red',confidence:0.91}]}
  const analyzeMedia = vi.fn(async()=>base).mockResolvedValueOnce(base).mockResolvedValueOnce({...base,verdict:'unclear'})
  const read = routerPhotoReader({analyzeMedia})
  const image: MediaInput = {mediaId:asId('photo-test'),mime:'image/png',bytes:png}
  expect(await read(image,'de')).toContain('rot oder blinkend')
  expect(await read(image,'de')).toContain('nicht sicher beurteilen')
  analyzeMedia.mockRejectedValueOnce(Error('Provider unavailable'))
  expect(await read(image,'de')).toContain('Bildauswertung ist gerade nicht erreichbar')
  analyzeMedia.mockRejectedValueOnce(Error('Provider unavailable'))
  await expect(read(image, 'de', { retryOnUnavailable: true })).rejects.toThrow('Provider unavailable')
})

it('recognizes a renewed outage and distinguishes it from restored service', () => {
  for (const wording of ['geht wieder nicht', 'funktioniert schon wieder nicht', 'funktioniert immer noch nicht'])
    expect(reportsWifiFault('Das WLAN ' + wording)).toBe(true)
  expect(reportsWifiFault('Das WLAN funktioniert wieder.')).toBe(false)
})

it('lets staff work the built-in ticket, keeps it after restart and returns a failed repair to the same queue', async () => {
  const dir = mkdtempSync(join(tmpdir(),'arbio-local-job-'))
  const origin = 'http://127.0.0.1:8801', passcode = 'local-wifi-operator-test'
  let store = openPilotStore(join(dir,'cases.sqlite'))
  const app = () => createPilotApp({origin,store,passcode,mediaDir:dir})
  let pilot = app()
  const post = (path:string,body:unknown,headers:Record<string,string>={}) => pilot.app.request(origin+path,{method:'POST',
    headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(body)})
  try {
    const login = await post('/api/pilot/login',{passcode},{'x-requested-with':'backoffice'})
    const staff = {cookie:login.headers.get('set-cookie')!.split(';')[0],'x-requested-with':'backoffice'}
    const desk = await (await pilot.app.request(origin+'/api/pilot/desk',{headers:staff})).json() as {reservations:{id:string}[]}
    const room = await (await post('/api/pilot/cases',{reservationId:desk.reservations[0].id,language:'de'},staff)).json() as {caseId:string;guestUrl:string}
    const staffCase = '/api/pilot/cases/'+room.caseId
    const guest = '/api/pilot/g/'+new URL(room.guestUrl).pathname.split('/').at(-2)+'/cases/'+room.caseId
    const say = (text:string) => post(guest+'/call/turn',{key:randomUUID(),text})
    await say('Das WLAN funktioniert nicht.')
    await say('Nein')
    await pilot.bridge.sync()
    const job = async () => (await (await pilot.app.request(origin+staffCase,{headers:staff})).json() as
      {jobs:{id:string;status:string;ticketSource:string;wifiRevision:number;wifiAcceptedBy?:string;externalId?:string}[]}).jobs[0]
    const first = await job()
    expect(first).toMatchObject({status:'open',ticketSource:'internal'})
    expect(first.externalId).toBeUndefined()
    const path = staffCase+'/jobs/'+first.id+'/wifi-status'
    const accept = {action:'accept',revision:first.wifiRevision}
    const auth = {...staff,'idempotency-key':randomUUID()}
    expect((await post(path,accept)).status).not.toBe(200)
    expect((await post(path,accept,auth)).status).toBe(200)
    expect((await post(path,accept,auth)).status).toBe(200)
    store.close()
    store = openPilotStore(join(dir,'cases.sqlite'))
    pilot = app()
    const accepted = await job()
    expect(accepted).toMatchObject({id:first.id,status:'accepted',wifiAcceptedBy:expect.any(String)})
    const done = {action:'done',revision:accepted.wifiRevision}
    expect((await post(path,done,{...staff,'idempotency-key':randomUUID()})).status).toBe(200)
    expect((await job()).status).toBe('done_unconfirmed')
    await say('Es funktioniert immer noch nicht.')
    expect(await job()).toMatchObject({id:first.id,status:'open'})
    expect((await post(path,done,{...staff,'idempotency-key':randomUUID()})).status).toBe(409)
    await say('Jetzt funktioniert es wieder.')
    expect((await job()).status).toBe('closed')
  } finally {store.close();rmSync(dir,{force:true,recursive:true})}
})
