import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseState, MediaId, TicketId, TicketState, WorldState } from '@core/contracts'
import { emptyWorld } from '@core/state/world'
import { createMemoryMediaStore } from '@server/store/memory-media-store'
import { capturingLogger, countingIds } from './test-support'
import { createRetentionSweep, mediaDueForDeletion } from './retention'

const DAY = 24 * 60 * 60_000
const NOW = Date.parse('2026-12-31T12:00:00.000Z')

function withCase(world: WorldState, id: string, status: CaseState['status'], resolvedAt: string | undefined, media: MediaId[], transcriptMedia: MediaId[] = []): WorldState {
  const caseState = {
    id: asId(id),
    status,
    owner: { kind: 'agent' }, ticketIds: [], questionIds: [], compensation: [], systemActions: [], verifications: [],
    media: media.map((mediaId) => ({ mediaId })),
    transcript: [{ mediaIds: transcriptMedia }],
    resolution: { reopenCount: 0, ...(resolvedAt === undefined ? {} : { resolvedAt }) },
  } as unknown as CaseState
  return { ...world, cases: { ...world.cases, [id]: caseState } }
}

describe('media retention', () => {
  it('deletes only the media of cases resolved at least retentionDays ago, including transcript media', () => {
    let world = emptyWorld()
    world = withCase(world, 'case_old', 'resolved', new Date(NOW - 31 * DAY).toISOString(), [asId('m_1')], [asId('m_2'), asId('m_1')])
    world = withCase(world, 'case_recent', 'resolved', new Date(NOW - 5 * DAY).toISOString(), [asId('m_3')])
    world = withCase(world, 'case_reopened', 'waiting_guest', new Date(NOW - 90 * DAY).toISOString(), [asId('m_4')])
    world = withCase(world, 'case_open', 'waiting_guest', undefined, [asId('m_5')])
    expect(mediaDueForDeletion(world, NOW, 30).sort()).toEqual(['m_1', 'm_2'])
  })

  it('expires abandoned agent intake only when explicitly enabled and all referenced cases release the file', () => {
    const old = new Date(NOW - 40*DAY).toISOString(), recent = new Date(NOW-DAY).toISOString()
    let world=withCase(emptyWorld(),'stale','waiting_guest',undefined,[asId('abandoned'),asId('shared')])
    world=withCase(world,'active','open',undefined,[asId('shared'),asId('active')])
    world=withCase(world,'waiting','waiting_contractor',undefined,[asId('job')])
    expect(mediaDueForDeletion(world,NOW,0)).toEqual([])
    const idle={days:30,lastEventAt:(id:string)=>id==='active' ? recent : old}
    expect(mediaDueForDeletion(world,NOW,0,idle)).toEqual(['abandoned'])
    const stale = world.cases[asId<CaseState['id']>('stale')]!
    stale.wantsHuman = true
    expect(mediaDueForDeletion(world, NOW, 0, idle)).toEqual([])
    stale.wantsHuman = false
    stale.compensation = [{status:'offered'} as CaseState['compensation'][number]]
    expect(mediaDueForDeletion(world, NOW, 0, idle)).toEqual([])
  })

  it('rechecks the case under its writer before deleting a candidate', async () => {
    const clock = { now: () => new Date(NOW) }
    const media = createMemoryMediaStore({ ids: countingIds('m'), clock })
    const photo = await media.put({bytes: new Uint8Array([1]), mime:'image/jpeg', kind:'photo', origin:'guest', capturedLive:true})
    const old = withCase(emptyWorld(), 'case_1', 'resolved', new Date(NOW - 50 * DAY).toISOString(), [photo.id])
    const reopened = { ...withCase(old, 'case_1', 'waiting_guest', undefined, [photo.id]), seq:old.seq + 1 }
    const retention = createRetentionSweep({media, clock, logger:capturingLogger(), retentionDays:30, withWorld:work => work(reopened)})
    expect(await retention.run(old)).toBe(0)
    expect(await media.read(photo.id)).toBeDefined()
  })

  it('keeps shared photos and job proof until every associated case is past retention', () => {
    const old = new Date(NOW - 31 * DAY).toISOString()
    let world = withCase(emptyWorld(), 'old', 'resolved', old, [asId('shared_photo')])
    world = withCase(world, 'second', 'waiting_guest', undefined, [], [asId('shared_photo')])
    const proofTicket = (caseIds: string[], ...ids: string[]): TicketState =>
      ({ caseIds, reports: [{ details: { proofMediaIds: ids } }] } as unknown as TicketState)
    world.tickets = {
      [asId<TicketId>('private')]: proofTicket(['old'], 'old_proof', 'reused_proof'),
      [asId<TicketId>('shared')]: proofTicket(['old', 'second'], 'shared_proof', 'reused_proof'),
      [asId<TicketId>('premerge')]: { ...proofTicket(['old'], 'merged_proof'), mergedInto: asId('shared') },
      [asId<TicketId>('missingmerge')]: { ...proofTicket(['old'], 'unattributed_merge'), mergedInto: asId('gone') },
      [asId<TicketId>('cycle')]: { ...proofTicket(['old'], 'invalid_merge'), mergedInto: asId('cycle') },
      [asId<TicketId>('unknown')]: proofTicket(['old', 'missing'], 'unattributed'),
      [asId<TicketId>('unlinked')]: proofTicket([], 'orphan'),
    }
    expect(mediaDueForDeletion(world, NOW, 30)).toEqual(['old_proof'])
    world = withCase(world, 'second', 'resolved', 'invalid', [], [asId('shared_photo')])
    expect(mediaDueForDeletion(world, NOW, 30)).toEqual(['old_proof'])
    world = withCase(world, 'second', 'resolved', old, [], [asId('shared_photo')])
    expect(mediaDueForDeletion(world, NOW, 30).sort()).toEqual(['merged_proof', 'old_proof', 'reused_proof', 'shared_photo', 'shared_proof'])
  })

  it('removes the files once and reports how many it deleted', async () => {
    const clock = { now: () => new Date(NOW) }
    const media = createMemoryMediaStore({ ids: countingIds('m'), clock })
    const kept = await media.put({ bytes: new Uint8Array([1]), mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: true })
    const gone = await media.put({ bytes: new Uint8Array([2]), mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: true })
    let world = emptyWorld()
    world = withCase(world, 'case_old', 'resolved', new Date(NOW - 40 * DAY).toISOString(), [gone.id])
    world = withCase(world, 'case_recent', 'resolved', new Date(NOW - 1 * DAY).toISOString(), [kept.id])
    const sweep = createRetentionSweep({ media, clock, logger: capturingLogger(), retentionDays: 30 })
    expect(await sweep.run(world)).toBe(1)
    expect(await media.read(gone.id)).toBeUndefined()
    expect(await media.read(kept.id)).toBeDefined()
    expect(await sweep.run(world)).toBe(0)
  })
})

describe('media retention switched off', () => {
  it('deletes nothing when no period is configured (0), like the consent text that then names none', async () => {
    const clock = { now: () => new Date(NOW) }
    const media = createMemoryMediaStore({ ids: countingIds('m'), clock })
    const stored = await media.put({ bytes: new Uint8Array([3]), mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: true })
    const world = withCase(emptyWorld(), 'case_old', 'resolved', new Date(NOW - 400 * DAY).toISOString(), [stored.id])
    const sweep = createRetentionSweep({ media, clock, logger: capturingLogger(), retentionDays: 0 })
    expect(await sweep.run(world)).toBe(0)
    expect(await media.read(stored.id)).toBeDefined()
  })
})
