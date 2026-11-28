import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { loadArbioPack } from '../../../data/arbio'
import { createPilotApp } from './app'
import { openPilotStore } from './store'

// One operational expectation for each guest message in the organizer's chronological timeline.
// Multi-reservation situations keep separate callers, staff sessions and histories.
const replies: Record<string, RegExp[]> = {
  S01: [/heating/, /accommodation/, /accommodation/],
  S02: [/enter at that hour/, /apartment door/, /phone battery/, /backup key/, /shower|building/],
  S03: [/replacement apartment/, /replacement apartment/, /replacement apartment/],
  S04: [/building management/, /building management/],
  S05: [/garage/, /cleaning partner/, /machine is out of order/, /machine is out of order/, /refund/, /door|entry/],
  S06: [/Reinigungstermin/, /Reinigungstermin/, /Melder/, /Melder/],
  S07: [/next booking/, /dates|desk/, /price/],
  S08: [/apartment assignment/, /apartment assignment/, /step out/],
  S09: [/provider status/, /provider status|connection/, /stable/, /refund/],
  S10: [/is the noise still going on/], S11: [/inspection/, /refund/, /storage/],
  S12: [/refund/, /refund/], S13: [/Hausordnung/], S14: [/seggiolone/, /quell’ora/],
}
const coachSchema = z.object({copilot: z.object({suggestion: z.string(), tip: z.string().min(12),
  sources: z.array(z.object({label: z.string(), value: z.string()})), heard: z.object({text:z.string(), speaker:z.literal('guest')})})})
const original = loadArbioPack()
const origin = 'http://127.0.0.1:8801'
describe.each(original.situations)('$id $title', scenario => {
  it('coaches the operator through each guest turn using that booking’s records', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arbio-desk-situation-'))
    let now = new Date(original.snapshotAt)
    const store = openPilotStore(join(dir, 'cases.sqlite'), {clock:{now:() => now}})
    try {
      const {app} = createPilotApp({origin, store, mediaDir: dir, passcode: 'scenario-desk-test'})
      const post = (path: string, body: unknown, cookie = '') => app.request(origin + path, {method:'POST',
        headers:{origin, 'content-type':'application/json', 'x-requested-with':'backoffice', cookie}, body:JSON.stringify(body)})
      const login = await post('/api/pilot/login', {passcode:'scenario-desk-test'})
      let staff = login.headers.get('set-cookie')!.split(';')[0]
      let otherStaff = (await post('/api/pilot/login', {passcode:'scenario-desk-test'})).headers.get('set-cookie')!.split(';')[0]
      const rooms = new Map<string, {caseId: string; guest: string; desk: string; callId: string}>()
      const turns = scenario.whatCanStillHappen.filter(e => e.kind === 'guest_message')
      expect(replies[scenario.id]).toHaveLength(turns.length)
      for (const [index,event] of turns.entries()) {
        now = new Date(event.at)
        const session = await app.request(origin + '/api/pilot/me', {headers:{cookie:staff}})
        if (!z.object({authenticated:z.boolean()}).parse(await session.json()).authenticated) {
          const signIn = () => post('/api/pilot/login', {passcode:'scenario-desk-test'})
          staff = (await signIn()).headers.get('set-cookie')!.split(';')[0]
          otherStaff = (await signIn()).headers.get('set-cookie')!.split(';')[0]
          for (const open of rooms.values()) {
            expect((await post(open.desk + '/join', {callId:open.callId}, staff)).status).toBe(200)
            const newLink = await post('/api/pilot/cases/' + open.caseId + '/invite', {}, staff)
            const invite = z.object({guestUrl:z.string()}).parse(await newLink.json())
            open.guest = '/api/pilot/g/' + new URL(invite.guestUrl).pathname.split('/')[2] + '/cases/' + open.caseId + '/call'
          }
        }
        const reservationId = event.refs.reservationResourceId!
        let room = rooms.get(reservationId)
        if (!room) {
          const language = ['S06','S13'].includes(scenario.id) ? 'de' : 'en'
          const start = await post('/api/pilot/cases', {reservationId, language}, staff)
          expect(start.status).toBe(201)
          const {caseId,guestUrl} = z.object({caseId:z.string(), guestUrl:z.string()}).parse(await start.json())
          const guest = '/api/pilot/g/' + new URL(guestUrl).pathname.split('/')[2] + '/cases/' + caseId + '/call'
          const desk = '/api/pilot/cases/' + caseId + '/call'
          const takeover = await post(guest + '/turn', {key:randomUUID(), text:'I want to speak to a person.'})
          const {callId} = z.object({phase:z.literal('waiting'), callId:z.string()}).parse(await takeover.json())
          expect((await post(desk + '/join',{callId}, staff)).status).toBe(200)
          expect((await post(desk + '/lookup',{callId,group:'calendar'}, otherStaff)).status).toBe(409)
          expect((await post(guest + '/lookup',{callId,group:'calendar'})).status).toBe(404)
          room = {desk, guest, callId, caseId}
          rooms.set(reservationId, room)
        }
        const text = event.text.replace(/^If [^:]+:\s*/i,'')
        const sent = await post(room.guest + '/turn', {key:randomUUID(), text, callId:room.callId})
        expect(await sent.json()).toEqual({phase:'staff', callId:room.callId, audio:{transcription:expect.any(Boolean), transport:'direct'}})
        const {copilot} = coachSchema.parse(await (await app.request(origin + room.desk, {headers:{cookie:staff}})).json())
        expect(copilot.suggestion, scenario.id + ' at ' + event.at + ', guest turn ' + (index+1)).toMatch(replies[scenario.id][index])
        expect(copilot.sources.length).toBeGreaterThan(0)
        if (scenario.id === 'S12') expect(copilot.sources).toContainEqual(expect.objectContaining({value:expect.stringMatching(/gesture after your stay/)}))
        if (scenario.id === 'S09' && index === 0) expect(copilot.sources).toContainEqual(expect.objectContaining({value:expect.stringMatching(/FRITZ/i)}))
      }
    } finally {store.close(); rmSync(dir, {recursive:true, force:true})}
  })
})
