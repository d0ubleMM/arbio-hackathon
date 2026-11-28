import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { asId, type CaseId } from '../../core/contracts/ids'
import { createVonageVerification, VERIFY_ENDPOINT } from '../../adapters/vonage/verification'
import { fakeFetch, jsonResponse, keyReader, recordingLogger, testConfig } from '../../adapters/vonage/testing'
import { createPilotApp } from './app'
import { openPilotStore } from './store'
import type { PilotTicketConnector } from './ticket-connector'

const origin = 'http://127.0.0.1:8801'
const windows = [
  { from: '2026-11-29T13:00:00.000Z', to: '2026-11-29T13:30:00.000Z' },
  { from: '2026-11-29T16:00:00.000Z', to: '2026-11-29T16:30:00.000Z' },
]
const appointmentDetails = z.object({
  appointments: z.array(z.object({
    ticketId: z.string(), offerId: z.string(), status: z.string(), selectedSlotId: z.string().optional(),
    slots: z.array(z.object({ id: z.string(), from: z.string(), to: z.string(), recommended: z.boolean(), conflict: z.boolean() })),
  })),
  entryConsents: z.array(z.object({ ticketId: z.string(), visitId: z.string(), status: z.string(), mode: z.string() })),
})

it.each([
  { ackLost: false, scenario: 'an immediate booking acknowledgement and an explicit revocation' },
  { ackLost: true, scenario: 'a lost booking acknowledgement and withdrawal by a replacement offer' },
])('negotiates a visit and verifies access with $scenario', async ({ ackLost }) => {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-visit-flow-'))
  let now = Date.parse('2026-11-28T19:00:00Z')
  const store = openPilotStore(join(dir, 'cases.sqlite'), { clock: { now: () => new Date(now) } })
  const externalId = 'test-partner-work-1'
  const providerId = '90fde051-0121-40c7-9dbc-c56523b67360'
  const samplePhone = '+12025550179'
  const pin = '483615'
  const providerHttp = fakeFetch(call => {
    if (call.url === VERIFY_ENDPOINT) return jsonResponse(202, {request_id: providerId})
    if (call.url === VERIFY_ENDPOINT + '/' + providerId && JSON.stringify(call.body) === JSON.stringify({code:pin})) {
      return jsonResponse(200, {request_id:providerId, status:'completed'})
    }
    return jsonResponse(400, { type:'https://developer.vonage.com/en/api-errors/verify-v2#invalid-code' })
  })
  const logger = recordingLogger()
  const verification = createVonageVerification(testConfig(), { logger }, {
    now: () => new Date(now), fetch: providerHttp.fetch, readPrivateKey: keyReader().read,
  })
  const partnerCommands = new Map<string, Parameters<PilotTicketConnector['update']>[1]>()
  const connector = {
    name: 'test-work-plan',
    create: vi.fn(async () => ({ externalId })),
    update: vi.fn<PilotTicketConnector['update']>(async (_id, patch, { idempotencyKey }) => {
      const existing = partnerCommands.get(idempotencyKey)
      if (existing) { expect(patch).toEqual(existing); return }
      partnerCommands.set(idempotencyKey, patch)
      if (ackLost && partnerCommands.size === 1) throw new Error('Acknowledgement lost after partner persisted booking')
    }),
    close: vi.fn(async () => {}),
  }
  const webhookToken = 'test-partner-secret-for-webhooks'
  const partner = { authorization: 'Bearer ' + webhookToken }
  try {
    const pilot = createPilotApp({ origin, store, mediaDir: join(dir, 'media'), passcode:'local-test-operator',
      external:{connector,webhookToken}, verifyProvider:{mode:'vonage', verification, recipient:()=>samplePhone} })
    const get = (path: string, headers: Record<string,string> = {}) => pilot.app.request(origin + path, {headers})
    const post = (path: string, body: unknown, headers: Record<string,string> = {}) => pilot.app.request(origin + path, {
      method:'POST', headers: {origin, 'content-type':'application/json', ...headers}, body:JSON.stringify(body),
    })
    async function json(r: Response | Promise<Response>): Promise<unknown> {
      const result = await r
      expect(result.ok, result.url + ' HTTP ' + result.status).toBe(true)
      return result.status === 204 ? undefined : result.json()
    }
    const login = await post('/api/pilot/login', {passcode:'local-test-operator'}, {'x-requested-with':'backoffice'})
    expect(login.status).toBe(200)
    const staff = { cookie:login.headers.get('set-cookie')!.split(';')[0], 'x-requested-with':'backoffice' }
    const booking = pilot.reference.reservations.find(r => r.status === 'in_house' && Date.parse(r.checkIn) <= now &&
      r.checkOut > windows[1].to)
    expect(booking).toBeDefined()
    const opened = z.object({caseId:z.string(),guestUrl:z.string()}).parse(await json(post('/api/pilot/cases',
      {reservationId:booking!.id,language:'de'},staff)))
    const guest = '/api/g/' + new URL(opened.guestUrl).pathname.split('/')[2] + '/cases/' + opened.caseId
    const staffCase = '/api/pilot/cases/' + opened.caseId
    const deskCall = '/api/staff/cases/' + opened.caseId + '/call'
    const guestView = async () => appointmentDetails.parse(await json(get(guest + '/pilot')))
    const staffView = async () => appointmentDetails.parse(await json(get(staffCase,staff)))
    const externalJobs = '/api/pilot/integrations/jobs'
    const offer = (receiptId:string, ranges:typeof windows) => json(post(externalJobs,
      {externalId,receiptId,status:'offered',windows:ranges},partner))
    const query = externalJobs + '/' + externalId + '/entry-consent'

    const {callId} = z.object({callId:z.string(),phase:z.literal('waiting')}).parse(await json(post(guest+'/call/turn',
      {key:randomUUID(),text:'Der Wasserhahn tropft. Ich bin extrem sauer.'})))
    await json(post(deskCall+'/join',{callId},staff))
    await json(post(guest+'/call/turn',{callId,key:randomUUID(),text:'Morgen bin ich erst ab 16 Uhr wieder da.'}))
    await json(post(deskCall+'/turn',{callId,key:randomUUID(),text:'Bitte rufe die Haustechnik an.'},staff))
    const plan = z.object({proposal:z.object({revision:z.string(),status:z.literal('review')})})
      .parse(await json(post(deskCall+'/return',{callId},staff)))
    await pilot.bridge.sync()
    expect(connector.create).not.toHaveBeenCalled()
    await json(post(deskCall+'/approve',{callId,revision:plan.proposal.revision},staff))
    await pilot.bridge.sync()
    expect(connector.create).toHaveBeenCalledOnce()
    expect(await offer('offer-first',windows)).toEqual({result:'applied'})
    expect(await offer('offer-first',windows)).toEqual({result:'duplicate'})

    const awaiting = await guestView()
    expect(awaiting.entryConsents).toEqual([])
    const offerView = awaiting.appointments[0]
    expect(offerView.slots.map(s => [s.conflict,s.recommended])).toEqual([[true,false],[false,true]])
    const selection = {ticketId:offerView.ticketId,offerId:offerView.offerId,slotId:offerView.slots[1].id}
    expect((await post(guest+'/appointments/select',{...selection,slotId:offerView.slots[0].id})).status).toBe(409)
    await json(post(guest+'/appointments/select',selection))
    if (ackLost) {
      const waitingForAck = await guestView()
      expect(waitingForAck.appointments[0]).toMatchObject({status:'booking',selectedSlotId:selection.slotId})
      expect(waitingForAck.entryConsents).toEqual([])
      expect((await staffView()).appointments).toEqual(waitingForAck.appointments)
      expect((await post(guest+'/appointments/select',{...selection,slotId:null})).status).toBe(409)
    }
    await pilot.bridge.sync()
    await json(post(guest+'/appointments/select',selection))
    await pilot.bridge.sync()
    expect(connector.update).toHaveBeenCalledTimes(ackLost ? 2 : 1)
    for (const [id, patch, command] of connector.update.mock.calls) {
      expect(id).toBe(externalId)
      expect(patch).toEqual({appointment:{offerReceiptId:'offer-first',window:windows[1]}})
      expect(command.idempotencyKey).toBe(connector.update.mock.calls[0][2].idempotencyKey)
    }
    expect(partnerCommands.size).toBe(1)
    const booked = await guestView()
    expect(booked.appointments[0]).toMatchObject({status:'confirmed',selectedSlotId:selection.slotId})
    expect((await staffView()).appointments).toEqual(booked.appointments)
    const visit = booked.entryConsents[0]
    expect(visit).toMatchObject({mode:'vonage',status:'required',ticketId:selection.ticketId})
    const intent = {ticketId:visit.ticketId,visitId:visit.visitId}
    expect((await get(query)).status).toBe(401)
    expect(await json(get(query,partner))).toMatchObject({consented:false,mayEnterNow:false})
    const before = await json(post(guest+'/entry/start',intent))
    const {challengeId} = z.object({challengeId:z.string(),expiresAt:z.string()}).parse(before)
    expect(providerHttp.calls[0]).toMatchObject({method:'POST',url:VERIFY_ENDPOINT,
      body:{brand:'Arbio',locale:'de-de',workflow:[{channel:'sms',to:samplePhone.slice(1)},{channel:'voice',to:samplePhone.slice(1)}]}})
    expect((await post(guest+'/entry/confirm',{...intent,challengeId,code:'111111'})).status).toBe(403)
    expect(await json(get(query,partner))).toMatchObject({consented:false,mayEnterNow:false})
    await json(post(guest+'/entry/confirm',{...intent,challengeId,code:pin}))
    expect(providerHttp.calls.map(c=>c.url)).toEqual([VERIFY_ENDPOINT,VERIFY_ENDPOINT+'/'+providerId,VERIFY_ENDPOINT+'/'+providerId])
    expect((await staffView()).entryConsents[0]).toMatchObject({...intent,status:'granted'})
    expect(await json(get(query,partner))).toMatchObject({consented:true,mayEnterNow:false,visitId:visit.visitId,window:windows[1]})
    now = Date.parse(windows[1].from)
    expect(await json(get(query,partner))).toMatchObject({consented:true,mayEnterNow:true})
    if (!ackLost) {
      await json(post(guest+'/entry/revoke',intent))
      expect(await json(get(query,partner))).toMatchObject({consented:false,mayEnterNow:false})
    }
    const changed = windows.map(window => ({
      from:new Date(Date.parse(window.from)+24*3_600_000).toISOString(),
      to:new Date(Date.parse(window.to)+24*3_600_000).toISOString(),
    }))
    await offer('offer-new',changed)
    expect(await json(get(query,partner))).toMatchObject({consented:false,mayEnterNow:false})
    expect((await guestView()).entryConsents).toEqual([])
    expect((await post(guest+'/entry/start',intent)).status).toBe(409)
    expect((await post(guest+'/appointments/select',selection)).status).toBe(409)
    const updated = (await guestView()).appointments[0]
    await json(post(guest+'/appointments/select', {ticketId:updated.ticketId,offerId:updated.offerId,slotId:null}))
    await pilot.bridge.sync()
    expect(connector.update).toHaveBeenLastCalledWith(externalId,
      {appointment:{offerReceiptId:'offer-new',requestAlternatives:true}}, {idempotencyKey:expect.any(String)})
    expect(connector.create).toHaveBeenCalledOnce()
    const output = JSON.stringify([await json(get(guest+'/pilot')),store.engine.eventsOfCase(asId<CaseId>(opened.caseId)),logger.entries])
    for (const secret of [pin,providerId,samplePhone]) expect(output).not.toContain(secret)
  } finally { store.close(); rmSync(dir,{recursive:true,force:true}) }
})
