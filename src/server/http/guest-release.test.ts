import { it, expect } from 'vitest'
import { asId, type CaseId, type ReservationId, type SecretName } from '@core/contracts'
import { createHarness, json } from './test-support'

it('releases a checked code only to the browser and booking that passed the access check', async () => {
  const h = createHarness()
  h.deps.secrets = {resolve:()=>'fictional-value'}
  const reservationId = asId<ReservationId>('r_now')
  const caseId = await h.engine.openCase({reservationId,channel:'web'})
  const other = await h.engine.openCase({reservationId,channel:'web'})
  const token = h.guestToken(reservationId)
  const actor = {kind:'agent',component:'effects'} as const
  const base = (id:CaseId) => '/api/g/'+token+'/cases/'+id
  async function publish(name:SecretName, id=caseId) {
    const effectId = h.deps.ids.next('effect')
    await h.engine.submit([{actor,payload:{type:'outbound.requested',effectId,channel:'web',relatesTo:{caseId:id},to:{kind:'guest',reservationId},
      content:{kind:'secret',template:name==='wifi_password'?'wifi':'access_code',secret:{name,unitId:h.engine.world().cases[id].unitId,reservationId}}}},
      {actor,payload:{type:'outbound.delivered',effectId,providerMessageId:'page:'+effectId}}])
    return base(id)+'/releases/'+effectId
  }
  const release = await publish('lockbox_code')
  const protectedPost = (path:string,cookie='') => h.app.fetch(json('POST',path,{},{'x-requested-with':'guest',cookie}))
  expect((await protectedPost(release)).status).toBe(403)
  expect((await protectedPost(await publish('wifi_password'))).status).toBe(200)
  const check = (purpose:string) => h.app.fetch(json('POST',base(caseId)+'/verification/check',{purpose,code:'123456'}))
  expect((await check('entry_consent')).headers.get('Set-Cookie')).toBeNull()
  const response = await check('reveal_access_secret')
  const cookie = response.headers.get('Set-Cookie')!.split(';')[0]!
  const mine = await protectedPost(release,cookie)
  expect(mine.status).toBe(200)
  expect(mine.headers.get('Cache-Control')).toContain('no-store')
  expect(await mine.json()).toEqual({value:'fictional-value'})
  expect((await protectedPost(await publish('door_code',other),cookie)).status).toBe(403)
  expect((await protectedPost(await publish('backup_code'),cookie)).status).toBe(404)
  expect(JSON.stringify(h.engine.events)).not.toContain('fictional-value')
})
