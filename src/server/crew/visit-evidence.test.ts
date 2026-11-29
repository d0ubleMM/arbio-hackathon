import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { asId, isoTime, type CaseId, type CrewVisitEvidence, type MessageId, type TicketId } from '@core/contracts'
import { visibilityApi } from '../../core/visibility'
import { createEngine } from '../engine/create-engine'
import { inHouseReservation, testDeps } from '../engine/test-support'
import { createHarness } from '../http/test-support'
import { createFsMediaStore, createSqliteEventStore } from '../store'
import { guestReviewPhoto } from './guest-review-photo'
import { submitCrewAction } from './submit-action'
import {
  currentCrewVisit,
  crewVisitForGuestReview,
  findCrewVisitReceipt,
  listCrewVisitEvidence,
  readCrewVisitPhoto,
  saveCrewVisitEvidence,
  type SaveCrewVisitEvidenceInput,
} from './visit-evidence'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})
const images = [192, 512].map((size) =>
  readFileSync(new URL('../../../web/public/crew-icon-' + size + '.png', import.meta.url)),
)
const allowed = () => true
const actor = { kind: 'agent', component: 'reconciler' } as const

async function fixture(singleCase = false) {
  const temp = mkdtempSync(join(tmpdir(), 'crew-visit-evidence-'))
  const { deps, clock } = testDeps()
  const mediaDir = join(temp, 'media')
  const openFiles = () => {
    deps.store = createSqliteEventStore({ path: join(temp, 'events.sqlite'), ids: deps.ids })
    deps.media = createFsMediaStore({ dir: mediaDir, ids: deps.ids, clock })
    return createEngine(deps)
  }
  const engine = openFiles()
  const http = { ...createHarness().deps, engine, ids: deps.ids, media: deps.media, directory: deps.directory, clock }
  const close = async () => {
    await http.engine.stop()
    deps.store.close?.()
  }
  cleanups.push(async () => {
    await close()
    rmSync(temp, { recursive: true, force: true })
  })
  await engine.start()
  const stay = inHouseReservation(deps)
  const c1 = await engine.openCase({ reservationId: stay.id, channel: 'web' })
  const c2 = await engine.openCase({ reservationId: stay.id, channel: 'whatsapp' })
  const team = singleCase ? 'cleaning' : 'maintenance'
  const contractorId = deps.directory.listContractors({team})[0]!.id
  const scope = {
    level: 'unit',
    unitId: stay.unitId,
    buildingId: deps.directory.getUnit(stay.unitId)!.buildingId,
  } as const
  const create = async (name: string, cases: CaseId[]) => {
    const ticketId = asId<TicketId>(name)
    await http.engine.submit([
      {
        actor,
        payload: {
          type: 'ticket.created',
          ticketId,
          caseIds: cases,
          scope,
          team,
          category: team,
          title: 'Fixture',
          guestLabel: 'Fixture',
          priority: 'normal',
          needsAccess: true,
          brief: {
            problem: ['Fixture'],
            tried: [],
            equipment: [],
            missingEquipment: [],
            evidence: [],
            access: { mode: 'guest_present' },
            likelyParts: [],
          },
          derivedFrom: { playbookId: 'fixture', playbookVersion: 1, workRuleId: 'fixture' },
          dedupeKey: name,
        },
      },
      { actor, payload: { type: 'ticket.accepted', ticketId, contractorId } },
    ])
    return ticketId
  }
  const ticketId = await create('test-job', singleCase ? [c1] : [c1, c2])
  function input(bytes = images[0]!, caseId = c1): SaveCrewVisitEvidenceInput {
    return {
      scope: currentCrewVisit(http, contractorId, ticketId, caseId)!,
      phase: 'before',
      subject: 'Table',
      description: 'Front edge',
      requestId: randomUUID(),
      fingerprint: createHash('sha256').update(bytes).digest('hex'),
      media: { kind: 'photo', bytes, mime: 'image/png' },
    }
  }
  async function restart() {
    await close()
    http.engine = openFiles()
    http.media = deps.media
    await http.engine.start()
  }
  return {
    http,
    clock,
    c1,
    c2,
    contractorId,
    ticketId,
    input,
    create,
    stay,
    restart,
    objects: () => readdirSync(mediaDir).filter((f) => f.endsWith('.bin')),
  }
}

