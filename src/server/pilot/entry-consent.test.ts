import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventPayload } from '../../core/contracts/events'
import { asId, isoTime, type BuildingId, type GuestId, type ReservationId, type UnitId } from '../../core/contracts/ids'
import type { Directory, Reservation } from '../../core/contracts/reference'
import type { VerificationService } from '../../core/contracts/ports'
import { createPilotEntryConsent, type EntryConsentProvider } from './entry-consent'
import { openPilotStore } from './store'

const clockStart = Date.parse('2026-11-28T11:00:00Z')
const minute = 60_000
const iso = (offset: number) => isoTime(new Date(clockStart + offset * minute))
const phone = '+12025550179'
const guestId = asId<GuestId>('guest')
const unitId = asId<UnitId>('unit')
const buildingId = asId<BuildingId>('building')
const reservationId = asId<ReservationId>('stay')
const cleanup: (() => void)[] = []
afterEach(() => { while (cleanup.length) cleanup.pop()!() })

async function setup(mode: 'vonage' | 'demo' | 'disabled' = 'vonage', simulatedJob = false) {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-consent-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  let now = clockStart
  const open = () => {
    const s = openPilotStore(join(dir, 'pilot.sqlite'), { clock: { now: () => new Date(now) } })
    cleanup.push(s.close)
    return s
  }
  const store = open()
  const reservation: Reservation = { id: reservationId, unitId, guestId, checkIn: iso(-30), checkOut: iso(400),
    channel: 'direct', status: 'in_house', guestCount: 2, nights: 1, totalPrice: { amountMinor: 10000, currency: 'EUR' } }
  const directory: Pick<Directory, 'getReservation' | 'getGuest'> = {
    getReservation: id => id === reservation.id ? reservation : undefined,
    getGuest: id => id === guestId ? { id, displayName: 'Guest', language: 'de', phoneE164: phone } : undefined,
  }
  const caseId = await store.openCase({ reservationId, unitId, buildingId, language: 'de' })
  const token = store.tokens.issueGuestToken(reservationId).token
  const start = vi.fn<VerificationService['start']>(async () => ({ requestId: 'private-provider-handle' }))
  const check = vi.fn<VerificationService['check']>(async ({ code }) =>
    code === '361750' ? { ok: true } : { ok: false, reason: 'wrong_code' })
  const service: VerificationService = { start, check, cancel: async () => {} }
  const provider: EntryConsentProvider | undefined = mode === 'disabled' ? undefined : { mode, verification: service }
  const consent = createPilotEntryConsent({ store, directory, provider })
  const submit = (...payloads: EventPayload[]) => store.engine.submit(payloads.map(payload =>
    ({ actor: {kind:'system', component:payload.type === 'ticket.external_synced' ? payload.system : 'partner'}, payload })))
  const window = { from: iso(30), to: iso(60) }
  async function addJob(needsAccess = true, scopedUnit = unitId) {
    const ticketId = store.ids.next('ticket')
    await submit({ type:'ticket.created', ticketId, caseIds:[caseId], team:'maintenance', category:'tap',
      title:'Maintenance', guestLabel:'Maintenance', needsAccess, priority:'normal', scope:{level:'unit',unitId:scopedUnit,buildingId},
      brief:{problem:[],tried:[],equipment:[],missingEquipment:[],evidence:[],access:{mode:'unknown'},likelyParts:[]},
      derivedFrom:{playbookId:'p',playbookVersion:1,workRuleId:'w'},dedupeKey:ticketId },
    {type:'ticket.external_synced', ticketId, operation:'create', externalId:ticketId, system:simulatedJob?'pilot-simulated':'pilot-external'},
    {type:'ticket.scheduled',ticketId,window,source:'contractor'})
    return ticketId
  }
  const ticketId = await addJob()
  const intent = { caseId, ticketId, token, visitId: consent.view(caseId,ticketId)!.visitId }
  return { consent, store, reservation, directory, provider, token, intent, submit, addJob, open, start, check,
    now: (minutes:number) => { now = clockStart + minutes * minute }, window }
}

