import { describe, expect, it, vi } from 'vitest'
import { asId, type CaseState, type LiveCleanlinessComparison, type PerceptionModel, type ReferenceMedia } from '@core/contracts'
import { CLEAN_TINY_JPEG, SAMPLE_JPEG } from '@adapters/gemini/media-samples'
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
  const world = () => ({ ...engine.world(), cases: { [id]: c } })
  const stored = await deps.media.put({ bytes: SAMPLE_JPEG, mime: 'image/jpeg', kind: 'photo', origin: 'reference', capturedLive: false })
  const approved: ReferenceMedia = { mediaId: stored.id, room: 'bathroom basin', source: 'cleaning', takenAt: stored.createdAt, cleaningComparisonApproved: true }
  const unit = deps.directory.getUnit(stay.unitId)!
  const refs: ReferenceMedia[] = [approved]
  const directory = { ...deps.directory, getUnit: () => ({ ...unit, referenceMedia: refs }) }
  const result: LiveCleanlinessComparison = { sameArea: true, verdict: 'dirty', observation: 'A dark mark on enamel.' }
  const model = vi.fn<NonNullable<PerceptionModel['compareCleaningPair']>>(async () => result)
  const screenFrame = vi.fn(async () => true)
  const sink = createLiveSink({
    media: deps.media, logger, uploadValidator: deps.security.uploadValidator,
    cleaningComparison: { screenFrame, clock: deps.clock, directory, redactor: deps.security.redactor, perception: { ...deps.models.perception, compareCleaningPair: model } },
    host: () => ({ world, submit: engine.submit, completeLiveSession: engine.completeLiveSession }),
  })
  let active = true
  const input = { caseRef: id, sessionId: 'live-current', jpeg: CLEAN_TINY_JPEG, referenceMediaId: stored.id as string | undefined, active: () => active }
  function confirm(value: string, inferred = false) {
    c = { ...c, facts: { ...c.facts, 'cleanliness.issue': {
      key: asId('cleanliness.issue'), value, provenance: inferred ? 'inferred' : 'guest_confirmed', at: stored.createdAt,
    } } }
  }
  return { deps, id, screenFrame, stored, approved, refs, result, model, input, compare: sink.compareCleanliness!, confirm,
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
