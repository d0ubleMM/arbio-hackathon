import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { EventPayload, NewEvent } from '../../core/contracts/events'
import { asId, isoTime, type ReservationId, type StaffId, type UnitId, type BuildingId } from '../../core/contracts/ids'
import type { ExternalTicket } from '../../core/contracts/ports'
import type { PilotStore } from './store'
import { openPilotStore } from './store'
import { createHttpPilotTicketConnector, createPilotTicketBridge } from './ticket-bridge'
import { reviewRecord } from '../voice-handover/proposal'
import { createDirectory } from '../directory'
import { loadPilotReference } from './reference'

const directory = { listContractors: () => [] }
const cleanup: (() => void)[] = []
afterEach(() => { while (cleanup.length) cleanup.pop()!() })
function database(file = ':memory:', time = () => new Date('2026-11-28T12:00:00Z')) {
  const s = openPilotStore(file, { clock: { now: time } })
  cleanup.push(s.close)
  return s
}
async function add(s: PilotStore, approval: 'guest' | 'staff' | 'none' | 'wrong-team' = 'guest', evidence?: { text: string; unit: string; building: string; category?: string; skill?: string }, language = 'en') {
  const reservationId = asId<ReservationId>('stay-private')
  const staffId = asId<StaffId>('staff-private')
  const unitId = asId<UnitId>(evidence?.unit ?? 'UNIT-private')
  const buildingId = asId<BuildingId>(evidence?.building ?? 'BLDG-private')
  const caseId = await s.openCase({ reservationId, unitId, buildingId, language })
  const planId = s.ids.next('plan'), ticketId = s.ids.next('ticket')
  const bot = { kind: 'agent', component: 'reconciler' } as const
  const batch: NewEvent[] = []
  const event = (p: EventPayload): NewEvent => ({ actor: bot, payload: p })
  if (evidence) batch.push({ actor: { kind: 'guest', reservationId }, payload: { type: 'guest.message_received',
    caseId, messageId: s.ids.next('message'), text: evidence.text, via:'chat', mediaIds:[] } })
  if (approval === 'staff') {
    const review = { callId: 'call-test', revision: 'revision', status: 'review' as const, staffId, steps: [
      { utterance: 'staff-message', evidence: 'Send maintenance.', action: { kind: 'task' as const, task: 'maintenance' as const } }] }
    batch.push(reviewRecord(caseId, review, 'review', isoTime(s.clock.now())), reviewRecord(caseId, review, 'approved', isoTime(s.clock.now())))
  } else {
    batch.push(event({ type: 'plan.proposed', caseId, planId, version: 1, understanding: [], steps: [
      { id: 'step', label: 'inspect', kind: 'dispatch', workRuleId: approval === 'wrong-team' ? 'cleaning' : 'maintenance' }],
      basedOnFacts: [], asks: [], findingMediaIds: [] }))
    if (approval !== 'none') batch.push({ actor: { kind: 'guest', reservationId }, payload: { type: 'plan.confirmed', caseId, planId, version: 1, answers: {} } })
  }
  batch.push(event({ type: 'ticket.created', ticketId, caseIds: [caseId], scope: { level: 'unit', unitId, buildingId },
    category: evidence?.category ?? 'tap', skill: evidence?.skill,
    team: 'maintenance', title: 'private Jane', guestLabel: 'private Jane', priority: 'normal', needsAccess: true,
    brief: { problem: ['private Jane GPS 52.25 13.26'], tried: [], equipment: [], missingEquipment: [],
      evidence: [], access: { mode: 'entry_consented' }, likelyParts: ['private'] },
    dedupeKey: 'confirmed-' + planId, derivedFrom: { playbookId: approval === 'staff' ? 'staff_voice_follow_up' : 'pilot_guest_plan',
      playbookVersion: 1, workRuleId: approval === 'staff' ? 'maintenance/staff-message' : planId } }))
  await s.engine.submit(batch)
  return { ticketId, caseId, reservationId }
}

