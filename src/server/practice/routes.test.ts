import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { createPilotApp } from '../pilot/app'
import { pilotStaffCookieAllowed } from '../pilot/login-transport'
import { openPilotStore } from '../pilot/store'

it('isolates training from the real desk and enforces staff, origin and replay boundaries',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'practice-pilot-')), store=openPilotStore(join(dir,'pilot.sqlite'))
  const passcode='practice-test-only'
  const origin='http://127.0.0.1:8801'
  const base={origin,store,mediaDir:join(dir,'media'),passcode}
  const {app}=createPilotApp({...base,localPractice:true})
  const headers={'content-type':'application/json','x-requested-with':'backoffice',origin}
  const data={scenario:'S05',answers:['How many players are there?']}
  const post=(path:string,body:unknown=data,extra:Record<string,string>={})=>app.request(origin+path,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)})
  try {
    expect((await post('/api/pilot/practice/turn')).status).toBe(401)
    expect((await post('/api/local-practice/turn',data,{origin:'https://other.invalid'})).status).toBe(403)
    expect((await post('/api/local-practice/turn',data,{'x-requested-with':''})).status).toBe(403)
    expect((await post('/api/local-practice/turn',{...data,scenario:'S01'})).status).toBe(400)
    expect((await post('/api/local-practice/turn',{...data,answers:Array(25).fill('hi')})).status).toBe(400)
    expect((await post('/api/local-practice/turn',{...data,reservationId:'another'})).status).toBe(400)
    const view=await (await post('/api/local-practice/turn')).json() as {line:string;turns:unknown[]}
    expect(view.line).toBe('party')
    expect(view.turns).toHaveLength(3)
    const login=await post('/api/pilot/login',{passcode})
    const cookie=login.headers.get('set-cookie')!.split(';')[0]
    expect((await post('/api/pilot/practice/turn',data,{cookie})).status).toBe(200)
    expect((await post('/api/pilot/practice/speech',{}, {cookie})).status).toBe(415)
    expect(Object.keys(store.engine.world().cases)).toEqual([])
    for (const config of [{...base},{...base,origin:'https://desk.example',localPractice:true}]) {
      const response=await createPilotApp(config).app.request(config.origin+'/api/local-practice/turn',{method:'POST',headers:{...headers,origin:config.origin},body:JSON.stringify(data)})
      expect(response.status).toBe(404)
    }
  } finally {store.close();rmSync(dir,{recursive:true,force:true})}
})


it('forwards the pilot staff cookie only for the two integrated practice operations',()=>{
  for (const route of ['/turn','/speech']) expect(pilotStaffCookieAllowed('/api/pilot/practice'+route)).toBe(true)
  for (const route of ['/api/local-practice/turn','/api/pilot/practice/extra','/api/pilot/g/test/practice']) expect(pilotStaffCookieAllowed(route)).toBe(false)
})
