import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createPilotApp, pilotOrigin } from './app'
import { openPilotStore } from './store'
import { createPilotCases } from './cases'
import { createDirectory } from '../directory'
import { createRedactor, createSecretResolver } from '../security'
import { loadPilotReference } from './reference'
import { asId, type CaseId, type StaffId } from '../../core/contracts/ids'
import { PILOT_DIRECT_COOKIE } from './login-transport'

const upstream = 'http://127.0.0.1:8801'
const outside = 'https://guests.example.test'
const forwarded = { 'x-forwarded-host': 'other.example.test', 'x-forwarded-proto': 'http', forwarded: 'host=other.example.test;proto=http' }

it('separates direct staff login and logout from the main cookie and migrates only verified old pilot grants', async () => {
  const store = openPilotStore(':memory:'), dir = mkdtempSync(join(tmpdir(),'pilot-cookie-'))
  try {
    const passcode='pilot-cookie-fixture', pilot = createPilotApp({store,origin:upstream,mediaDir:dir,passcode})
    const me = (cookie:string) => pilot.app.request(upstream+'/api/pilot/me',{headers:{cookie}})
    const write = (route:string,cookie:string,body:unknown) => pilot.app.request(upstream+'/api/pilot/'+route,{
      method:'POST',headers:{origin:upstream,cookie,'x-requested-with':'backoffice','content-type':'application/json'},body:JSON.stringify(body),
    })
    const main = 'arbio_staff=separate-main-browser-session'
    const unverified = await me(main)
    expect(await unverified.json()).toEqual({authenticated:false})
    expect(unverified.headers.has('set-cookie')).toBe(false)
    const login = await write('login',main,{passcode})
    const direct = login.headers.get('set-cookie')!.split(';')[0]
    expect(direct.startsWith(PILOT_DIRECT_COOKIE+'=')).toBe(true)
    expect(await (await me(main+'; '+direct)).json()).toEqual({authenticated:true})
    const logout = await write('logout',main+'; '+direct,{})
    expect(logout.status).toBe(204)
    expect(logout.headers.getSetCookie()).toEqual([expect.stringMatching(/^arbio_pilot_direct=;/),expect.stringMatching(/^arbio_pilot_legacy=;/)])
    expect(await (await me(main+'; '+direct)).json()).toEqual({authenticated:false})
    const old = store.tokens.issueStaffSession(asId<StaffId>('older-pilot-staff'))
    const legacy = 'arbio_staff='+old.sessionId
    const restored = await me(legacy)
    expect(await restored.json()).toEqual({authenticated:true})
    expect(restored.headers.get('set-cookie')).toContain('Expires='+new Date(old.expiresAt).toUTCString())
    const migrated = restored.headers.get('set-cookie')!.split(';')[0]
    expect(migrated).toMatch(/^arbio_pilot_legacy=/)
    expect(await (await me(main+'; '+migrated)).json()).toEqual({authenticated:true})
    const newer = (await write('login',legacy,{passcode})).headers.get('set-cookie')!.split(';')[0]
    const desk = async (cookie:string) => (await pilot.app.request(upstream+'/api/pilot/desk',{headers:{cookie}})).json() as Promise<{staffActor:string}>
    const newOwner = (await desk(newer)).staffActor
    expect(newOwner).not.toBe('older-pilot-staff')
    // Tab A's /me Set-Cookie arrives after tab B has logged in.
    expect((await desk(migrated+'; '+newer+'; '+legacy)).staffActor).toBe(newOwner)
    expect((await desk(legacy+'; '+newer+'; '+migrated)).staffActor).toBe(newOwner)
    await write('logout',newer+'; '+migrated+'; '+legacy,{})
    expect(await (await me(legacy)).json()).toEqual({authenticated:false})
  } finally { store.close(); rmSync(dir,{recursive:true,force:true}) }
})

it.each(['ask_guest','diagnose_wifi'] as const)('rechecks the guest grant before %s effects after assessment', async action => {
  const store = openPilotStore(':memory:')
  try {
    const { reference } = loadPilotReference(), directory = createDirectory(reference)
    const redactor = createRedactor({directory,secrets:createSecretResolver(reference.secrets)})
    const booking = reference.reservations[0], unit = directory.getUnit(booking.unitId)!
    const caseId = await store.openCase({reservationId:booking.id,unitId:booking.unitId,buildingId:unit.buildingId,language:'de'})
    const grant = store.tokens.issueGuestToken(booking.id)
    const checkAreaOutage = vi.fn(async () => [])
    const cases = createPilotCases(store,directory,redactor,{assess:async () => {
      store.tokens.revokeGuestToken(grant.token)
      return {kind:'wifi',source:'local',tone:'calm',escalation:null,action,reply:'Was fehlt?',staffTip:''}
    }},{lookup:{checkAreaOutage}})
    const seq = store.engine.world().seq
    const result = await cases.engine.submit([{actor:{kind:'guest',reservationId:booking.id},payload:{
      type:'guest.message_received',caseId,messageId:store.ids.next('message'),text:'Ich habe eine Frage.',via:'voice',mediaIds:[],
    }}], () => !!store.tokens.verifyGuestToken(grant.token))
    expect(result).toEqual([])
    expect(store.engine.world().seq).toBe(seq)
    expect(checkAreaOutage).not.toHaveBeenCalled()
  } finally { store.close() }
})

