import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { asId, type CaseId, type StaffId } from '../../core/contracts/ids'
import { createPilotApp } from './app'
import { pilotLoginAttestation } from './login-transport'
import { openPilotStore } from './store'

const dispose: (() => void)[] = []
afterEach(() => { while (dispose.length) dispose.pop()!() })
const local = 'http://127.0.0.1:8801'
const passcode = 'a-test-team-passcode'
const key = 'this-is-a-separate-test-proxy-key'
function fixture(origin = local) {
  const mediaDir = mkdtempSync(join(tmpdir(), 'pilot-session-'))
  let now = Date.now()
  const advance = (ms: number) => { now += ms }
  const store = openPilotStore(':memory:', {clock:{now:() => new Date(now)}})
  dispose.push(() => { store.close(); rmSync(mediaDir, { recursive:true, force:true }) })
  const legacy = store.tokens.issueStaffSession(asId<StaffId>('pilot-operator')).sessionId
  const { app } = createPilotApp({ store, origin, shareBaseUrl: 'https://guest.example', passcode, mediaDir, loginProxyKey: key })
  const post = (path: string, body: unknown, cookie = '') => app.request(origin + path, {
    method:'POST', headers: { origin, 'content-type':'application/json', 'x-requested-with':'backoffice', cookie },
    body:JSON.stringify(body),
  })
  const login = async () => {
    const response = await post('/api/pilot/login', { passcode })
    expect(response.status).toBe(200)
    return response.headers.get('set-cookie')!.split(';')[0]
  }
  return { store, app, legacy, post, login, advance }
}

it.each([
  { api:'/api/pilot/g/', text:'Können wir kurz telefonieren?' },
  { api:'/api/g/', text:'I would like to speak to a person.' },
])('delivers the first chat call request from $api to the desk exactly once', async ({api,text}) => {
  const { app, store, login, post } = fixture()
  const staff = await login()
  const desk = () => app.request(local + '/api/pilot/desk', { headers:{ cookie:staff } })
  const { reservations } = await (await desk()).json() as {reservations:{id:string}[]}
  const opened = await post('/api/pilot/cases', { reservationId:reservations[0].id, language:'de' }, staff)
  const { caseId,guestUrl } = await opened.json() as {caseId:CaseId;guestUrl:string}
  const guest = api + new URL(guestUrl).pathname.split('/').at(-2) + '/cases/' + caseId + '/call'
  const turn = {key:randomUUID(),text}
  const first = await post(guest + '/turn', turn)
  expect(first.status).toBe(200)
  const {callId,phase} = await first.json() as {callId:string;phase:string}
  expect(phase).toBe('waiting')
  expect(callId).toBeTruthy()
  expect(await (await post(guest + '/turn', turn)).json()).toMatchObject({callId,phase:'waiting'})
  const ledger = store.engine.eventsOfCase(caseId)
  const messages = ledger.filter(e => e.payload.type === 'guest.message_received')
  expect(messages.map(e => e.payload)).toEqual([expect.objectContaining({text,via:'chat'})])
  expect(ledger.filter(e => e.payload.type === 'human.requested')).toHaveLength(1)
  expect(ledger.filter(e => e.payload.type === 'case.handed_over')).toHaveLength(1)
  const waiting = await (await desk()).json() as {cases:{id:string;phase:string}[]}
  expect(waiting.cases).toContainEqual(expect.objectContaining({id:caseId,phase:'waiting'}))
  const joined = await post('/api/pilot/cases/' + caseId + '/call/join',{callId},staff)
  expect(await joined.json()).toMatchObject({callId,phase:'staff',ownsCall:true})
  expect(await (await app.request(local + guest)).json()).toMatchObject({callId,phase:'staff'})
  const staffCall = '/api/pilot/cases/' + caseId + '/call'
  const ended = await post(staffCall + '/return',{callId},staff)
  const {proposal} = await ended.json() as {proposal:{revision:string}}
  const review = await (await app.request(local + guest)).json()
  expect(review).toMatchObject({phase:'assistant',teamCallOnHold:true})
  expect(review).not.toHaveProperty('callId')
  const duringReview = await post(guest + '/turn',{key:randomUUID(),text:'Please call me back.'})
  expect(await duringReview.json()).toMatchObject({teamCallOnHold:true})
  expect(store.engine.eventsOfCase(caseId).filter(e => e.payload.type === 'case.handed_over')).toHaveLength(1)
  expect((await post(staffCall + '/decline',{callId,revision:proposal.revision},staff)).status).toBe(200)
  expect(await (await app.request(local + guest)).json()).not.toHaveProperty('teamCallOnHold')
  const redial = await post(guest + '/turn',{key:randomUUID(),text})
  const next = await redial.json() as {callId:string;phase:string}
  expect(next.phase).toBe('waiting')
  expect(next.callId).toBeTruthy()
  expect(next.callId).not.toBe(callId)
})