it('persists an exact before/after pair, voice and comparison on the selected case of a grouped ticket across restart', async () => {
  const f = await fixture(),
    input = f.input()
  const audio = Buffer.from('test voice')
  const first = await saveCrewVisitEvidence(
    f.http,
    { ...input, voice: { mime: 'audio/wav', bytes: audio }, transcript: 'Front edge.' },
    allowed,
  )
  expect(first.ok).toBe(true)
  if (!first.ok) throw Error('missing before photo')
  const before = first.evidence
  expect(findCrewVisitReceipt(f.http, input)).toEqual(first)
  const check = vi.fn(
    async (
      reference: { evidence: CrewVisitEvidence; bytes: Uint8Array },
      current: { bytes: Uint8Array },
      active: () => boolean,
    ) => {
      expect(reference.evidence.mediaId).toBe(before.mediaId)
      expect(Buffer.from(reference.bytes)).toEqual(images[0])
      expect(Buffer.from(current.bytes)).toEqual(images[1])
      expect(active()).toBe(true)
      return { verdict: 'clean' as const, sameArea: true, observation: 'Front edge is clear.' }
    },
  )
  const after = await saveCrewVisitEvidence(
    f.http,
    { ...f.input(images[1]), phase: 'after', beforeMediaId: before.mediaId },
    allowed,
    check,
  )
  expect(check).toHaveBeenCalledOnce()
  expect(after).toMatchObject({
    ok: true,
    evidence: { comparison: { referenceMediaId: before.mediaId, referencePurpose: 'before_work', verdict: 'clean' } },
  })
  await f.restart()
  const rows = listCrewVisitEvidence(f.http, input.scope)
  expect(rows).toHaveLength(2)
  expect(Buffer.from((await readCrewVisitPhoto(f.http, input.scope, before.mediaId))!.bytes)).toEqual(images[0])
  expect(Buffer.from((await f.http.media.read(before.voiceMediaId!))!)).toEqual(audio)
  const other = f.input(images[1], f.c2).scope
  expect(listCrewVisitEvidence(f.http, other)).toEqual([])
  expect(await readCrewVisitPhoto(f.http, other, before.mediaId)).toBeUndefined()
  const otherJob = await f.create('test-other', [f.c1])
  expect(
    await readCrewVisitPhoto(f.http, currentCrewVisit(f.http, f.contractorId, otherJob, f.c1)!, before.mediaId),
  ).toBeUndefined()
  expect(f.http.engine.eventsOfCase(f.c2).some((e) => e.payload.type === 'contractor.message_received')).toBe(false)
  expect(visibilityApi.guestMayReadMedia(f.http.engine.world(), f.stay.id, before.mediaId)).toBe(false)
  expect(f.http.engine.world().cases[f.c2]?.media).toEqual([])
  expect(f.http.engine.world().tickets[f.ticketId]?.reports).toEqual([])
})

it('serializes concurrent retries, refuses missing/foreign before photos, and removes uncommitted bytes after revocation', async () => {
  const f = await fixture(),
    input = f.input()
  const save = () => saveCrewVisitEvidence(f.http, input, allowed)
  const [first, replay] = await Promise.all([save(), save()])
  expect(first).toEqual(replay)
  if (!first.ok) throw Error('missing original')
  expect(f.objects()).toHaveLength(1)
  expect(await saveCrewVisitEvidence(f.http, { ...input, fingerprint: '1'.repeat(64) }, allowed)).toMatchObject({
    ok: false,
    reason: 'conflict',
  })
  const after = { ...f.input(images[1]), phase: 'after' as const, beforeMediaId: first.evidence.mediaId }
  expect(await saveCrewVisitEvidence(f.http, { ...after, subject: 'Oven' }, allowed)).toMatchObject({ ok: false })
  expect(
    await saveCrewVisitEvidence(f.http, { ...after, scope: f.input(images[1], f.c2).scope }, allowed),
  ).toMatchObject({ ok: false })
  let authorized = true
  const denied = await saveCrewVisitEvidence(
    f.http,
    after,
    () => authorized,
    async (_before, _current, active) => {
      authorized = false
      expect(active()).toBe(false)
      return undefined
    },
  )
  expect(denied.ok).toBe(false)
  expect(f.objects()).toHaveLength(1)
  expect(listCrewVisitEvidence(f.http, input.scope)).toHaveLength(1)
  await f.http.media.delete(first.evidence.mediaId)
  const missingCheck = vi.fn()
  expect(await saveCrewVisitEvidence(f.http, after, allowed, missingCheck)).toMatchObject({ ok: false })
  expect(missingCheck).not.toHaveBeenCalled()
})