it.each([
  {shareBaseUrl:undefined,localPractice:false},
  {shareBaseUrl:undefined,localPractice:true},
  {shareBaseUrl:upstream,localPractice:true},
  {shareBaseUrl:outside,localPractice:true},
])('scopes guest and technician links, joins the staff call and gates guest cameras (shared $shareBaseUrl, practice $localPractice)', async ({shareBaseUrl,localPractice}) => {
  const store = openPilotStore(':memory:')
  const mediaDir = mkdtempSync(join(tmpdir(), 'pilot-integrated-'))
  try {
    const passcode = 'one-pilot-staff-password'
    const browserCamera = shareBaseUrl === 'https://guests.example.test'
    const provider = vi.fn(async () => ({close() {}, frame() {}, selectedFrame() {}, text() {}}))
    const pilot = createPilotApp({origin:upstream, shareBaseUrl, localPractice, store, mediaDir, passcode,
      guestWhatsAppNumber:'447700900100',realtime:{open:provider, ...(browserCamera && {screenFrame:async () => true})}})
    const call = (path: string, init: RequestInit = {}) => pilot.app.request(upstream + path, init)
    const json = (path: string, data: unknown, headers: Record<string,string> = {}) => call(path, {
      method:'POST', headers:{origin:upstream, 'content-type':'application/json', ...headers},body:JSON.stringify(data),
    })
    const login = await json('/api/pilot/login', {passcode}, {'x-requested-with':'backoffice'})
    expect(login.status).toBe(200)
    expect(login.headers.get('set-cookie')).not.toMatch(/; Secure/i)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const staff = {cookie, 'x-requested-with':'backoffice', ...forwarded}
    const desk = await (await call('/api/pilot/desk', {headers:staff})).json() as { reservations: {id:string}[] }
    const open = async (i: number) => {
      const r = await json('/api/pilot/cases', {reservationId:desk.reservations[i].id, language:'en'}, staff)
      expect(r.status).toBe(201)
      const {caseId, guestUrl} = await r.json() as {caseId:string;guestUrl:string}
      const link = new URL(guestUrl)
      expect(link.origin).toBe(shareBaseUrl ?? upstream)
      expect(link.pathname.startsWith(shareBaseUrl && shareBaseUrl !== upstream ? '/pilot/g/' : '/g/')).toBe(true)
      const token = link.pathname.split('/').at(-2)!
      expect(link.pathname.split('/').at(-1)).toBe(caseId)
      return {caseId, token, api:'/api/pilot/g/' + token + '/cases/' + caseId}
    }
    const guest = await open(0), other = await open(1)
    const oldGuest = guest.api.replace('/api/pilot/g/', '/api/g/')
    expect(await (await call(guest.api + '/pilot')).json()).toEqual(await (await call(oldGuest + '/pilot')).json())
    const staffCall = '/api/pilot/cases/' + guest.caseId + '/call'
    expect((await call(staffCall)).status).toBe(401)
    expect((await call(staffCall, {headers:staff})).status).toBe(200)
    expect((await json(staffCall + '/join', {}, {cookie})).status).toBe(403)
    expect((await json(staffCall + '/join', {}, staff)).status).toBe(400)
    expect((await call(guest.api + '/call')).status).toBe(200)
    for (const path of ['/pilot','/call','/messages/not-a-message/speech']) {
      expect((await call(guest.api.replace(guest.token,'unknown') + path, {headers:staff})).status).toBe(401)
      expect((await call(guest.api.replace(guest.caseId,other.caseId) + path, {headers:staff})).status).toBe(404)
    }
    expect((await json(guest.api + '/pilot/inspection/start', {}, {origin:outside})).status).toBe(403)
    const realtimeInput = {consent:true,key:randomUUID()}
    for (const path of [guest.api,oldGuest]) {
      for (const [suffix,body] of [['inspection/start',{}],['realtime/start',realtimeInput]] as const) {
        if (!browserCamera || suffix !== 'realtime/start') expect((await json(path+'/pilot/'+suffix,body)).status).toBe(403)
        expect((await json(path.replace(guest.caseId,other.caseId)+'/pilot/'+suffix,body)).status).toBe(404)
      }
    }
    expect(provider).not.toHaveBeenCalled()
    expect(store.engine.world().cases[asId<CaseId>(guest.caseId)].liveSession).toBeUndefined()
    const practice = guest.api.replace('/api/pilot/g/', '/api/local-practice/g/') + '/pilot/'
    const viewBefore = await (await call(guest.api + '/pilot')).json() as {cameraEntry: unknown}
    if (localPractice && !shareBaseUrl) {
      expect(viewBefore.cameraEntry).toEqual({kind:'practice'})
      const guided = await json(practice+'inspection/start',{})
      expect(guided.status).toBe(200)
      const {sessionId} = await guided.json() as {sessionId:string}
      expect((await json(oldGuest+'/pilot/inspection/start',{})).status).toBe(403)
      expect((await json(guest.api+'/pilot/inspection/finish',{sessionId,observation:'cancel',stillIds:[],askTeam:false})).status).toBe(204)
      const rt = await json(practice+'realtime/start',realtimeInput)
      expect(rt.status).toBe(200)
      const live = await rt.json() as {sessionId:string}
      expect(provider).toHaveBeenCalledOnce()
      expect((await json(guest.api+'/pilot/realtime/start',{consent:true,key:randomUUID()})).status).toBe(409)
      expect((await json(guest.api+'/pilot/realtime/end',{sessionId:live.sessionId})).status).toBe(204)
    } else {
      expect(viewBefore.cameraEntry).toEqual(browserCamera ? {kind:'browser'} : {kind:'whatsapp',url:'https://wa.me/447700900100'})
      expect((await json(practice+'inspection/start',{})).status).toBe(404)
      expect((await json(practice+'realtime/start',realtimeInput)).status).toBe(404)
      expect(provider).not.toHaveBeenCalled()
    }
    if (browserCamera) {
      const path = guest.api+'/pilot/realtime'
      expect((await json(path+'/start',realtimeInput,{origin:outside})).status).toBe(403)
      const start = await json(path+'/start',realtimeInput)
      expect(start.status).toBe(200)
      const session = await start.json() as {sessionId:string}
      expect((await json(path+'/end',{sessionId:session.sessionId})).status).toBe(204)
    }
    const audio = await json(guest.api+'/pilot/realtime/start',{...realtimeInput,key:randomUUID(),mode:'audio'})
    expect(audio.status).toBe(200)
    const audioSession = await audio.json() as {sessionId:string}
    expect((await json(guest.api+'/pilot/realtime/end',{sessionId:audioSession.sessionId})).status).toBe(204)
    // The actual media handler checks the format; these >32 KiB requests must bypass the staff JSON limit.
    expect((await call(guest.api + '/pilot/media', {method:'POST',headers:{origin:upstream,'content-type':'image/png'},body:new Uint8Array(40_000)})).status).toBe(415)
    expect((await json(guest.api + '/appointments/select', {})).status).toBe(400)
    expect((await json(guest.api + '/entry/confirm', {})).status).toBe(400)
    expect((await json(guest.api + '/call/turn', {key:randomUUID(), text:'The bed linen is dirty.'})).status).toBe(200)
    const view = await (await call(guest.api + '/pilot')).json() as {plan:{id:string;version:number};messages:{id:string;from:string}[]}
    const message = view.messages.findLast(m => m.from === 'assistant')!
    expect((await call(guest.api + '/messages/' + message.id + '/speech?format=wav')).status).toBe(503)
    expect((await json(guest.api + '/plan-confirm', {id:view.plan.id,version:view.plan.version})).status).toBe(200)
    await pilot.bridge.sync()
    const ticketId = Object.values(store.engine.world().tickets)[0].id
    const ride = await json('/api/pilot/cases/' + guest.caseId + '/jobs/' + ticketId + '/technician-link', {}, staff)
    expect(ride.status).toBe(201)
    const tech = new URL(((await ride.json()) as {technicianUrl:string}).technicianUrl)
    expect(tech.origin).toBe(shareBaseUrl ?? upstream)
    expect(tech.pathname).toMatch(/^\/t\/[A-Za-z0-9_-]+$/)
    expect((await call('/api' + tech.pathname)).status).toBe(200)
    expect((await call(guest.api + '/pilot',{headers:{host:'other.example.test',...forwarded}})).status).toBe(403)
  } finally {
    store.close()
    rmSync(mediaDir, {recursive:true,force:true})
  }
})

it('accepts only complete HTTPS or loopback HTTP origins for generated Pilot links', () => {
  for (const value of [outside, 'http://localhost:5173', 'http://[::1]:8787/']) {
    expect(pilotOrigin(value,'PILOT_SHARE_BASE_URL').origin).toBe(new URL(value).origin)
  }
  for (const value of ['ftp://localhost', 'http://example.test', 'https://user:secret@example.test', outside + '/pilot', outside + '?key=demo', outside + '#now', 'bad']) {
    expect(() => pilotOrigin(value, 'PILOT_SHARE_BASE_URL')).toThrow('PILOT_SHARE_BASE_URL')
  }
})