it('binds a call and its review to the winning staff session and permits an explicit claim after logout', async () => {
  const { app, store, legacy, login, post } = fixture()
  const [one, two] = await Promise.all([login(), login()])
  const actor = (cookie: string) => store.tokens.verifyStaffSession(cookie.split('=')[1])!.staffId
  expect(actor(one)).not.toBe(actor(two))
  expect(store.tokens.verifyStaffSession(legacy)).toBeUndefined()
  const desk = await (await app.request(local + '/api/pilot/desk', { headers:{ cookie:one } })).json() as {reservations:{id:string}[]}
  const {caseId,guestUrl} = await (await post('/api/pilot/cases', { reservationId:desk.reservations[0].id, language:'en' },one)).json() as {caseId:string,guestUrl:string}
  const guest = '/api/pilot/g/' + new URL(guestUrl).pathname.split('/').at(-2) + '/cases/' + caseId + '/call'
  const staff = '/api/pilot/cases/' + caseId + '/call'
  const { callId } = await (await post(guest + '/turn', {key:randomUUID(),text:'I want to speak to a human.'})).json() as {callId:string}
  const joins = await Promise.all([one,two].map(cookie => post(staff + '/join', {callId}, cookie)))
  expect(joins.map(r => r.status).sort()).toEqual([200,409])
  const [owner, other] = joins[0].ok ? [one, two] : [two, one]
  const view = async () => (await app.request(local + staff, {headers:{cookie:other}})).json()
  expect(await view()).toMatchObject({mayJoin:false,ownsCall:false})
  const contribute = (cookie: string) => post(staff+'/turn',{callId,key:randomUUID(),text:'Please send maintenance.'},cookie)
  expect((await contribute(other)).status).toBe(409)
  expect((await post(staff+'/return',{callId},other)).status).toBe(409)
  expect((await contribute(owner)).status).toBe(200)
  const end = await post(staff+'/return',{callId},owner)
  const { proposal } = await end.json() as {proposal:{revision:string,mayDecide:boolean}}
  expect(proposal.mayDecide).toBe(true)
  const decide = (revision:string,cookie:string) => post(staff+'/approve',{callId,revision},cookie)
  expect((await decide(proposal.revision,other)).status).toBe(409)
  expect((await post(staff+'/join',{callId},other)).status).toBe(409)
  await post('/api/pilot/logout',{},owner)
  expect(await view()).toMatchObject({proposal:{mayClaim:true,mayDecide:false}})
  const claim = await post(staff+'/join',{callId},other)
  expect(claim.status).toBe(200)
  const after = await claim.json() as {proposal:{revision:string}}
  expect(after.proposal.revision).not.toBe(proposal.revision)
  expect((await decide(proposal.revision,other)).status).toBe(409)
  expect((await decide(after.proposal.revision,other)).status).toBe(200)
  expect(Object.keys(store.engine.world().tickets)).toHaveLength(1)
  const created = store.engine.eventsOfCase(asId<CaseId>(caseId)).find(e => e.payload.type === 'ticket.created')
  expect(created?.actor).toEqual({kind:'system',component:'pilot-case-engine'})
})

