import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { asId, type CaseId, type MediaId, type StaffId } from '../../core/contracts/ids'
import { createFsMediaStore } from '../store/fs-media-store'
import { createMediaRetention } from './media-retention'
import { RecordingAlreadyUsed, repairGroupKey, type RepairScope } from './repair-storage'
import { openPilotStore } from './store'

it('expires case media after the last participating closure and resumes file deletion after a failed unlink and restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-media-retention-'))
  let time = Date.parse('2026-01-01T12:00:00Z')
  const day = 86_400_000, clock = { now: () => new Date(time) }, db = join(dir, 'cases')
  let store = openPilotStore(db, { clock })
  const media = createFsMediaStore({ dir: join(dir, 'media'), ids: store.ids, clock })
  const actor = { kind: 'staff', staffId: asId<StaffId>('operator') } as const
  async function close(id: CaseId) {
    await store.engine.submit([{ actor, payload: { type: 'case.resolved', caseId: id, confirmedBy: 'staff' } }])
  }
  async function reopen(id: CaseId) {
    await store.engine.submit([{ actor, payload: { type: 'case.reopened', caseId: id, reason: 'staff' } }])
  }
  try {
    const a = await store.openCase({ unitId: asId('unit1'), reservationId: asId('r1'), buildingId: asId('building'), language: 'de' })
    const b = await store.openCase({ unitId: asId('unit2'), reservationId: asId('r2'), buildingId: asId('building'), language: 'de' })
    const guest = await media.put({ bytes: Buffer.from('photo'), mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: false, caseId: a })
    await store.engine.submit([{ actor: { kind: 'guest', reservationId: asId('r1') }, payload: { type: 'guest.media_received',
      caseId: a, mediaId: guest.id, kind: 'photo', origin: 'guest', mime: guest.mime, bytes: guest.bytes, sha256: guest.sha256, capturedLive: false } }])
    const group = await media.put({ bytes: Buffer.from('reviewed'), mime: 'video/webm', kind: 'video', origin: 'contractor', capturedLive: false, caseId: a })
    const scope: RepairScope = { caseId: a, ticketId: asId('ticket'), contractorId: asId('crew'), groupKey: repairGroupKey([a,b]) }
    store.repairs.stage(scope, 'original', group.id, { durationSeconds: 1, narration: 'no_audio',
      draft: { workPerformed: '', failureReason: '', part: '', nextAction: '', result: 'unknown' } }, group.sha256)
    expect(store.repairs.confirm(scope, group.id)).toBe(true)
    const prune = createMediaRetention(store, media, 2)
    expect(() => createMediaRetention(store, media, -1)).toThrow()
    await close(a)
    time += day
    await prune()
    expect(await media.read(guest.id)).toBeDefined()
    await reopen(a)
    time += 3 * day
    await prune()
    expect(store.repairs.isRetired(guest.id)).toBe(false)
    await close(a)
    time += 2 * day
    await createMediaRetention(store, media, 0)()
    expect(await media.read(guest.id)).toBeDefined()
    const guestBytes = join(dir,'media',guest.id + '.bin')
    const unlink = vi.spyOn(media, 'delete').mockImplementationOnce(async id => {
      // The filesystem store removes the manifest first. Simulate a crash before removing the content.
      rmSync(join(dir,'media',id + '.json'))
      throw new Error('file busy')
    })
    await expect(prune()).rejects.toThrow('retry')
    expect(store.repairs.isRetired(guest.id)).toBe(true)
    expect(store.repairs.unlinkedPending()).toEqual([guest.id])
    expect(existsSync(guestBytes)).toBe(true)
    expect(await media.read(group.id)).toBeDefined()
    expect(store.repairs.isRetired(group.id)).toBe(false)
    unlink.mockRestore()
    store.close()
    store = openPilotStore(db, { clock })
    const resumed = createMediaRetention(store, media, 2)
    await Promise.all([resumed(), resumed()])
    expect(await media.read(guest.id)).toBeUndefined()
    expect(existsSync(guestBytes)).toBe(false)
    expect(store.repairs.unlinkedPending()).toEqual([])
    await close(b)
    time += 2 * day - 1
    await resumed()
    expect(await media.read(group.id)).toBeDefined()
    time++
    await resumed()
    expect(await media.read(group.id)).toBeUndefined()
    expect(store.repairs.get(scope, group.id)?.reviewed).toBe(true)
    expect(() => store.repairs.byHash({ ...scope, ticketId: asId('another') }, group.sha256)).toThrow(RecordingAlreadyUsed)
    expect(store.engine.world().cases[a].media.map(m => m.mediaId)).toEqual([guest.id])
    expect(store.repairs.isRetired(asId<MediaId>('unrelated'))).toBe(false)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})