it('invalidates stale requests and before photos on reassignment back to the same contractor and a return visit', async () => {
  const f = await fixture(),
    before = f.input()
  const old = await saveCrewVisitEvidence(f.http, before, allowed)
  if (!old.ok) throw Error('missing original')
  const at = +f.clock.now()
  f.clock.set(new Date(at + 10000))
  const other = asId<typeof f.contractorId>('other-partner')
  for (const contractorId of [other, f.contractorId]) {
    await f.http.engine.submit([{ actor, payload: { type: 'ticket.accepted', ticketId: f.ticketId, contractorId } }])
  }
  expect(await saveCrewVisitEvidence(f.http, before, allowed)).toMatchObject({ ok: false, reason: 'forbidden' })
  const renewed = f.input()
  expect(renewed.scope.visitId).not.toBe(before.scope.visitId)
  expect(currentCrewVisit(f.http, f.contractorId, f.ticketId, f.c1, undefined, at)).toBeUndefined()
  expect(
    await saveCrewVisitEvidence(f.http, { ...renewed, phase: 'after', beforeMediaId: old.evidence.mediaId }, allowed),
  ).toMatchObject({ ok: false })
  const time = isoTime(f.clock.now())
  await f.http.engine.submit([
    {
      actor,
      payload: { type: 'ticket.scheduled', ticketId: f.ticketId, source: 'staff', window: { from: time, to: time } },
    },
  ])
  expect(f.input().scope.visitId).not.toBe(renewed.scope.visitId)
})

it('keeps both real photos available if the comparison provider fails, with no fabricated verdict', async () => {
  const f = await fixture(),
    input = f.input()
  const first = await saveCrewVisitEvidence(f.http, input, allowed)
  if (!first.ok) throw Error('missing before photo')
  const after = { ...f.input(images[1]), phase: 'after' as const, beforeMediaId: first.evidence.mediaId }
  const unavailable = vi.fn(async () => {
    throw Error('model offline')
  })
  const result = await saveCrewVisitEvidence(f.http, after, allowed, unavailable)
  expect(result.ok).toBe(true)
  if (!result.ok) throw Error('missing after photo')
  expect(result.evidence.comparison).toBeUndefined()
  expect(findCrewVisitReceipt(f.http, after)).toEqual(result)
  expect(await saveCrewVisitEvidence(f.http, after, allowed, unavailable)).toEqual(result)
  expect(unavailable).toHaveBeenCalledOnce()
  expect(f.objects()).toHaveLength(2)
})

it('requires the same physical area for a conclusive comparison even when the case, visit and subject match', async () => {
  const f = await fixture(),
    input = f.input()
  const before = await saveCrewVisitEvidence(f.http, input, allowed)
  if (!before.ok) throw Error('missing before photo')
  const after = await saveCrewVisitEvidence(
    f.http,
    { ...f.input(images[1]), phase: 'after', beforeMediaId: before.evidence.mediaId },
    allowed,
    async () => ({ verdict: 'clean', sameArea: false, observation: 'The contractor photographed another counter.' }),
  )
  expect(after).toMatchObject({ ok: true, evidence: { comparison: { verdict: 'unclear', sameArea: false } } })
})