describe('external ticket bridge', () => {
  it('puts approved simulated voice work in the local qualified technician’s inbox exactly once', async () => {
    const { reference } = loadPilotReference()
    const roster = createDirectory(reference)
    const store = database()
    const berlin = reference.buildings.find(b => b.city === 'Berlin')!.id
    const vienna = reference.buildings.find(b => b.city === 'Wien')!.id
    const getJob = (building: BuildingId, text: string, skill?: string) => add(store, 'staff', {
      building, unit: 'fixture-unit', text, category: 'staff_voice_follow_up', skill,
    })
    const local = await getJob(berlin, 'Der Wasserhahn tropft.')
    const away = await getJob(vienna, 'The tap is dripping.')
    const noElectrician = await getJob(vienna, 'Electrical check.', 'electrical')
    const unknown = await getJob(berlin, 'Please send help.')
    const unapproved = await add(store, 'none', {building:berlin,unit:'fixture-unit',text:'Der Wasserhahn tropft.'})
    const bridge = createPilotTicketBridge({mode:'simulated',store, directory:roster})
    await bridge.sync()
    const get = (job: typeof local) => store.engine.world().tickets[job.ticketId]
    expect(roster.getContractor(get(local).contractorId!)?.name).toBe('Haustechnik Kowalczyk')
    expect(roster.getContractor(get(away).contractorId!)?.name).toBe('Installateur Wagner')
    expect(get(unknown).contractorId).toBe('pilot-simulated-queue-maintenance')
    expect(get(noElectrician).contractorId).toBe('pilot-simulated-queue-maintenance')
    expect(get(unapproved).contractorId).toBeUndefined()
    await bridge.sync()
    const dispatch = store.engine.eventsOfCase(local.caseId).filter(e => e.payload.type === 'ticket.dispatched')
    expect(dispatch).toMatchObject([{actor:{kind:'system',component:'pilot-simulated'},payload:{contractorId:get(local).contractorId}}])
  })

  it('keeps an existing simulation queue and a real provider receipt scoped to their original team', async () => {
    const { reference } = loadPilotReference()
    const roster = createDirectory(reference)
    const building = reference.buildings.find(b => b.city === 'Berlin')!.id
    const evidence = {building,unit:'fixture-unit',text:'Der Wasserhahn tropft.'}
    const store = database()
    const legacy = await add(store, 'staff', evidence)
    await createPilotTicketBridge({mode:'simulated',store,directory}).sync()
    await createPilotTicketBridge({mode:'simulated',store,directory:roster}).sync()
    expect(store.engine.world().tickets[legacy.ticketId].contractorId).toBe('pilot-simulated-queue-maintenance')
    const real = await add(store, 'staff', evidence)
    const connector = {name:'test',create:vi.fn(async () => ({externalId:'REAL-1'})),update:vi.fn(),close:vi.fn()}
    const actual = createPilotTicketBridge({store,directory:roster,mode:'external',connector})
    await actual.sync()
    expect(await actual.report({externalId:'REAL-1',receiptId:'receipt-1',status:'accepted'})).toBe('applied')
    expect(store.engine.world().tickets[real.ticketId].contractorId).toBe('pilot-external-queue-maintenance')
    expect(store.engine.eventsOfCase(real.caseId).some(e => e.payload.type === 'ticket.dispatched')).toBe(false)
  })

  it('simulates a genuine timed receipt, persists across restarts, and waits for explicit guest confirmation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pilot-ticket-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const now = new Date('2026-11-28T12:00:00Z')
    const db = join(dir, 'pilot.sqlite')
    let s = database(db, () => now)
    const { ticketId, caseId, reservationId } = await add(s)
    const b = createPilotTicketBridge({mode:'simulated', store: s, directory })
    await Promise.all([b.sync(), b.sync()])
    const scheduled = s.engine.world().tickets[ticketId]
    expect(scheduled).toMatchObject({ status: 'scheduled', window: { from: '2026-11-28T12:20:00.000Z' } })
    expect(scheduled.externalId).toMatch(/^SIM-/)
    expect(s.engine.world().cases[caseId].transcript.filter(m => m.relatesTo?.ticketId === ticketId).every(m => m.text.startsWith('Simulation'))).toBe(true)
    expect(s.engine.world().cases[caseId].transcript.at(-1)?.text).toContain('about 20 min')
    s.close()
    s = database(db, () => now)
    const restored = createPilotTicketBridge({mode:'simulated', store: s, directory })
    now.setUTCMinutes(19, 59, 999)
    await restored.sync()
    expect(s.engine.world().tickets[ticketId].status).toBe('scheduled')
    now.setUTCMinutes(20, 0, 0)
    await restored.sync()
    const seq = s.engine.world().seq
    await restored.sync()
    expect(s.engine.world().seq).toBe(seq)
    expect(s.engine.world().tickets[ticketId]).toMatchObject({ externalId: scheduled.externalId, status: 'done_unconfirmed' })
    expect(s.engine.world().cases[caseId].transcript.at(-1)?.text).toContain('resolved for you')
    await s.engine.submit([{ actor: { kind: 'guest', reservationId }, payload: { type: 'ticket.closed', ticketId, reason: 'guest_confirmed' } }])
    await restored.sync()
    expect(s.engine.eventsOfCase(caseId).filter(e => e.payload.type === 'ticket.external_synced').map(e => e.payload.type === 'ticket.external_synced' && e.payload.operation)).toEqual(['create', 'close'])
  })

  it('retries the same external command after a lost acknowledgement and accepts only real scoped receipts', async () => {
    const s = database()
    const { caseId, ticketId } = await add(s)
    const unapproved = await add(s, 'none')
    const wrongTeam = await add(s, 'wrong-team')
    const remote = new Map<string,string>()
    let lose = true
    const create = vi.fn(async (_ticket: ExternalTicket, { idempotencyKey }: { idempotencyKey: string }) => {
      remote.set(idempotencyKey, 'EXT-192')
      if (lose) { lose = false; throw Error('remote persisted but reply lost') }
      return { externalId: remote.get(idempotencyKey)! }
    })
    const connector = { name: 'test', create, update: vi.fn(async (_id: string, _patch: unknown) => {}), close: vi.fn(async () => {}) }
    const b = createPilotTicketBridge({ store: s, directory, mode: 'external', connector })
    await expect(b.sync()).rejects.toThrow('retry')
    expect(s.engine.world().cases[caseId].transcript.filter(m => m.relatesTo?.ticketId === ticketId)).toHaveLength(0)
    await s.engine.submit([{ actor:{kind:'system',component:'test'}, payload:{type:'ticket.updated',ticketId,changes:{priority:'high',dueBy:null},reason:'changed deadline'} }])
    await b.sync()
    await b.sync()
    expect(remote.size).toBe(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[0]).toEqual(create.mock.calls[1])
    expect(connector.update.mock.calls[0].slice(0,2)).toEqual(['EXT-192', {priority:'high',dueBy:null}])
    const card = create.mock.calls[0][0]
    expect(JSON.stringify(card)).not.toMatch(/private|GPS|entry_consented/)
    expect(card.description).toContain('No entry, charges or purchases')
    expect(s.engine.world().tickets[unapproved.ticketId].externalId).toBeUndefined()
    expect(s.engine.world().tickets[wrongTeam.ticketId].externalId).toBeUndefined()
    expect(s.engine.world().tickets[ticketId]).toMatchObject({ status: 'open', externalId: 'EXT-192' })
    expect(await b.report({ externalId: 'elsewhere', status: 'done', receiptId: 'id0' })).toBe('unavailable')
    expect(await b.report({ externalId: 'EXT-192', status: 'done', receiptId: 'id0', guest: 'private' })).toBe('invalid')
    const receipt = { externalId: 'EXT-192', receiptId: 'receipt-one', revision: 2, status: 'scheduled', window: {
      from:'2026-11-28T12:20:00.000Z', to:'2026-11-28T12:35:00.000Z' } }
    expect(await b.report(receipt)).toBe('applied')
    expect(await b.report(receipt)).toBe('duplicate')
    expect(s.engine.world().tickets[ticketId].status).toBe('scheduled')
    expect(await b.report({ externalId:'EXT-192', receiptId:'older', revision:1, status:'no_access' })).toBe('duplicate')
    expect(s.engine.world().tickets[ticketId].status).toBe('scheduled')
    await b.sync()
    expect(await b.report({ externalId:'EXT-192', receiptId:'receipt-two', revision:3, status:'done' })).toBe('applied')
    const evidence = s.engine.eventsOfCase(caseId).find(e => e.payload.type === 'contractor.message_received' && e.payload.channelMessageId === 'receipt-two')
    const work = s.engine.eventsOfCase(caseId).find(e => e.payload.type === 'ticket.work_reported')
    expect(evidence?.payload.type === 'contractor.message_received' && evidence.payload.messageId).toBe(work?.payload.type === 'ticket.work_reported' && work.payload.sourceMessageId)
    expect(await b.report({ externalId:'EXT-192', receiptId:'late', status:'accepted' })).toBe('duplicate')
    expect(s.engine.world().tickets[ticketId].status).toBe('done_unconfirmed')
    expect(s.engine.eventsOfCase(caseId).filter(e => e.payload.type === 'resolution.check_sent')).toHaveLength(1)
  })

  it('keeps a conflicting partner receipt on a previously linked live cleaning job off the guest schedule', async () => {
    const store = database()
    const { caseId, ticketId: template } = await add(store)
    const created = store.engine.eventsOfCase(caseId).find(e => e.payload.type === 'ticket.created' && e.payload.ticketId === template)?.payload
    if (created?.type !== 'ticket.created') throw Error('Missing ticket fixture')
    const ticketId = store.ids.next('ticket'), externalId = 'EXT-CLEANING'
    const actor = { kind: 'system', component: 'pilot-external' } as const
    await store.engine.submit([
      { actor, payload: { ...created, ticketId, team: 'cleaning', dedupeKey: 'existing-live-cleaning',
        derivedFrom: { playbookId: 'cleanliness', playbookVersion: 1, workRuleId: 'live_spot_cleaning' } } },
      { actor, payload: { type: 'ticket.external_synced', ticketId, externalId, system: 'pilot-external', operation: 'create' } },
    ])
    const connector = { name: 'local-partner', create: vi.fn(), update: vi.fn(), close: vi.fn() }
    const bridge = createPilotTicketBridge({ store, directory, mode: 'external', connector })
    const receipt = { externalId, receiptId: 'partner-revised-time', status: 'scheduled', revision: 1,
      window: { from: '2026-11-29T07:30:00.000Z', to: '2026-11-29T08:30:00.000Z' } }
    const seq = store.engine.world().seq
    expect(await bridge.report(receipt)).toBe('applied')
    expect(await bridge.report(receipt)).toBe('duplicate')
    const events = store.engine.eventsOfCase(caseId).filter(e => e.seq > seq).map(e => e.payload)
    expect(events.filter(e => e.type === 'question.asked')).toMatchObject([{ ticketId, team: 'local_ops' }])
    expect(events.some(e => e.type === 'ticket.scheduled' || e.type === 'agent.message_sent')).toBe(false)
    expect(store.engine.world().tickets[ticketId].window).toBeUndefined()
  })

  it('posts each meaningful partner change in the German guest thread and preserves newer equivalent revisions', async () => {
    const s = database()
    const { ticketId, caseId } = await add(s, 'guest', undefined, 'de')
    const connector = { name: 'partner', create: vi.fn(async () => ({ externalId: 'EXT-3' })),
      update: vi.fn(async () => {}), close: vi.fn(async () => {}) }
    const bridge = createPilotTicketBridge({ store: s, directory, mode: 'external', connector })
    const texts = () => s.engine.world().cases[caseId].transcript.filter(m => m.from === 'agent' && m.relatesTo?.ticketId === ticketId).map(m => m.text)
    const send = (revision: number, status: string, fields: object = {}) =>
      bridge.report({ externalId: 'EXT-3', receiptId: 'partner-' + revision, revision, status, ...fields })
    const firstWindow = { from: '2026-11-28T12:20:00.000Z', to: '2026-11-28T12:35:00.000Z' }
    await bridge.sync()
    await bridge.sync()
    expect(texts()).toEqual([expect.stringContaining('Auftrag im Ticketsystem')])
    expect(await send(1, 'accepted')).toBe('applied')
    expect(texts().at(-1)).toContain('Haustechnik hat den Auftrag übernommen')
    expect(await send(2, 'scheduled', { window: firstWindow })).toBe('applied')
    expect(await send(3, 'scheduled', { window: { ...firstWindow, to: '2026-11-28T12:45:00.000Z' } })).toBe('applied')
    expect(texts().at(-1)).toMatch(/Zeitfenster verschoben.*12:45/s)
    expect(await send(4, 'needs_part')).toBe('applied')
    expect(texts().at(-1)).toContain('Ersatzteil')
    expect(await send(6, 'needs_part')).toBe('duplicate')
    expect(await send(5, 'no_access')).toBe('duplicate')
    expect(await send(7, 'no_access')).toBe('applied')
    expect(await send(7, 'no_access')).toBe('duplicate')
    expect(texts().at(-1)).toContain('Zugang')
    expect(await send(8, 'done')).toBe('applied')
    expect(await send(9, 'done')).toBe('duplicate')
    expect(texts().at(-1)).toContain('Ist das Problem für dich gelöst?')
    expect(texts()).toHaveLength(7)
    expect(texts().join(' ')).not.toMatch(/private|EXT-3|Simulation/)
    const guestChecks = s.engine.eventsOfCase(caseId).filter(e => e.payload.type === 'resolution.check_sent')
    expect(guestChecks).toHaveLength(1)
  })

  it('sends controlled reported symptoms, previous attempts and genuine routing IDs while withholding all source text', async () => {
    const s = database()
    const connector = { name:'test', create:vi.fn(async (_t: ExternalTicket) => ({externalId:'EXT-8'})),
      update:vi.fn(async () => {}), close:vi.fn(async () => {}) }
    const evidence = { unit:'unt-0a8bd0760e12', building:'bld-01bd79c2a024', text:
      'The bathroom tap is dripping. I closed the tap and it still drips. I am Jane Brown, code 991177, GPS 52.2 13.5, jane@example.test.' }
    await add(s,'staff',evidence)
    await createPilotTicketBridge({ store:s, directory, mode:'external', connector }).sync()
    const card = connector.create.mock.calls[0][0]
    expect(card).toMatchObject({ title:'Inspect dripping bathroom tap', unitId:evidence.unit, buildingId:evidence.building })
    expect(card.description).toContain('Closing the tap has already been tried without resolving the problem.')
    expect(JSON.stringify(card)).not.toMatch(/Jane|Brown|991177|GPS|52\.2|13\.5|jane@example|private|I closed/)
  })

  it('recovers a remote creation with a lost receipt even when staff closes the case before retry', async () => {
    const s = database()
    const pending = await add(s)
    const connector = { name: 'partner', create: vi.fn().mockRejectedValueOnce(Error('lost')).mockResolvedValue({ externalId:'EXT-PENDING' }),
      update: vi.fn(async () => {}), close: vi.fn(async () => {}) }
    const b = createPilotTicketBridge({ store:s, directory, mode:'external', connector })
    await expect(b.sync()).rejects.toThrow('retry')
    const skipped = await add(s)
    await s.engine.submit([pending,skipped].map(({ticketId}) => ({ actor:{kind:'system',component:'test'}, payload:{type:'ticket.closed',ticketId,reason:'cancelled'} })))
    await b.sync()
    expect(connector.create).toHaveBeenCalledTimes(2)
    expect(connector.create.mock.calls[0]).toEqual(connector.create.mock.calls[1])
    expect(connector.close).toHaveBeenCalledOnce()
    expect(s.engine.world().tickets[pending.ticketId].externalId).toBe('EXT-PENDING')
    expect(s.engine.world().tickets[skipped.ticketId].externalId).toBeUndefined()
  })

  it('accepts a staff-approved review and stays disconnected from external systems in simulation mode', async () => {
    const s = database()
    const { ticketId } = await add(s, 'staff')
    const connector = { name: 'unused', create: vi.fn(), update: vi.fn(), close: vi.fn() }
    const b = createPilotTicketBridge({mode:'simulated', store: s, directory, connector })
    await b.sync()
    expect(s.engine.world().tickets[ticketId].status).toBe('scheduled')
    expect(connector.create).not.toHaveBeenCalled()
    expect(await b.report({ externalId:'SIM-abc', receiptId:'id', status:'done' })).toBe('unavailable')
    expect(() => createPilotTicketBridge({ store:s, directory, mode:'external' })).toThrow()
  })

  it.each([422, 503])('keeps lifecycle commands live after a %i optional planning response and syncs only the latest revision', async (failureStatus) => {
    let now = Date.parse('2026-11-28T12:00:00Z'), planningStatus = failureStatus
    const s = database(':memory:', () => new Date(now))
    const { caseId, ticketId } = await add(s), externalId = 'PARTNER-PLANNING'
    const planning: { revision: number; key: string | null }[] = []
    const lifecycle: string[] = []
    const send: typeof fetch = async (_url, init) => {
      const request = JSON.parse(String(init?.body))
      if (request.patch?.planning) {
        planning.push({ revision: request.patch.planning.revision, key: new Headers(init?.headers).get('idempotency-key') })
        return new Response(null, { status: planningStatus })
      }
      lifecycle.push(request.operation)
      return request.operation === 'create' ? Response.json({externalId}) : new Response(null, {status:204})
    }
    const connector = createHttpPilotTicketConnector({endpoint:'https://partner.example/jobs', token:'test', fetch:send})
    const worker = () => createPilotTicketBridge({store:s,directory,mode:'external',connector})
    let bridge = worker()
    await bridge.sync()
    async function estimate(minutes: number) {
      const actor = {kind:'agent', component:'proactive'} as const
      const [event] = await s.engine.submit([{actor,payload:{type:'facts.asserted',caseId,source:'lookup',assertions:[{
        key:'pilot.workload.estimate.' + ticketId, provenance:'system', at:isoTime(new Date(now)),
        value: JSON.stringify({eta:new Date(now + minutes * 60_000).toISOString(),blocked:null,confidence:'low',team:'maintenance',memberId:null}),
      }]}}])
      return event
    }
    const rejected = (id: string) => s.engine.eventsOfCase(caseId).flatMap(e =>
      e.causedBy === id && e.payload.type === 'facts.asserted' ? e.payload.assertions.filter(f => f.key === 'pilot.workload.planning-rejected.' + ticketId) : [])
    const updates = (id: string) => s.engine.eventsOfCase(caseId).filter(e =>
      e.causedBy === id && e.payload.type === 'ticket.external_synced' && e.payload.operation === 'update')

    await estimate(55)
    const pending = await estimate(75)
    await bridge.sync()
    expect(planning).toEqual([{ revision: pending.seq, key: expect.stringMatching(/^[a-f0-9]{64}$/) }])
    expect(updates(pending.id)).toHaveLength(0)
    expect(rejected(pending.id).map(f => f.value)).toEqual(failureStatus === 422 ? [422] : [])
    const [priority] = await s.engine.submit([{actor:{kind:'system',component:'test'},payload:{
      type:'ticket.updated', ticketId, changes:{priority:'high'}, reason:'Urgency changed',
    }}])
    await bridge.sync()
    expect(updates(priority.id)).toHaveLength(1)
    expect(planning).toHaveLength(1)
    expect(lifecycle).toEqual(['create','update'])

    now += 31_000
    if (failureStatus === 422) {
      bridge = worker()
      await bridge.sync()
      expect(planning).toHaveLength(1)
      expect(rejected(pending.id)).toHaveLength(1)
    } else {
      await bridge.sync()
      expect(planning).toHaveLength(2)
      expect(planning[1]).toEqual(planning[0])
    }
    await estimate(35)
    const latest = await estimate(44)
    planningStatus = 204
    await bridge.sync()
    expect(planning.at(-1)).toEqual({revision:latest.seq, key:expect.stringMatching(/^[a-f0-9]{64}$/)})
    expect(planning.at(-1)?.key).not.toBe(planning[0].key)
    expect(planning.map(p => p.revision)).toEqual(failureStatus === 422 ? [pending.seq,latest.seq] : [pending.seq,pending.seq,latest.seq])
    expect(updates(latest.id)).toHaveLength(1)
    const acknowledged = [...planning]
    bridge = worker()
    await bridge.sync()
    expect(planning).toEqual(acknowledged)

    planningStatus = failureStatus
    const failing = await estimate(30)
    await bridge.sync()
    expect(planning.at(-1)?.revision).toBe(failing.seq)
    const attempts = planning.length
    await s.engine.submit([{actor:{kind:'system',component:'test'},payload:{type:'ticket.closed', ticketId, reason:'cancelled'}}])
    await bridge.sync()
    await bridge.sync()
    expect(lifecycle).toEqual(['create','update','close'])
    expect(planning).toHaveLength(attempts)
    expect(s.engine.eventsOfCase(caseId).filter(e => e.payload.type === 'ticket.external_synced' && e.payload.operation === 'close')).toHaveLength(1)
  })

  it('withholds an older unsent estimate when a newer trusted planning fact is invalid and resumes on the next valid revision', async () => {
    const s = database(), {caseId, ticketId} = await add(s)
    const update = vi.fn(async (_id: string, _patch: unknown, _key: {idempotencyKey:string}) => {})
    const bridge = createPilotTicketBridge({store:s, directory, mode:'external', connector:{
      name:'partner', create:async () => ({externalId:'PARTNER-PLAN'}), update, close:async () => {},
    }})
    await bridge.sync()
    const lookup = (value: string | number, actor: NewEvent['actor'] = {kind:'agent',component:'proactive'}): NewEvent => ({
      actor, payload:{type:'facts.asserted', caseId, source:'lookup', assertions:[{
        key:'pilot.workload.estimate.'+ticketId, value, provenance:'system', at:isoTime(s.clock.now()),
      }]},
    })
    const estimate = (hour: number) => JSON.stringify({eta:'2026-11-28T' + hour + ':00:00.000Z', confidence:'low',team:'maintenance',memberId:null,blocked:null})
    for (const invalid of ['{', JSON.stringify({eta:null,privateText:'private guest note'}), 42]) {
      await s.engine.submit([lookup(estimate(13)), lookup(invalid)])
      await bridge.sync()
      expect(update).not.toHaveBeenCalled()
    }
    const [current] = await s.engine.submit([lookup(estimate(17)),lookup('{',{kind:'staff',staffId:asId('staff')})])
    await bridge.sync()
    await bridge.sync()
    expect(update).toHaveBeenCalledTimes(1)
    expect(update.mock.calls[0][1]).toMatchObject({planning:{revision:current.seq,estimatedCompletionAt:'2026-11-28T17:00:00.000Z'}})
  })

  it.each([204, 422])('isolates a failed planning journal write after HTTP %i and still publishes due guest updates', async (status) => {
    let now = Date.parse('2026-11-28T12:00:00Z')
    const s = database(':memory:', () => new Date(now))
    const first = await add(s), second = await add(s)
    const attempts: { externalId: string; key: string }[] = []
    let creates = 0
    const send: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (body.operation === 'create') return Response.json({ externalId: 'PARTNER-' + ++creates })
      attempts.push({ externalId: body.externalId, key: new Headers(init?.headers).get('idempotency-key')! })
      return new Response(null, { status: body.externalId === 'PARTNER-1' ? status : 204 })
    }
    const connector = createHttpPilotTicketConnector({ endpoint:'https://partner.example/jobs', token:'test', fetch:send })
    const bridge = createPilotTicketBridge({ store:s, directory, mode:'external', connector })
    await bridge.sync()
    expect(s.engine.world().tickets[first.ticketId].externalId).toBe('PARTNER-1')
    now += 2 * 60 * 60_000 + 1
    const estimates = await s.engine.submit([first, second].map(({caseId, ticketId}) => ({
      actor: {kind:'agent', component:'proactive'}, payload: {type:'facts.asserted', caseId, source:'lookup', assertions:[{
        key:'pilot.workload.estimate.' + ticketId, provenance:'system', at:isoTime(new Date(now)),
        value:JSON.stringify({eta:new Date(now + 60_000).toISOString(), blocked:null, confidence:'low',team:'maintenance',memberId:null}),
      }]},
    })))
    const transact = s.transact.bind(s)
    let injected = false
    vi.spyOn(s, 'transact').mockImplementation((build, key) => {
      const operation = attempts[0]?.key
      if (!injected && operation && key === operation + (status === 422 ? '/rejected' : '')) {
        injected = true
        throw new Error('Injected local journal failure')
      }
      return transact(build, key)
    })
    const markers = (job: typeof first, index: number) =>
      s.engine.eventsOfCase(job.caseId).filter(e => e.causedBy === estimates[index].id &&
        (e.payload.type === 'ticket.external_synced' || e.payload.type === 'facts.asserted'))
    const guestNotices = (job: typeof first) => s.engine.eventsOfCase(job.caseId).filter(e =>
      e.actor.kind === 'system' && e.actor.component === 'pilot-guest-progress' && e.payload.type === 'agent.message_sent')

    await expect(bridge.sync()).rejects.toThrow('External ticket synchronization needs retry')
    expect(injected).toBe(true)
    expect(attempts.map(a => a.externalId)).toEqual(['PARTNER-1','PARTNER-2'])
    expect(markers(first,0)).toHaveLength(0)
    expect(markers(second,1)).toHaveLength(1)
    expect([guestNotices(first).length,guestNotices(second).length]).toEqual([1,1])

    await bridge.sync()
    await bridge.sync()
    expect(attempts).toEqual([attempts[0], attempts[1], attempts[0]])
    expect(markers(first,0).map(e => e.payload.type)).toEqual([status === 422 ? 'facts.asserted' : 'ticket.external_synced'])
    expect(markers(second,1)).toHaveLength(1)
    expect([guestNotices(first).length,guestNotices(second).length]).toEqual([1,1])
  })

  it('uses only the configured HTTPS integration, supplies an idempotency header, and conceals server errors', async () => {
    const send = vi.fn<typeof fetch>(async () => Response.json({ externalId:'PARTNER-7' }))
    const connector = createHttpPilotTicketConnector({ endpoint:'https://partner.example/dispatch', token:'private-token', fetch:send })
    const s = database()
    await add(s)
    await createPilotTicketBridge({ store:s, directory, mode:'external', connector }).sync()
    const [url, opts] = send.mock.calls[0]
    expect(String(url)).toBe('https://partner.example/dispatch')
    expect(opts?.redirect).toBe('error')
    expect(new Headers(opts?.headers).get('idempotency-key')).toMatch(/^[0-9a-f]{64}$/)
    expect(opts?.body).not.toContain('private')
    send.mockImplementation(async () => new Response('DO-NOT-ECHO', { status: 503 }))
    await expect(connector.close('PARTNER-7','guest_confirmed',{idempotencyKey:'abc'})).rejects.toThrow('did not acknowledge')
    expect(() => createHttpPilotTicketConnector({ endpoint:'http://partner.example', token:'unused' })).toThrow()
  })
})
