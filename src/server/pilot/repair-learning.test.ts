import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ExternalTicket } from '../../core/contracts/ports'
import { asId, type BuildingId, type ContractorId, type ReservationId, type StaffId, type UnitId } from '../../core/contracts/ids'
import { createPilotCases } from './cases'
import { createPilotIntelligence } from './intelligence'
import { createDirectory } from '../directory'
import { createRedactor, createSecretResolver } from '../security'
import { loadPilotReference } from './reference'
import { needsOutcomeReview, priorRepairInstructions, RepairReportConflict, reviewedRepairDraft, reviewedRepairEvents } from './repair-learning'
import type { RepairVideoDraft } from './repair-video'
import { openPilotStore, type PilotStore } from './store'
import { createPilotTicketBridge } from './ticket-bridge'

const cleanup: (() => void)[] = []
afterEach(() => { while (cleanup.length) cleanup.pop()!() })
const instant = Date.parse('2026-11-28T12:00:00Z')
function open(path = ':memory:', time = () => new Date(instant)) {
  const store = openPilotStore(path, { clock: { now: time } })
  cleanup.push(store.close)
  return store
}
const directory = { listContractors: () => [] }
const defaultDraft: RepairVideoDraft = { workPerformed: 'Replaced the seal', failureReason: 'Leak persists', part: 'Seal', nextAction: '', result: 'not_fixed' }
async function job(store: PilotStore, options: { unit?: string; building?: string; category?: string; room?: string } = {}) {
  const reservationId = asId<ReservationId>('res-' + store.ids.next('case'))
  const unitId = asId<UnitId>(options.unit ?? 'unit-a'), buildingId = asId<BuildingId>(options.building ?? 'building-a')
  const caseId = await store.openCase({ unitId, buildingId, reservationId, language: 'de' })
  const ticketId = store.ids.next('ticket'), planId = store.ids.next('plan')
  const category = options.category ?? 'tap'
  const title = category === 'tap' ? (options.room ?? 'bathroom') + ' tap' : category
  const agent = { kind: 'agent', component: 'reconciler' } as const
  await store.engine.submit([
    { actor: agent, payload: { type: 'plan.proposed', caseId, planId, version: 1, understanding: [], findingMediaIds: [], basedOnFacts: [], asks: [],
      steps: [{ id: 'maintenance', kind: 'dispatch', label: title, workRuleId: 'maintenance' }] } },
    { actor: { kind: 'guest', reservationId }, payload: { type: 'plan.confirmed', caseId, planId, version: 1, answers: {} } },
    { actor: agent, payload: { type: 'ticket.created', ticketId, caseIds: [caseId], scope: { level: 'unit', unitId, buildingId }, team: 'maintenance',
      title, guestLabel: title, category, priority: 'normal', needsAccess: true, dedupeKey: planId,
      derivedFrom: { playbookId: 'pilot_guest_plan', playbookVersion: 1, workRuleId: planId },
      brief: { problem: [title], tried: [], evidence: [], equipment: [], missingEquipment: [], access: { mode: 'unknown' }, likelyParts: [] } } },
  ])
  return { ticketId, caseId, reservationId }
}
async function review(store: PilotStore, j: Awaited<ReturnType<typeof job>>, contractorId: ContractorId, draft = defaultDraft) {
  const mediaId = store.ids.next('media')
  const batch = await store.transact(w => reviewedRepairEvents(store, w, { ...j, contractorId, mediaId, draft }))
  return { mediaId, batch }
}
function cases(store: PilotStore) {
  const { reference } = loadPilotReference(), directory = createDirectory(reference)
  const redactor = createRedactor({ directory, secrets: createSecretResolver(reference.secrets) })
  return createPilotCases(store, directory, redactor, createPilotIntelligence({ directory, redactor, logger: { info() {}, warn() {}, error() {} } }))
}

