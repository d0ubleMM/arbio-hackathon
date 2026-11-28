import { createECDH, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { generateRequestDetails } from 'web-push'
import { expect, it, vi } from 'vitest'
import { createCrewPush, crewPushRecipients, crewPushSubscription } from './push'
import type { EventEnvelope, WorldState } from '@core/contracts'
import { body, createHarness, json } from '../http/test-support'

function subscription(id: string) {
  return {endpoint:'https://fcm.googleapis.com/fcm/send/' + id, keys:{
    p256dh:createECDH('prime256v1').generateKeys().toString('base64url'),auth:randomBytes(16).toString('base64url'),
  }}
}
function database(file = ':memory:') {
  const db = new DatabaseSync(file)
  db.exec("PRAGMA foreign_keys=ON;CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, partner TEXT NOT NULL, expiry INTEGER NOT NULL)")
  return db
}
const contact = 'https://push-subject.example'
it('signs and encrypts a generic update for the assigned, opted-in crew session only',async () => {
  const db = database(), at = 1000
  db.exec("INSERT INTO sessions VALUES('s1','worker1',999999),('s2','worker2',999999),('expired','worker1',999)")
  const send = vi.fn(async (...args:Parameters<typeof generateRequestDetails>) => {
    const request = generateRequestDetails(...args)
    expect(request.headers.Authorization).toMatch(/^vapid /)
    expect(request.headers['Content-Encoding']).toBe('aes128gcm')
    expect(request.body).toBeInstanceOf(Buffer)
    return true
  })
  const push = createCrewPush(db,contact,send,() => at), a = subscription('deviceA'), b = subscription('deviceB')
  try {
    expect(push.subscribe('s1',a)).toBe(true)
    expect(push.subscribe('s2',a)).toBe(false)
    expect(push.subscribe('s2',b)).toBe(true)
    expect(push.subscribe('expired',b)).toBe(false)
    push.unsubscribe('s2',a.endpoint)
    expect(push.enabled('s1',a.endpoint)).toBe(true)
    const empty = push.notify('not-opted-in','empty')
    await Promise.all([empty,push.notify('worker1','revision1')])
    await push.notify('worker1','revision1')
    expect(send.mock.calls).toHaveLength(1)
    expect(send.mock.calls[0][0].endpoint).toBe(a.endpoint)
    expect(send.mock.calls[0][1]).toBe('{}')
    push.unsubscribe('s1',a.endpoint)
    await push.notify('worker1','revision2')
    expect(send.mock.calls).toHaveLength(1)
    db.exec("DELETE FROM sessions WHERE hash='s2'")
    expect(push.enabled('s2',b.endpoint)).toBe(false)
  } finally { db.close() }
})

it('retains the VAPID key and retries temporary failure on restart; terminal expiration removes only the old subscription',async () => {
  const dir = mkdtempSync(join(tmpdir(),'arbio-crew-push-'))
  const file = join(dir,'jobs.sqlite'), sub = subscription('device')
  let db = database(file), now = Date.now()
  db.prepare("INSERT INTO sessions VALUES('s1','worker',?)").run(now+500_000)
  const send = vi.fn(async () => {}).mockRejectedValueOnce({statusCode:503})
  try {
    let push = createCrewPush(db,contact,send,() => now)
    push.subscribe('s1',sub)
    const key = push.publicKey
    await push.notify('worker','r1')
    expect(send).toHaveBeenCalledTimes(1)
    db.close();db=database(file)
    push = createCrewPush(db,contact,send,() => now)
    expect(push.publicKey).toBe(key)
    await push.flush()
    expect(send).toHaveBeenCalledTimes(1)
    now += 10_000
    await push.flush()
    expect(send).toHaveBeenCalledTimes(2)
    send.mockRejectedValueOnce({statusCode:410})
    await push.notify('worker','r2')
    expect(push.enabled('s1',sub.endpoint)).toBe(false)
  } finally {db.close();rmSync(dir,{recursive:true,force:true})}
})

it('validates operator-supported public push providers, endpoint form, and actual browser encryption keys', () => {
  const sub = subscription('ok')
  for(const endpoint of ['https://updates.push.services.mozilla.com/wpush/v2/id','https://web.push.apple.com/opaque','https://wns2-db5p.notify.windows.com/w/?token=opaque'])
    expect(crewPushSubscription.safeParse({...sub,endpoint}).success).toBe(true)
  for(const endpoint of ['https://arbitrary.example/path','http://fcm.googleapis.com/fcm/send/id','https://127.0.0.1/job',
    'https://fcm.googleapis.com:9443/fcm/send/x','https://fcm.googleapis.com/other','https://user@web.push.apple.com/device'])
    expect(crewPushSubscription.safeParse({...sub,endpoint}).success).toBe(false)
  expect(crewPushSubscription.safeParse({...sub,keys:{...sub.keys,p256dh:Buffer.alloc(65,1).toString('base64url')}}).success).toBe(false)
})

it('notifies the requested partner when an availability enquiry reaches their inbox before assignment', () => {
  const world = (purpose?: string, ticketId = 'job') => ({tickets:{job:{id:'job',caseIds:['case']}},effects:{e:{status:'delivered',request:{
    purpose,channel:'web',content:{kind:'text',text:'Availability?'},to:{kind:'contractor',contractorId:'partner'},relatesTo:{ticketId},
  }}}}) as unknown as WorldState
  const batch = (type: string) => [{id:'revision',payload:{type,effectId:'e'}}] as unknown as EventEnvelope[]
  const select = crewPushRecipients(world(),() => false)
  expect([...select(batch('outbound.requested'),world('availability_enquiry'))]).toEqual([])
  expect([...select(batch('outbound.failed'),world('availability_enquiry'))]).toEqual([])
  expect([...select(batch('outbound.delivered'),world())]).toEqual([])
  expect([...select(batch('outbound.delivered'),world('availability_enquiry','missing'))]).toEqual([])
  expect([...select(batch('outbound.delivered'),world('availability_enquiry'))]).toEqual([['partner','revision']])
})

it('refreshes both crew queues when a job is reassigned and removes a closed job from the previous owner', () => {
  const state = (contractorId:string,status:string) => ({tickets:{job:{id:'job',contractorId,status}}}) as unknown as WorldState
  const event = (type:string,id:string) => ([{id,payload:{type,ticketId:'job'}}]) as unknown as EventEnvelope[]
  const select = crewPushRecipients(state('first','accepted'),status=>['accepted','dispatched','scheduled'].includes(status))
  expect([...select(event('ticket.dispatched','r1'),state('next','dispatched'))]).toEqual([['first','r1'],['next','r1']])
  expect([...select(event('ticket.scheduled','r2'),state('next','scheduled'))]).toEqual([['next','r2']])
  expect([...select(event('ticket.closed','r3'),state('next','closed'))]).toEqual([['next','r3']])
  expect([...select(event('ticket.updated','r4'),state('next','closed'))]).toEqual([])
  expect([...select(event('ticket.reopened','r5'),state('next','open'))]).toEqual([])
})

it('mounts authenticated opt-in, status, opt-out and logout on the crew portal', async () => {
  const dir = mkdtempSync(join(tmpdir(),'arbio-crew-http-'))
  const harness = createHarness({env:{DATA_DIR:dir}})
  const {app,engine} = harness
  const listeners = engine.listenerCount()
  const sub = subscription('opt-in')
  const endpoint = {endpoint:sub.endpoint}
  const requested = {'x-requested-with':'crew'}
  try {
    const staff = {cookie:await harness.staffCookie(),'x-requested-with':'backoffice'}
    const people = await body<{id:string}[]>(await app.fetch(json('GET','/api/staff/crew',undefined,staff)))
    const invite = await body<{code:string;role:string}>(await app.fetch(json('POST','/api/staff/crew/'+people[0].id+'/invite',{},staff)))
    const login = await app.fetch(json('POST','/api/crew/login',invite,requested))
    expect(login.status).toBe(200)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const headers = {cookie,...requested}
    const push = '/api/crew/push'
    expect((await app.fetch(json('POST',push,sub,{cookie}))).status).toBe(403)
    expect((await app.fetch(json('POST',push,sub,requested))).status).toBe(401)
    expect(await body(await app.fetch(json('POST',push+'/status',endpoint,headers)))).toEqual({enabled:false})
    expect((await app.fetch(json('POST',push,sub,headers))).status).toBe(200)
    expect(engine.listenerCount()).toBe(listeners+1)
    expect(await body(await app.fetch(json('POST',push+'/status',endpoint,headers)))).toEqual({enabled:true})
    expect((await app.fetch(json('DELETE',push,endpoint,headers))).status).toBe(200)
    expect(engine.listenerCount()).toBe(listeners)
    expect(await body(await app.fetch(json('POST',push+'/status',endpoint,headers)))).toEqual({enabled:false})
    expect((await app.fetch(json('POST',push,sub,headers))).status).toBe(200)
    expect((await app.fetch(json('POST','/api/crew/logout',{},headers))).status).toBe(200)
    expect(engine.listenerCount()).toBe(listeners)
    expect((await app.fetch(json('POST',push+'/status',endpoint,headers))).status).toBe(401)
  } finally {rmSync(dir,{recursive:true,force:true})}
})
