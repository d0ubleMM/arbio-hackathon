import { generateKeyPairSync } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DEFAULT_PACK_DIR } from '../../../data/arbio/load'
import { loadPilotReference } from './reference'
import { createPilotVerifyProvider } from './verify-provider'

const time = Date.parse('2026-11-28T15:00:00Z')
const local = { origin: 'http://127.0.0.1:8801', bind: '127.0.0.1', external: false, now: () => new Date(time) }
const publicHost = { ...local, origin: 'https://pilot.example', bind:'0.0.0.0' }
const login = { VONAGE_API_KEY: 'test-id', VONAGE_API_SECRET: 'test-password' }
const reservation = loadPilotReference().reference.reservations.find(r => r.status === 'in_house')!
const send = { channel: 'sms' as const, locale: 'de', brand: 'Arbio' }
const testPhone = '+447700900019'

it('isolates the local handset and destroys codes after use, cancellation, failed attempts and expiry', async () => {
  let millis = time
  const p = createPilotVerifyProvider({ ...local, env: {}, now: () => new Date(millis) })!
  expect(p.mode).toBe('demo')
  const start = async () => (await p.verification.start({ ...send, toE164: p.recipient(reservation.id)! })).requestId
  const id = await start()
  const code = p.demoCodeFor!(id)!
  expect(code).toMatch(/^\d{6}$/)
  expect(p.demoCodeFor!('unrelated')).toBeUndefined()
  expect(await p.verification.check({ requestId: id, code })).toEqual({ok:true})
  expect(await p.verification.check({ requestId: id, code })).toEqual({ok:false, reason:'not_found'})
  const cancelled = await start()
  await p.verification.cancel(cancelled)
  expect(p.demoCodeFor!(cancelled)).toBeUndefined()
  const locked = await start()
  for (const reason of ['wrong_code', 'wrong_code', 'too_many_attempts']) {
    expect(await p.verification.check({ requestId: locked, code:'invalid' })).toEqual({ok:false,reason})
  }
  const expired = await start()
  millis += 300_000
  expect(await p.verification.check({requestId:expired,code:'000000'})).toEqual({ok:false,reason:'expired'})
  expect(p.demoCodeFor!(expired)).toBeUndefined()
  expect(createPilotVerifyProvider({...publicHost, env:{}})).toBeUndefined()
  expect(createPilotVerifyProvider({...local, shareOrigin:'https://guests.example', env:{}})).toBeUndefined()
  expect(createPilotVerifyProvider({...local, shareOrigin:'http://localhost:8787', env:{}})?.mode).toBe('demo')
  expect(createPilotVerifyProvider({...local, bind:'0.0.0.0', env:{}})).toBeUndefined()
  expect(createPilotVerifyProvider({...local, external:true, env:{}})).toBeUndefined()
  expect(createPilotVerifyProvider({...local, env:{PILOT_VERIFY_TEST_PHONE:testPhone}})).toBeUndefined()
})

it('uses only the explicitly routed test handset, supports Basic auth, and never exposes a live OTP', async () => {
  const http = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"request_id":"verify-id-001"}',{status:202}))
  const env = { ...login, PILOT_VERIFY_TEST_PHONE:testPhone }
  const p = createPilotVerifyProvider({...publicHost, env, fetch:http})!
  const all = loadPilotReference().reference.reservations
  const routed = all.filter(r=>p.recipient(r.id))
  expect(routed).toHaveLength(1)
  expect(p.testReservationId).toBe(routed[0].id)
  expect(routed[0].status).toBe('in_house')
  expect(Date.parse(routed[0].checkOut)).toBeGreaterThan(Date.parse('2026-11-29T16:00:00Z'))
  expect(p.demoCodeFor).toBeUndefined()
  await expect(p.verification.start({...send,toE164:'+447700900021'})).rejects.toThrow('unavailable')
  expect(http).not.toHaveBeenCalled()
  await p.verification.start({...send,toE164:p.recipient(routed[0].id)!})
  const [url, init] = http.mock.calls[0]
  expect(url).toBe('https://api.nexmo.com/v2/verify')
  expect(new Headers(init?.headers).get('Authorization')).toBe('Basic ' + Buffer.from('test-id:test-password').toString('base64'))
  expect(JSON.parse(String(init?.body)).workflow[0].to).toBe(testPhone.slice(1))
  expect(createPilotVerifyProvider({...local,env:{...env,PILOT_VERIFY_TEST_RESERVATION:'missing-stay'}})).toBeUndefined()
  for (const override of [{PILOT_VERIFY_TEST_PHONE:testPhone}, {PILOT_VERIFY_TEST_RESERVATION:routed[0].id},
    {PILOT_VERIFY_TEST_PHONE:testPhone, PILOT_VERIFY_TEST_RESERVATION:routed[0].id}]) {
    expect(createPilotVerifyProvider({...publicHost, external:true, env:{...login, ...override},fetch:http})).toBeUndefined()
  }
  expect(createPilotVerifyProvider({...local,env, now:()=>new Date('2030-01-01T00:00:00Z')})).toBeUndefined()
})

it('keeps verification unavailable when live credentials have no designated fixture handset', () => {
  const jwt = { VONAGE_APPLICATION_ID: 'test-app', VONAGE_PRIVATE_KEY_PATH: 'not-read.pem' }
  for (const env of [login, jwt, { VONAGE_API_KEY: 'partial' }, { VONAGE_API_SECRET: 'partial' }]) {
    expect(createPilotVerifyProvider({ ...local, env })).toBeUndefined()
  }
})

it('uses a registered number only from an external directory with a real connector, and supports application JWT', async () => {
  const dir = mkdtempSync(join(tmpdir(),'arbio-verify-'))
  try {
    const pack = join(dir,'pack')
    cpSync(DEFAULT_PACK_DIR,pack,{recursive:true})
    const env = { ...login, ARBIO_PACK_DIR:pack }
    const fixtureProvider = createPilotVerifyProvider({...local, env, external:true})!
    const fromFixture = loadPilotReference(pack).reference.reservations
    expect(fromFixture.some(r=>fixtureProvider.recipient(r.id))).toBe(false)
    const filename = join(pack,'reservations.json')
    const records = JSON.parse(readFileSync(filename,'utf8'))
    const row = records.find((r: {resourceId:string}) => r.resourceId === reservation.id)
    expect(row).toBeDefined()
    row.guest.phone = testPhone
    row.guest.reservationPagePhone = testPhone
    writeFileSync(filename, JSON.stringify(records))
    const key = join(dir,'test.key')
    const {privateKey} = generateKeyPairSync('rsa',{modulusLength:2048})
    writeFileSync(key,privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600})
    const jwtEnv = { ARBIO_PACK_DIR:pack,VONAGE_APPLICATION_ID:'test-application',VONAGE_PRIVATE_KEY_PATH:key }
    const http = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"request_id":"verify-jwt-id"}',{status:202}))
    const p = createPilotVerifyProvider({...publicHost, env:jwtEnv, external:true, fetch:http})!
    expect(p.testReservationId).toBeUndefined()
    expect(createPilotVerifyProvider({...publicHost, env:{...jwtEnv,PILOT_VERIFY_TEST_PHONE:testPhone},external:true})).toBeUndefined()
    const routed = fromFixture.find(r=>p.recipient(r.id)===testPhone)
    expect(routed).toBeDefined()
    await p.verification.start({...send,toE164:p.recipient(routed!.id)!})
    expect(new Headers(http.mock.calls[0][1]?.headers).get('Authorization')).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/)
    expect(createPilotVerifyProvider({...publicHost,env:jwtEnv,external:false})).toBeUndefined()
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