describe('case- and visit-bound entry consent', () => {
  it('requires the booking contact and the verification code, and keeps secrets outside the ledger', async () => {
    const f = await setup()
    const first = await f.consent.start(f.intent)
    expect(first).toMatchObject({expiresAt: iso(4)})
    expect(await f.consent.start(f.intent)).toEqual(first)
    expect(f.start).toHaveBeenCalledExactlyOnceWith({toE164:phone,channel:'sms',brand:'Arbio',locale:'de'})
    await expect(f.consent.confirm({...f.intent,...first,code:'111111'})).rejects.toMatchObject({code:'wrong_code'})
    expect(f.consent.view(f.intent.caseId,f.intent.ticketId)?.status).toBe('required')
    const approved = await f.consent.confirm({...f.intent,...first,code:'361750'})
    expect(approved).toEqual({mode:'vonage',status:'granted',verifiedByVonage:true,visitId:f.intent.visitId,window:f.window})
    const offline = createPilotEntryConsent({store:f.store,directory:f.directory})
    expect(offline.view(f.intent.caseId,f.intent.ticketId)?.status).toBe('unavailable')
    const ledger = f.store.engine.eventsOfCase(f.intent.caseId)
    expect(ledger.some(e => e.payload.type.startsWith('verification.'))).toBe(false)
    for (const secret of [phone, f.token, first.challengeId, 'private-provider-handle', '361750', '111111']) {
      expect(JSON.stringify(ledger)).not.toContain(secret)
      expect(JSON.stringify(approved)).not.toContain(secret)
    }
    await expect(f.consent.confirm({...f.intent,...first,code:'361750'})).rejects.toMatchObject({status:403})
    const recovered = createPilotEntryConsent({store:f.open(),directory:f.directory,provider:f.provider})
    expect(recovered.view(f.intent.caseId,f.intent.ticketId)?.status).toBe('granted')
    expect((await recovered.revoke(f.intent)).status).toBe('required')
    expect(f.consent.view(f.intent.caseId,f.intent.ticketId)?.status).toBe('required')
  })

  it('isolates the booking, current guest link, purpose and exact job', async () => {
    const f = await setup()
    const issued = await f.consent.start(f.intent)
    const second = await f.addJob()
    const other = {...f.intent,ticketId:second,visitId:f.consent.view(f.intent.caseId,second)!.visitId}
    const forwarded = f.store.tokens.issueGuestToken(reservationId).token
    const unrelated = f.store.tokens.issueGuestToken(asId<ReservationId>('another-stay')).token
    for (const changed of [other, {...f.intent,token:forwarded}, {...f.intent,token:unrelated}, {...f.intent,token:'invalid'}]) {
      await expect(f.consent.confirm({...changed,...issued,code:'361750'})).rejects.toThrow()
    }
    expect(f.check).not.toHaveBeenCalled()
    await expect(f.consent.start(other)).rejects.toMatchObject({status:429})
    expect(f.start).toHaveBeenCalledTimes(1)
    expect(f.consent.view(f.intent.caseId,second)?.status).toBe('required')
  })

  it('invalidates moved visits, including a move back to exactly the old hours', async () => {
    const f = await setup()
    const challenge = await f.consent.start(f.intent)
    await f.consent.confirm({...f.intent,...challenge,code:'361750'})
    await f.submit({type:'ticket.scheduled',ticketId:f.intent.ticketId,window:{from:iso(60),to:iso(90)},source:'contractor'},
      {type:'ticket.scheduled',ticketId:f.intent.ticketId,window:f.window,source:'contractor'})
    expect(f.consent.view(f.intent.caseId,f.intent.ticketId)).toMatchObject({status:'required',window:f.window})
    expect(f.consent.view(f.intent.caseId,f.intent.ticketId)?.visitId).not.toBe(f.intent.visitId)
    await expect(f.consent.start(f.intent)).rejects.toMatchObject({code:'visit_changed'})
    await f.submit({type:'ticket.closed',ticketId:f.intent.ticketId,reason:'cancelled'})
    expect(f.consent.view(f.intent.caseId,f.intent.ticketId)).toBeUndefined()
  })

  it('does not complete an in-flight check after revocation and serializes overlapping code submissions', async () => {
    const f = await setup()
    const challenge = await f.consent.start(f.intent)
    let release!: (result:{ok:boolean}) => void
    f.check.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const request = {...f.intent,...challenge,code:'361750'}
    const checking = f.consent.confirm(request)
    await expect(f.consent.confirm(request)).rejects.toMatchObject({code:'verification_in_progress'})
    await f.consent.revoke(f.intent)
    release({ok:true})
    await expect(checking).rejects.toMatchObject({code:'visit_changed'})
    expect(f.consent.view(f.intent.caseId,f.intent.ticketId)?.status).toBe('required')
  })

  it('expires codes, throttles bad guesses and blocks provider request-ID reuse after process restart', async () => {
    const f = await setup()
    const challenge = await f.consent.start(f.intent)
    const bad = {...f.intent,...challenge,code:'111111'}
    for (let i=0;i<2;i++) await expect(f.consent.confirm(bad)).rejects.toMatchObject({code:'wrong_code'})
    await expect(f.consent.confirm(bad)).rejects.toMatchObject({status:429})
    await expect(f.consent.confirm({...bad,code:'361750'})).rejects.toMatchObject({status:429})
    expect(f.check).toHaveBeenCalledTimes(3)
    f.now(4)
    await expect(f.consent.confirm({...bad,code:'361750'})).rejects.toMatchObject({status:410})
    const restored = createPilotEntryConsent({store:f.open(),directory:f.directory,provider:f.provider})
    await expect(restored.start(f.intent)).rejects.toMatchObject({code:'resend_limited'})
    expect(f.start).toHaveBeenCalledTimes(2)
    // A fresh provider request succeeds after the cooling period even after restarting.
    f.now(8)
    f.start.mockResolvedValueOnce({requestId:'another-private-handle'})
    const next = await restored.start(f.intent)
    expect((await restored.confirm({...f.intent,...next,code:'361750'})).status).toBe('granted')
  })

  it('enforces the stay, scope, live time window and the need for physical access', async () => {
    const f = await setup()
    expect(f.consent.view(f.intent.caseId,await f.addJob(false))).toBeUndefined()
    expect(f.consent.view(f.intent.caseId,await f.addJob(true,asId<UnitId>('unrelated')))).toBeUndefined()
    f.reservation.checkOut = iso(45)
    expect(f.consent.view(f.intent.caseId,f.intent.ticketId)).toBeUndefined()
    f.reservation.checkOut = iso(90)
    f.reservation.status = 'cancelled'
    expect(f.consent.view(f.intent.caseId,f.intent.ticketId)).toBeUndefined()
    f.reservation.status = 'in_house'
    f.now(60)
    expect(f.consent.view(f.intent.caseId,f.intent.ticketId)).toBeUndefined()
  })

  it('fails closed for missing destination or provider, and always labels a simulated grant', async () => {
    const off = await setup('disabled')
    expect(off.consent.view(off.intent.caseId,off.intent.ticketId)?.status).toBe('unavailable')
    await expect(off.consent.start(off.intent)).rejects.toMatchObject({status:503})
    const real = await setup()
    const none = createPilotEntryConsent({store:real.store,directory:real.directory,
      provider:{...real.provider!,recipient:() => undefined}})
    await expect(none.start(real.intent)).rejects.toMatchObject({status:503})
    expect(real.start).not.toHaveBeenCalled()
    for (const fixture of [await setup('demo'), await setup('vonage',true)]) {
      const issued = await fixture.consent.start(fixture.intent)
      const view = await fixture.consent.confirm({...fixture.intent,...issued,code:'361750'})
      expect(view.status).toBe('demo_granted')
      expect(view.verifiedByVonage).toBe(fixture.provider?.mode === 'vonage' ? true : undefined)
      const live = createPilotEntryConsent({store:fixture.open(),directory:fixture.directory,
        provider:{...fixture.provider!,mode:'vonage'}})
      expect(live.view(fixture.intent.caseId,fixture.intent.ticketId)?.status)
        .toBe(fixture.provider?.mode === 'vonage' ? 'demo_granted' : 'required')
      const disabled = createPilotEntryConsent({store:fixture.store,directory:fixture.directory})
      expect(disabled.view(fixture.intent.caseId,fixture.intent.ticketId)?.status).toBe('unavailable')
    }
  })

  it('requires fresh phone verification for a two-field receipt from an older demo', async () => {
    const f = await setup('vonage',true)
    const {caseId,ticketId,visitId} = f.intent
    const key = 'pilot.entry.consent.' + createHash('sha256').update(JSON.stringify([ticketId])).digest('hex')
    await f.store.transact(() => [{
      actor:{kind:'system',component:'pilot-entry-consent'},
      payload:{type:'facts.asserted',caseId,source:'guest_answer',
        assertions:[{key,value:[visitId,'demo_granted'],provenance:'system',at:iso(0)}]},
    }])
    const local = createPilotEntryConsent({store:f.store,directory:f.directory,provider:{...f.provider!,mode:'demo'}})
    expect(local.view(caseId,ticketId)?.status).toBe('demo_granted')
    const view = f.consent.view(caseId,ticketId)
    expect(view?.status).toBe('required')
    expect(view?.verifiedByVonage).toBeUndefined()
  })

  it('only shows a local demo code for the pending visit on the separate operator handset', async () => {
    const f = await setup('demo',true)
    const demoCodeFor = vi.fn(() => '361750')
    const demo = createPilotEntryConsent({store:f.store,directory:f.directory,provider:{
      ...f.provider!,recipient:r => 'demo-handset/' + r.id,demoCodeFor,
    }})
    expect(demo.demoCodeForStaff(f.intent.caseId,f.intent.ticketId)).toBeUndefined()
    await demo.start(f.intent)
    expect(demo.demoCodeForStaff(f.intent.caseId,f.intent.ticketId)).toBe('361750')
    expect(demoCodeFor).toHaveBeenCalledWith('private-provider-handle')
    expect(demo.demoCodeForStaff(f.intent.caseId,await f.addJob())).toBeUndefined()
    expect(JSON.stringify(demo.view(f.intent.caseId,f.intent.ticketId))).not.toContain('361750')
    await f.submit({type:'ticket.updated',ticketId:f.intent.ticketId,changes:{window:null},reason:'visit withdrawn'})
    expect(demo.demoCodeForStaff(f.intent.caseId,f.intent.ticketId)).toBeUndefined()
    expect(demo.view(f.intent.caseId,f.intent.ticketId)).toBeUndefined()
    const real = await setup()
    const live = createPilotEntryConsent({store:real.store,directory:real.directory,provider:{...real.provider!,demoCodeFor}})
    await live.start(real.intent)
    expect(live.demoCodeForStaff(real.intent.caseId,real.intent.ticketId)).toBeUndefined()
  })
})