type Fixture = Awaited<ReturnType<typeof fixture>>
async function finish(f: Fixture) {
  await submitCrewAction(
    f.http,
    f.contractorId,
    f.ticketId,
    { kind: 'report', outcome: 'done', note: 'Visit completed.' },
    randomUUID(),
    allowed,
  )
  expect(f.http.engine.world().tickets[f.ticketId]?.status).toBe('done_unconfirmed')
}
function review(f: Fixture, caseId = f.c1) {
  return crewVisitForGuestReview(f.http, f.contractorId, f.ticketId, caseId)
}

it('reviews the completed working visit after replay without letting the crew upload or read another case', async () => {
  const f = await fixture(),
    before = f.input()
  expect(review(f)).toEqual(before.scope)
  const saved = await saveCrewVisitEvidence(f.http, before, allowed)
  if (!saved.ok) throw Error('missing before photo')
  const staleWorld = f.http.engine.world()
  const otherScope = review(f, f.c2)
  expect(otherScope?.visitId).not.toBe(before.scope.visitId)
  await finish(f)
  expect(crewVisitForGuestReview(f.http, f.contractorId, f.ticketId, f.c1, staleWorld)).toBeUndefined()
  expect(currentCrewVisit(f.http, f.contractorId, f.ticketId, f.c1)).toBeUndefined()
  expect(await saveCrewVisitEvidence(f.http, before, allowed)).toMatchObject({ ok: false, reason: 'forbidden' })
  await f.restart()
  expect(review(f)).toEqual(before.scope)
  expect((await readCrewVisitPhoto(f.http, review(f)!, saved.evidence.mediaId))?.evidence).toEqual(saved.evidence)
  expect(await readCrewVisitPhoto(f.http, review(f, f.c2)!, saved.evidence.mediaId)).toBeUndefined()
  expect(crewVisitForGuestReview(f.http, asId('another-member'), f.ticketId, f.c1)).toBeUndefined()
  const foreign = await f.create('another-job', [f.c2])
  expect(crewVisitForGuestReview(f.http, f.contractorId, foreign, f.c1)).toBeUndefined()
  const changedBooking = {
    ...f.http,
    directory: {
      ...f.http.directory,
      getReservation: () => ({ ...f.stay, guestId: asId<typeof f.stay.guestId>('replacement') }),
    },
  }
  expect(crewVisitForGuestReview(changedBooking, f.contractorId, f.ticketId, f.c1)).toBeUndefined()
  const moved = {
    ...f.http,
    directory: {
      ...f.http.directory,
      getReservation: () => ({ ...f.stay, unitId: asId<typeof f.stay.unitId>('another-flat') }),
    },
  }
  expect(crewVisitForGuestReview(moved, f.contractorId, f.ticketId, f.c1)).toBeUndefined()
  f.clock.set(new Date(f.stay.checkOut))
  expect(review(f)).toBeUndefined()
})

it('only returns the newest completed incarnation after a return visit and closes review on a reopened case or job', async () => {
  const f = await fixture(),
    original = f.input().scope
  await finish(f)
  await f.http.engine.submit([
    { actor, payload: { type: 'ticket.reopened', ticketId: f.ticketId, reason: 'Return visit' } },
  ])
  expect(review(f)).toBeUndefined()
  await f.http.engine.submit([
    { actor, payload: { type: 'ticket.accepted', ticketId: f.ticketId, contractorId: f.contractorId } },
  ])
  const second = f.input().scope
  expect(second.visitId).not.toBe(original.visitId)
  await finish(f)
  expect(review(f)).toEqual(second)
  await f.http.engine.submit([
    { actor, payload: { type: 'case.resolved', caseId: f.c1, confirmedBy: 'staff' } },
    { actor, payload: { type: 'case.reopened', caseId: f.c1, reason: 'guest_reported_again' } },
  ])
  expect(f.http.engine.world().tickets[f.ticketId]?.status).toBe('done_unconfirmed')
  expect(review(f)).toBeUndefined()
})