it('allows explicit takeover after an abandoned call while heartbeats protect the active operator', async () => {
  const {app, login, post, advance} = fixture()
  const [one, two] = await Promise.all([login(), login()])
  const desk = await (await app.request(local+'/api/pilot/desk',{headers:{cookie:one}})).json() as {reservations:{id:string}[]}
  const opened = await (await post('/api/pilot/cases',{reservationId:desk.reservations[0].id,language:'en'},one)).json() as {caseId:string;guestUrl:string}
  const guest = '/api/pilot/g/'+new URL(opened.guestUrl).pathname.split('/').at(-2)+'/cases/'+opened.caseId+'/call'
  const staff = '/api/pilot/cases/'+opened.caseId+'/call'
  const {callId} = await (await post(guest+'/turn',{key:randomUUID(),text:'I want to speak to a human.'})).json() as {callId:string}
  expect((await post(staff+'/join',{callId},one)).status).toBe(200)
  async function claimable() {
    const desk = await (await app.request(local+'/api/pilot/desk',{headers:{cookie:two}})).json() as {cases:{id:string;claimable?:boolean}[]}
    return Boolean(desk.cases.find(item=>item.id===opened.caseId)?.claimable)
  }
  expect(await claimable()).toBe(false)
  advance(150000)
  expect((await app.request(local+staff,{headers:{cookie:one}})).status).toBe(200)
  advance(60000)
  expect((await post(staff+'/join',{callId},two)).status).toBe(409)
  advance(121000)
  expect(await claimable()).toBe(true)
  expect((await post(staff+'/join',{callId},two)).status).toBe(200)
  expect(await claimable()).toBe(false)
  expect((await post(staff+'/return',{callId},one)).status).toBe(409)
  expect((await post(staff+'/return',{callId},two)).status).toBe(200)
  advance(181000)
  expect(await claimable()).toBe(true)
  expect((await post(staff+'/join',{callId},one)).status).toBe(200)
  expect(await claimable()).toBe(false)
})

it('limits each directly connected or attested client independently and scopes Secure to the login transport', async () => {
  const { app } = fixture()
  const login = (peer: string, secret: string, attestation?: string) => app.request(local + '/api/pilot/login',{
    method:'POST', headers:{'content-type':'application/json','x-requested-with':'backoffice',
      ...(attestation ? {'x-arbio-login-peer':attestation} : {}) }, body:JSON.stringify({passcode:secret}),
  }, {incoming:{socket:{remoteAddress:peer}}})
  for (let i=0; i<10; i++) expect((await login('192.0.2.1','incorrect')).status).toBe(401)
  expect((await login('192.0.2.1',passcode)).status).toBe(429)
  expect((await login('192.0.2.2',passcode)).status).toBe(200)
  expect((await login('127.0.0.1',passcode,'unavailable')).status).toBe(503)
  const from = (ip: string) => pilotLoginAttestation(key, ip, true)!
  for (let i=0; i<10; i++) expect((await login('127.0.0.1','incorrect',from('192.0.2.3'))).status).toBe(401)
  expect((await login('127.0.0.1',passcode,from('192.0.2.3'))).status).toBe(429)
  const proxied = await login('127.0.0.1',passcode,from('192.0.2.4'))
  expect(proxied.status).toBe(200)
  expect(proxied.headers.get('set-cookie')).toMatch(/; Secure/i)
  expect((await login('192.0.2.2',passcode)).headers.get('set-cookie')).not.toMatch(/; Secure/i)
  const publicApp=fixture('https://pilot.example')
  expect((await publicApp.post('/api/pilot/login',{passcode})).headers.get('set-cookie')).toMatch(/; Secure/i)
})
