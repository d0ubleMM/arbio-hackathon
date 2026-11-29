import { describe, expect, it, vi } from 'vitest'
import { asId, type CaseState, type LiveCleanlinessComparison, type PerceptionModel, type ReferenceMedia, type TicketState } from '@core/contracts'
import { CLEAN_TINY_JPEG, SAMPLE_JPEG } from '@adapters/gemini/media-samples'
import { ticketFixture } from '@core/policy/policy.fixtures'
import { canReviewCompletedWork, type ApprovedBeforeWorkPhoto, type CleaningComparisonDeps } from './live-cleaning-reference'
import { createEngineWithIo } from './engine'
import { createLiveSink } from './live-sink'
import { fakeIo, inHouseReservation, testDeps } from './test-support'

async function setup() {
  const { deps, logger } = testDeps()
  const engine = createEngineWithIo(deps, fakeIo())
  const stay = inHouseReservation(deps)
  const id = await engine.openCase({ reservationId: stay.id, channel: 'web' })
  let c: CaseState = { ...engine.world().cases[id]!, language: 'de', playbookId: 'cleanliness',
    liveSession: { status: 'started', sessionId: 'live-current', openPoints: [], missingEvidence: [] } }
  const tickets = { ...engine.world().tickets }
  const world = () => ({ ...engine.world(), cases: { [id]: c }, tickets })
  const beforeWork = vi.fn<NonNullable<CleaningComparisonDeps['beforeWork']>>()
  function addJob(over: Partial<TicketState> = {}) {
    const job = ticketFixture('accepted', { id: deps.ids.next('ticket'), team: 'cleaning', contractorId: asId('cleaner'),
      caseIds: [id], scope: { level: 'unit', unitId: c.unitId, buildingId: c.buildingId }, ...over })
    c = { ...c, ticketIds: [...c.ticketIds, job.id] }
    tickets[job.id] = job
    return job
  }
  const stored = await deps.media.put({ bytes: SAMPLE_JPEG, mime: 'image/jpeg', kind: 'photo', origin: 'reference', capturedLive: false })
  const approved: ReferenceMedia = { mediaId: stored.id, room: 'bathroom basin', source: 'cleaning', takenAt: stored.createdAt, cleaningComparisonApproved: true }
  const unit = deps.directory.getUnit(stay.unitId)!
  const refs: ReferenceMedia[] = [approved]
  const directory = { ...deps.directory, getUnit: () => ({ ...unit, referenceMedia: refs }) }
  const result: LiveCleanlinessComparison = { sameArea: true, verdict: 'dirty', observation: 'A dark mark on enamel.' }
  const model = vi.fn<NonNullable<PerceptionModel['compareCleaningPair']>>(async () => result)
  const screenFrame = vi.fn<CleaningComparisonDeps['screenFrame']>(async () => true)
  const cleaningComparison = { beforeWork, screenFrame, clock: deps.clock, directory, redactor: deps.security.redactor,
    perception: { ...deps.models.perception, compareCleaningPair: model } }
  const sink = createLiveSink({
    media: deps.media, logger, uploadValidator: deps.security.uploadValidator, cleaningComparison,
    host: () => ({ world, eventsOfCase: engine.eventsOfCase, submit: engine.submit, completeLiveSession: engine.completeLiveSession }),
  })
  let active = true
  const input = { caseRef: id, sessionId: 'live-current', jpeg: CLEAN_TINY_JPEG, referenceMediaId: stored.id as string | undefined, active: () => active }
  function confirm(value: string, inferred = false) {
    c = { ...c, facts: { ...c.facts, 'cleanliness.issue': {
      key: asId('cleanliness.issue'), value, provenance: inferred ? 'inferred' : 'guest_confirmed', at: stored.createdAt,
    } } }
  }
  return { deps, id, stay, beforeWork, addJob, cleaningComparison, world, screenFrame, stored, approved, refs, result, model, input, compare: sink.compareCleanliness!, confirm,
    revoke() { active = false }, update(patch: Partial<CaseState>) { c = { ...c, ...patch } } }
}