it.each([
  'missing receipt',
  'wrong receipt signer',
  'wrong report signer',
  'wrong ticket',
  'superseded receipt',
] as const)('rejects completion with %s', async (invalid) => {
  const f = await fixture()
  const contractor = { kind: 'contractor', contractorId: f.contractorId } as const
  const sourceMessageId = asId<MessageId>(randomUUID())
  if (invalid !== 'missing receipt') {
    const ticketId = invalid === 'wrong ticket' ? await f.create('foreign-report', [f.c1]) : f.ticketId
    await f.http.engine.submit([
      {
        actor: invalid === 'wrong receipt signer' ? actor : contractor,
        payload: {
          type: 'contractor.message_received',
          contractorId: f.contractorId,
          ticketId,
          messageId: sourceMessageId,
          text: 'done',
          wasVoice: false,
          mediaIds: [],
          channelMessageId: randomUUID(),
        },
      },
    ])
  }
  if (invalid === 'superseded receipt')
    await f.http.engine.submit([
      {
        actor,
        payload: {
          type: 'ticket.scheduled',
          ticketId: f.ticketId,
          source: 'staff',
          window: { from: isoTime(f.clock.now()), to: isoTime(new Date(+f.clock.now() + 60000)) },
        },
      },
    ])
  await f.http.engine.submit([
    {
      actor: invalid === 'wrong report signer' ? actor : contractor,
      payload: {
        type: 'ticket.work_reported',
        contractorId: f.contractorId,
        ticketId: f.ticketId,
        sourceMessageId,
        outcome: 'done',
        details: { note: 'Done.' },
        confidence: 1,
      },
    },
  ])
  expect(f.http.engine.world().tickets[f.ticketId]?.status).toBe('done_unconfirmed')
  expect(review(f)).toBeUndefined()
})

it('rejects a completion superseded by a window edit or ticket merger even if status stays done_unconfirmed', async () => {
  const f = await fixture()
  await finish(f)
  const from = isoTime(f.clock.now()),
    to = isoTime(new Date(+f.clock.now() + 60000))
  await f.http.engine.submit([
    {
      actor,
      payload: {
        type: 'ticket.updated',
        ticketId: f.ticketId,
        changes: { window: { from, to } },
        reason: 'changed after completion',
      },
    },
  ])
  expect(review(f)).toBeUndefined()
  const another = await f.create('second-completed', [f.c1, f.c2]),
    otherFixture = { ...f, ticketId: another }
  await finish(otherFixture)
  expect(review(otherFixture)).toBeDefined()
  const ticket = f.http.engine.world().tickets[another]!
  await f.http.engine.submit([
    {
      actor,
      payload: {
        type: 'ticket.merged',
        survivorTicketId: another,
        mergedTicketIds: [f.ticketId],
        scope: ticket.scope,
        reason: 'related work',
      },
    },
  ])
  expect(review(otherFixture)).toBeUndefined()
  expect(review(f)).toBeUndefined()
})

it('uses only the released photo of the requested room in the completed single-case visit after restart', async () => {
  const f = await fixture(true)
  const read = (area?: 'bathroom' | 'kitchen') => {
    const world = f.http.engine.world()
    return guestReviewPhoto(f.http, world.cases[f.c1]!, area, world)
  }
  const internal = await saveCrewVisitEvidence(f.http, f.input(), allowed)
  expect(internal.ok).toBe(true)
  expect(read()).toBeUndefined()
  const released = await saveCrewVisitEvidence(f.http, { ...f.input(images[1]), guestReviewRoom: 'bathroom', subject: 'Sink' }, allowed)
  if (!released.ok) throw Error('missing approved before photo')
  await finish(f)
  await f.restart()
  expect(currentCrewVisit(f.http, f.contractorId, f.ticketId, f.c1)).toBeUndefined()
  expect(read('bathroom')).toMatchObject({caseId:f.c1, ticketId:f.ticketId, mediaId:released.evidence.mediaId, sha256:released.evidence.sha256,
    visitId:released.evidence.visitId, contractorId:f.contractorId, room:'bathroom', subject:'Sink'})
  expect(read('kitchen')).toBeUndefined()
})