describe('reviewed repair evidence', () => {
  it.each([
    ['not_fixed', 'open'], ['partial', 'awaiting_follow_up'], ['no_access', 'awaiting_follow_up'],
    ['needs_part', 'awaiting_follow_up'], ['fixed', 'done_unconfirmed'],
  ] as const)('keeps a reviewed %s outcome during later simulator ticks and restart', async (result, status) => {
    const dir = mkdtempSync(join(tmpdir(), 'pilot-repair-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    let now = instant
    const path = join(dir, 'pilot.db')
    let store = open(path, () => new Date(now))
    const j = await job(store)
    const bridge = createPilotTicketBridge({mode:'simulated', store, directory })
    await bridge.sync()
    const contractorId = bridge.assignee(store.engine.world().tickets[j.ticketId])
    const draft = { ...defaultDraft, failureReason: '', result }
    const { mediaId, batch } = await review(store, j, contractorId, draft)
    const report = batch.find(e => e.payload.type === 'ticket.work_reported')?.payload
    if (report?.type !== 'ticket.work_reported') throw Error('Expected work report')
    expect(reviewedRepairDraft(report)).toEqual(draft)
    expect(report.details.proofMediaIds).toEqual([mediaId])
    expect(store.engine.world().cases[j.caseId].transcript.at(-1)?.text).not.toContain(draft.workPerformed)
    expect(store.engine.world().tickets[j.ticketId].status).toBe(status)
    expect(batch.some(e => e.payload.type === 'resolution.check_sent')).toBe(result === 'fixed')
    store.close()
    now += 2 * 3_600_000
    store = open(path, () => new Date(now))
    await createPilotTicketBridge({mode:'simulated', store, directory }).sync()
    expect(store.engine.world().tickets[j.ticketId].status).toBe(status)
    expect(store.engine.world().tickets[j.ticketId].reports).toHaveLength(1)
    expect(store.engine.world().cases[j.caseId].status).not.toBe('resolved')
  })

  it('carries only categorical evidence into a matching new external job and freezes it at creation', async () => {
    const store = open()
    const made: ExternalTicket[] = []
    const connector = { name: 'test', create: vi.fn(async (card: ExternalTicket) => { made.push(card); return { externalId: 'JOB-' + made.length } }),
      update: vi.fn(async () => {}), close: vi.fn(async () => {}) }
    const bridge = createPilotTicketBridge({ store, directory, mode: 'external', connector })
    const first = await job(store)
    await bridge.sync()
    const old = await job(store)
    const draft: RepairVideoDraft = { workPerformed: 'Replaced the seal\nPrivate Max sample', failureReason: 'Replacement part does not fit',
      part: 'Seal', nextAction: 'Call private 81888', result: 'needs_part' }
    const { batch } = await review(store, first, bridge.assignee(store.engine.world().tickets[first.ticketId]), draft)
    const second = await job(store)
    const third = await job(store, { unit: 'unit-b' })
    const fourth = await job(store, { building: 'building-b' })
    const fifth = await job(store, { category: 'wifi' })
    const kitchen = await job(store, { room: 'kitchen' })
    const facts = Object.values(store.engine.world().knowledge)
    expect(facts).toHaveLength(1)
    expect(facts[0]).toMatchObject({ kind: 'precedent', trust: 'reported', value: ['replace_seal'], sourceTicketId: first.ticketId })
    const ticket = (j: typeof first) => store.engine.world().tickets[j.ticketId]
    for (const other of [third, fourth, fifth, kitchen]) expect(priorRepairInstructions(store, ticket(other))).toEqual([])
    expect(priorRepairInstructions(store, ticket(second))).toEqual([expect.objectContaining({ sourceTicketId: first.ticketId,
      sourceEventId: batch.find(e => e.payload.type === 'ticket.work_reported')?.id, de: expect.stringContaining('Maße'), en: expect.stringContaining('dimensions') })])
    await bridge.sync()
    expect(connector.update).toHaveBeenCalledWith('JOB-1', { status: 'awaiting_follow_up' }, expect.anything())
    const remote = (j: typeof first) => made[Number(ticket(j).externalId!.slice(4)) - 1]
    expect(remote(second).description).toContain('Replaced the seal')
    expect(JSON.stringify(remote(second))).not.toMatch(/Private|81888|media_|ticket_|case_/)
    for (const j of [old,third,fourth,fifth,kitchen]) expect(remote(j).description).not.toContain('Replaced the seal')
  })

  it('retries the original remote brief after a lost receipt even when the lesson was since retired', async () => {
    const store = open()
    const submitted: ExternalTicket[] = []
    const connector = {
      name: 'test', create: vi.fn(async (card: ExternalTicket) => {
        submitted.push(card)
        if (submitted.length === 2) throw Error('Lost response')
        return { externalId: submitted.length === 1 ? 'first' : 'next' }
      }),
      update: vi.fn(async () => {}), close: vi.fn(async () => {}),
    }
    const bridge = createPilotTicketBridge({ store, directory, mode: 'external', connector })
    const previous = await job(store)
    await bridge.sync()
    await review(store, previous, bridge.assignee(store.engine.world().tickets[previous.ticketId]))
    const next = await job(store)
    await expect(bridge.sync()).rejects.toThrow('retry')
    const knowledgeId = Object.values(store.engine.world().knowledge)[0].id
    const staffId = asId<StaffId>('staff')
    await store.engine.submit([{ actor: { kind: 'staff', staffId }, payload: { type: 'knowledge.retired', knowledgeId, staffId, reason: 'obsolete' } }])
    expect(priorRepairInstructions(store, store.engine.world().tickets[next.ticketId])).toEqual([])
    await bridge.sync()
    expect(submitted[1].description).toContain('Replaced the seal')
    expect(submitted[2]).toEqual(submitted[1])
  })

  it('records the guest rejection of a reviewed fix as a separate, sourced, unit-scoped precedent', async () => {
    const store = open(), bridge = createPilotTicketBridge({mode:'simulated', store, directory, simulatedDelayMs: 0 })
    const first = await job(store)
    await bridge.sync()
    expect(store.engine.world().tickets[first.ticketId].status).toBe('done_unconfirmed')
    await review(store, first, bridge.assignee(store.engine.world().tickets[first.ticketId]), { ...defaultDraft, result: 'fixed' })
    expect(Object.keys(store.engine.world().knowledge)).toHaveLength(0)
    const rejected = await cases(store).resolution(first.caseId, first.reservationId, false)
    await bridge.sync()
    expect(store.engine.world().tickets[first.ticketId].status).toBe('open')
    const next = await job(store)
    expect(priorRepairInstructions(store, store.engine.world().tickets[next.ticketId])).toMatchObject([{
      en: expect.stringContaining('A guest reported'), sourceEventId: rejected.find(e => e.payload.type === 'ticket.reopened')!.id,
    }])
  })

  it('withholds only a matching new success prediction after the extracted video outcome was explicitly corrected', async () => {
    const store = open(), bridge = createPilotTicketBridge({mode:'simulated', store, directory })
    const predicted: RepairVideoDraft = { ...defaultDraft, result: 'fixed', failureReason: '' }
    const first = await job(store), concurrent = await job(store)
    await bridge.sync()
    const contractorId = bridge.assignee(store.engine.world().tickets[first.ticketId])
    const scope = { caseId: first.caseId, ticketId: first.ticketId, contractorId }
    const mediaId = store.ids.next('media')
    store.repairs.stage(scope, 'video-hash', mediaId, { durationSeconds: 5, narration: 'extracted', draft: predicted })
    expect(needsOutcomeReview(store, store.engine.world().tickets[concurrent.ticketId], predicted)).toBe(false)
    await store.transact(world => {
      expect(store.repairs.confirm(scope, mediaId)).toBe(true)
      return reviewedRepairEvents(store, world, { ...scope, mediaId, draft: defaultDraft })
    })
    const next = await job(store)
    const t = store.engine.world().tickets[next.ticketId]
    expect(needsOutcomeReview(store, t, { ...predicted, workPerformed: 'Dichtung ausgetauscht' })).toBe(true)
    expect(needsOutcomeReview(store, t, { ...predicted, workPerformed: 'Replaced the cartridge' })).toBe(false)
    expect(needsOutcomeReview(store, t, { ...predicted, workPerformed: 'Replaced the seal\nTightened the connection' })).toBe(false)
    expect(needsOutcomeReview(store, t, { ...predicted, workPerformed: 'Unrecognized custom task' })).toBe(false)
    expect(needsOutcomeReview(store, t, { ...predicted, result: 'unknown' })).toBe(false)
    for (const other of [first, concurrent, await job(store, { category: 'wifi' }), await job(store, { room: 'kitchen' }),
      await job(store, { unit: 'unit-b' }), await job(store, { building: 'building-b' })]) {
      expect(needsOutcomeReview(store, store.engine.world().tickets[other.ticketId], predicted)).toBe(false)
    }
    expect(store.repairs.get(scope, mediaId)?.draft).toEqual(predicted)
    expect(store.engine.world().tickets[next.ticketId].reports).toEqual([])
  })

  it('rejects unreviewable input and keeps generically needed parts from becoming a failed repair', async () => {
    const store = open(), bridge = createPilotTicketBridge({mode:'simulated', store, directory })
    const first = await job(store), second = await job(store)
    await bridge.sync()
    const id = bridge.assignee(store.engine.world().tickets[first.ticketId])
    await expect(review(store, first, id, { ...defaultDraft, result: 'unknown' })).rejects.toThrow(RepairReportConflict)
    await expect(review(store, first, asId<ContractorId>('other-worker'))).rejects.toThrow(RepairReportConflict)
    await expect(review(store, { ...first, caseId: second.caseId }, id)).rejects.toThrow(RepairReportConflict)
    await review(store, first, id, {...defaultDraft, result: 'needs_part', failureReason: 'Replacement part needed'})
    expect(Object.keys(store.engine.world().knowledge)).toHaveLength(0)
    expect(store.engine.world().tickets[first.ticketId].reports).toHaveLength(1)
  })
})