describe('current camera view and the approved reference of the same stay', () => {
  it('supplies two sanitised photos and returns server-selected provenance without persisting the preview', async () => {
    const f = await setup()
    const put = vi.spyOn(f.deps.media, 'put')
    expect(await f.compare(f.input)).toMatchObject({ verdict: 'dirty', sameArea: true, referenceMediaId: f.stored.id, referencePurpose: 'clean_reference' })
    const [call] = f.model.mock.calls[0]!
    expect(call.current.mediaId).not.toBe(call.reference?.mediaId)
    expect(call.reference?.bytes).not.toEqual(SAMPLE_JPEG)
    expect(call.current.bytes).toEqual(CLEAN_TINY_JPEG)
    expect(put).not.toHaveBeenCalled()
  })

  it.each(['inactive', 'session change', 'wrong case', 'wrong playbook', 'wrong unit reference', 'unapproved', 'ambiguous', 'guest upload', 'modified bytes'] as const)(
    'returns unclear before calling the model for %s', async (scenario) => {
      const f = await setup()
      const input = { ...f.input }
      if (scenario === 'inactive') f.revoke()
      if (scenario === 'session change') input.sessionId = 'other'
      if (scenario === 'wrong case') input.caseRef = asId('other')
      if (scenario === 'wrong playbook') f.update({ playbookId: 'wifi' })
      if (scenario === 'wrong unit reference') input.referenceMediaId = 'other-media'
      if (scenario === 'unapproved') delete f.approved.cleaningComparisonApproved
      if (scenario === 'ambiguous') f.refs.push({ ...f.approved })
      if (scenario === 'guest upload') vi.spyOn(f.deps.media, 'getMeta').mockResolvedValue({ ...f.stored, origin: 'guest', caseId: f.id })
      if (scenario === 'modified bytes') vi.spyOn(f.deps.media, 'read').mockResolvedValue(CLEAN_TINY_JPEG)
      expect(await f.compare(input)).toMatchObject({ verdict: 'unclear', sameArea: false })
      expect(f.model).not.toHaveBeenCalled()
    })

  it('stops after consent or scope changes while reading or interpreting the pictures', async () => {
    const f = await setup()
    vi.spyOn(f.deps.media, 'read').mockImplementationOnce(async () => { delete f.approved.cleaningComparisonApproved; return SAMPLE_JPEG })
    expect((await f.compare(f.input)).verdict).toBe('unclear')
    expect(f.model).not.toHaveBeenCalled()
    f.approved.cleaningComparisonApproved = true
    f.model.mockImplementationOnce(async input => {
      expect(input.active?.()).toBe(true)
      f.revoke()
      expect(input.active?.()).toBe(false)
      return f.result
    })
    expect(await f.compare(f.input)).toMatchObject({ verdict: 'unclear', sameArea: false })
  })

  it('refuses a clean reference slot from a different room of the same apartment', async () => {
    const f = await setup()
    f.confirm('kitchen_dirty')
    expect(await f.compare(f.input)).toMatchObject({ verdict: 'unclear', sameArea: false })
    expect(f.model).not.toHaveBeenCalled()
  })

  it('treats an unmatched image as unclear and returns only an independently observed confirmed area', async () => {
    const f = await setup()
    f.input.referenceMediaId = undefined
    expect((await f.compare(f.input)).verdict).toBe('unclear')
    expect(f.model).not.toHaveBeenCalled()
    f.confirm('bathroom_dirty', true)
    expect((await f.compare(f.input)).verdict).toBe('unclear')
    expect(f.model).not.toHaveBeenCalled()
    f.confirm('bathroom_dirty')
    f.result.currentDirt = { area: 'bathroom', observation: 'Clearly visible dirt on the basin.' }
    expect(await f.compare(f.input)).toMatchObject({ verdict: 'unclear', sameArea: false, currentDirt: f.result.currentDirt })
    const [call] = f.model.mock.calls[0]!
    expect(call.targetArea).toBe('bathroom')
    expect(call.reference).toBeUndefined()
    f.result.currentDirt.area = 'kitchen'
    expect(await f.compare(f.input)).not.toHaveProperty('currentDirt')
    f.input.referenceMediaId = f.stored.id
    f.result.currentDirt.area = 'bathroom'
    f.result.nextView = 'Show the basin and its tap together.'
    f.result.sameArea = false
    const wrongArea = await f.compare(f.input)
    expect(wrongArea).toMatchObject({ verdict: 'unclear', sameArea: false, nextView: f.result.nextView })
    expect(wrongArea).not.toHaveProperty('currentDirt')
    f.result.sameArea = true
    f.result.verdict = 'clean'
    expect(await f.compare(f.input)).not.toHaveProperty('currentDirt')
  })

  it.each([['de', 'Für diese Stelle ist kein passendes Vergleichsfoto verfügbar.'], ['en', 'No matching reference photo is available for this spot.']] as const)(
    'explains a missing reference only to the active guest in %s', async (language, message) => {
      const f = await setup()
      f.update({ language })
      const input = { ...f.input, referenceMediaId: undefined }
      expect(await f.compare(input)).toEqual({ verdict: 'unclear', sameArea: false, observation: message })
      f.confirm('bathroom_dirty')
      f.result.currentDirt = { area: 'bathroom', observation: 'Marked dirt is visible.' }
      expect(await f.compare(input)).toMatchObject({ observation: message, currentDirt: f.result.currentDirt })
      expect((await f.compare({ ...input, referenceMediaId: 'unknown' })).observation).not.toBe(message)
      f.revoke()
      expect((await f.compare(input)).observation).not.toBe(message)
    })

  it('redacts both observations and the next suggested view for the current reservation', async () => {
    const f = await setup()
    const email = 'guest@example.com'
    f.confirm('bathroom_dirty')
    f.result.observation = 'On the edge by ' + email
    f.result.currentDirt = { area: 'bathroom', observation: 'Stain close to ' + email }
    f.result.nextView = 'Show the wall next to ' + email
    const verdict = await f.compare(f.input)
    expect(verdict.verdict).toBe('dirty')
    expect(verdict.currentDirt?.area).toBe('bathroom')
    expect(JSON.stringify(verdict)).not.toContain(email)
  })

  it('rechecks session ownership after local screening and declines a foreign slot even with a known current area', async () => {
    const f = await setup()
    f.confirm('bathroom_dirty')
    expect(await f.compare({ ...f.input, referenceMediaId: 'outside-the-unit' })).toMatchObject({ verdict: 'unclear' })
    expect(f.screenFrame).not.toHaveBeenCalled()
    f.screenFrame.mockImplementationOnce(async () => {
      f.update({ liveSession: { status: 'started', sessionId: 'replacement', openPoints: [], missingEvidence: [] } })
      return true
    })
    expect((await f.compare(f.input)).verdict).toBe('unclear')
    expect(f.model).not.toHaveBeenCalled()
  })

  it.each(['preview', 'reference', 'helper unavailable'] as const)('stops before the model on a local privacy hold for %s', async which => {
    const f = await setup()
    if (which === 'preview') f.screenFrame.mockResolvedValueOnce(false)
    else if (which === 'reference') f.screenFrame.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    else f.screenFrame.mockRejectedValueOnce(new Error('unavailable'))
    expect((await f.compare(f.input)).verdict).toBe('unclear')
    expect(f.model).not.toHaveBeenCalled()
  })
})

async function crewBefore() {
  const f = await setup()
  f.confirm('bathroom_dirty')
  f.input.referenceMediaId = undefined
  const job = f.addJob()
  const image = await f.deps.media.put({ bytes: SAMPLE_JPEG, mime: 'image/jpeg', kind: 'photo',
    origin: 'contractor', caseId: f.id, capturedLive: false })
  const photo: ApprovedBeforeWorkPhoto = { caseId: f.id, unitId: f.stay.unitId, ticketId: job.id, contractorId: job.contractorId!,
    visitId: 'current-visit', sha256: image.sha256, mediaId: image.id, mime: image.mime, room: 'bathroom', subject: 'sink' }
  f.beforeWork.mockImplementation(() => photo)
  return { ...f, image, job, photo }
}

describe('explicitly approved photo from the active cleaning visit', () => {
  it('binds the origin, digest, job and exact surface to a before-work pair', async () => {
    const f = await crewBefore()
    expect(await f.compare(f.input)).toMatchObject({ verdict: 'dirty', sameArea: true,
      referencePurpose: 'before_work', sourceTicketId: f.job.id, referenceMediaId: f.image.id })
    const [call] = f.model.mock.calls[0]!
    expect(call.reference).toMatchObject({ mediaId: f.image.id, mime: 'image/jpeg', room: 'bathroom', label: 'sink' })
    expect(call.reference?.bytes).not.toEqual(SAMPLE_JPEG)
    expect(f.screenFrame.mock.calls[1]?.[0]).toEqual(call.reference?.bytes)
    expect((await f.compare({ ...f.input, referenceMediaId: 'unknown' })).referenceMediaId).toBeUndefined()
    expect(f.model).toHaveBeenCalledTimes(1)
  })

  it.each(['second job', 'foreign case', 'foreign unit', 'wrong job', 'wrong contractor', 'wrong digest', 'wrong origin', 'other room', 'unapproved subject', 'visit changed'] as const)(
    'a %s never yields a before-work assessment', async scenario => {
      const f = await crewBefore()
      if (scenario === 'second job') f.addJob()
      if (scenario === 'foreign case') f.photo.caseId = asId('elsewhere')
      if (scenario === 'foreign unit') f.photo.unitId = asId('elsewhere')
      if (scenario === 'wrong job') f.photo.ticketId = asId('another-job')
      if (scenario === 'wrong contractor') f.job.contractorId = asId('another-cleaner')
      if (scenario === 'wrong digest') f.photo.sha256 = '1'.repeat(64)
      if (scenario === 'other room') f.photo.room = 'kitchen'
      if (scenario === 'unapproved subject') f.beforeWork.mockReturnValue(undefined)
      if (scenario === 'wrong origin') vi.spyOn(f.deps.media, 'getMeta').mockResolvedValue({ ...f.image, origin: 'guest' })
      if (scenario === 'visit changed') f.model.mockImplementationOnce(async input => {
        expect(input.active?.()).toBe(true)
        f.photo.visitId = 'new-visit'
        expect(input.active?.()).toBe(false)
        return f.result
      })
      const result = await f.compare(f.input)
      expect(result.verdict).toBe('unclear')
      expect(result.referencePurpose).toBeUndefined()
      expect(result.sourceTicketId).toBeUndefined()
      if (scenario !== 'visit changed') expect(f.model.mock.calls.every(([call]) => !call.reference)).toBe(true)
    })

  it('offers the completed-job tool only to the current guest call with a valid grant', async () => {
    const f = await crewBefore()
    const canReview = (session: string) => canReviewCompletedWork(f.cleaningComparison, f.world(), f.id, session)
    expect(canReview(f.input.sessionId)).toBe(false)
    f.job.status = 'done_unconfirmed'
    f.update({ playbookId: 'heating' })
    expect(canReview('another-call')).toBe(false)
    expect(canReview(f.input.sessionId)).toBe(true)
    f.beforeWork.mockReturnValue(undefined)
    expect(canReview(f.input.sessionId)).toBe(false)
  })

  it('uses the still-unconfirmed completed visit only while its own receipt is current', async () => {
    const f = await crewBefore()
    f.job.status = 'done_unconfirmed'
    expect(await f.compare(f.input)).toMatchObject({ verdict: 'dirty', sourceTicketId: f.job.id, referencePurpose: 'before_work' })
    f.result.verdict = 'clean'
    expect(await f.compare(f.input)).toMatchObject({ verdict: 'clean', sourceTicketId: f.job.id })
    f.beforeWork.mockReturnValue(undefined)
    expect((await f.compare(f.input)).sourceTicketId).toBeUndefined()
    f.beforeWork.mockReturnValue(f.photo)
    f.job.status = 'closed'
    expect((await f.compare(f.input)).sourceTicketId).toBeUndefined()
  })

  it.each(['multiple cases', 'building', 'merged', 'changed team', 'other ongoing job'] as const)(
    'never uses a completed receipt from %s', async reason => {
      const f = await crewBefore()
      f.job.status = 'done_unconfirmed'
      if (reason === 'multiple cases') f.job.caseIds.push(asId('second-case'))
      if (reason === 'building') f.job.scope = {level: 'building', buildingId: f.job.scope.buildingId}
      if (reason === 'merged') f.job.mergedInto = asId('merge')
      if (reason === 'changed team') f.job.team = 'finance'
      if (reason === 'other ongoing job') f.addJob()
      expect((await f.compare(f.input)).sourceTicketId).toBeUndefined()
      expect(f.model.mock.calls.every(([input]) => !input.reference)).toBe(true)
    })

  it('enables a maintenance case only for an approved surface of the completed job', async () => {
    const f = await crewBefore()
    f.update({ playbookId: 'heating' })
    f.job.team = 'maintenance'
    expect((await f.compare(f.input)).sourceTicketId).toBeUndefined()
    expect(f.model).not.toHaveBeenCalled()
    f.job.status = 'done_unconfirmed'
    expect(await f.compare(f.input)).toMatchObject({ verdict: 'dirty', referencePurpose: 'before_work', sourceTicketId: f.job.id })
    expect(f.model.mock.calls[0]![0].targetArea).toBeUndefined()
    expect((await f.compare({ ...f.input, referenceMediaId: f.approved.mediaId })).referenceMediaId).toBeUndefined()
    f.beforeWork.mockReturnValue(undefined)
    expect((await f.compare(f.input)).sourceTicketId).toBeUndefined()
    expect(f.model).toHaveBeenCalledTimes(1)
  })

  it('can compare the precise surface of this assigned job even with no prior room category', async () => {
    const f = await crewBefore()
    f.confirm('stains')
    f.result.currentDirt = { area: 'bathroom', observation: 'A visible stain.' }
    const outcome = await f.compare(f.input)
    expect(outcome).toMatchObject({ verdict: 'dirty', referencePurpose: 'before_work', sourceTicketId: f.job.id })
    expect(outcome.currentDirt).toBeUndefined()
    expect(f.model.mock.calls[0]![0].targetArea).toBeUndefined()
  })

  it('requires matching visible landmarks even with a valid before-work photo', async () => {
    const f = await crewBefore()
    f.result.sameArea = false
    f.result.nextView = 'Zeig bitte den Rand des Waschbeckens.'
    expect(await f.compare(f.input)).toMatchObject({ verdict: 'unclear', sameArea: false, nextView: f.result.nextView })
    expect((await f.compare(f.input)).referenceMediaId).toBeUndefined()
  })
})
