import { describe, expect, it } from 'vitest'
import { asId, isoTime } from '@core/contracts'
import type { CaseId, LiveCleanlinessComparison, LiveInspectionResult, MediaId, TicketCreated, TicketId } from '@core/contracts'
import { ticketPhase } from '../../reconciler/tickets'
import { absorbLiveResult } from './live'
import { Harness, openCase, S01, testDeps } from './test-support'

const id = asId<CaseId>('case-inspection')
const photo = asId<MediaId>('approved-washbasin')
const current = { area: 'Waschbecken', observation: 'Schmutz am Beckenrand' }
const dirty: LiveCleanlinessComparison = { verdict: 'dirty', sameArea: true, referenceMediaId: photo, referencePurpose: 'clean_reference', observation: current.observation }
const clean: LiveCleanlinessComparison = { ...dirty, verdict: 'clean', observation: 'Kein Schmutz im sichtbaren Bereich.' }

function fixture() {
  const deps = testDeps()
  const directory = deps.directory
  deps.directory = { ...directory, getUnit: unitId => {
    const unit = directory.getUnit(unitId)
    return unit && unitId === S01.unitId ? { ...unit, referenceMedia: [{ mediaId: photo, room: current.area,
      takenAt: isoTime(new Date('2026-11-01Z')), source: 'cleaning', cleaningComparisonApproved: true }] } : unit
  } }
  const h = new Harness(deps)
  h.given(...openCase({ ...S01, caseId: id, language: 'de', playbookId: 'cleanliness' }))
  let sequence = 0
  const inspect = (comparison: LiveCleanlinessComparison) => {
    const sessionId = 'inspection-' + ++sequence
    h.given({ type: 'live.session_started', caseId: id, sessionId })
    const result: LiveInspectionResult = { sessionId, caseRef: id, startedAt: deps.clock.now().toISOString(),
      endedAt: deps.clock.now().toISOString(), endReason: 'complete', facts: [], transcript: [], selfHelp: [],
      stills: [], clips: [], missingEvidence: [], summary: [], cleanlinessComparison: comparison }
    const events = absorbLiveResult(h.world, id, result, { stills: [], clips: [] }, deps)
    return h.submit(...events.map(e => e.payload))
  }
  const jobs = () => Object.values(h.world.tickets)
  const finish = (ticketId: TicketId) => h.given({ type: 'ticket.work_reported', ticketId,
    contractorId: asId('crew'), outcome: 'done', details: { workDone: 'Gereinigt' }, sourceMessageId: asId('done'), confidence: 1 })
  return { h, inspect, jobs, finish }
}

describe('live comparison into cleaning work', () => {
  it('acknowledges the visible clean area without filing work or resolving the complaint', () => {
    const { inspect, jobs, h } = fixture()
    expect(inspect(clean)).toContainEqual(expect.objectContaining({ type: 'agent.message_sent', text: expect.stringMatching(/gezeigten Bereich/) }))
    expect(jobs()).toHaveLength(0)
    expect(h.world.cases[id].resolution.reportedWorked).toBeUndefined()
  })

  it('asks for the specified view on a mismatch or missing approved reference', () => {
    const { inspect, jobs } = fixture()
    for (const variant of [{ sameArea: false }, { referenceMediaId: 'other-unit' }, { referencePurpose: undefined }]) {
      const events = inspect({ ...dirty, ...variant, nextView: 'Zeigst du den Rand des Waschbeckens?' })
      expect(events).toContainEqual(expect.objectContaining({ type: 'agent.message_sent', text: expect.stringContaining('Rand des Waschbeckens') }))
    }
    expect(jobs()).toHaveLength(0)
  })

  it('keeps independently visible dirt actionable when comparison is inconclusive', () => {
    const { inspect, jobs } = fixture()
    inspect({ verdict: 'unclear', sameArea: false, observation: 'Kein Vorherbild verfügbar.', currentDirt: current })
    expect(jobs()).toHaveLength(1)
    expect(jobs()[0].brief.problem).toContain(current.observation)
  })

  it('files one job for the stay, keeps access private, and reuses it on another inspection', () => {
    const { inspect, jobs, h } = fixture()
    inspect(dirty)
    inspect(dirty)
    expect(jobs()).toHaveLength(1)
    expect(jobs()[0]).toMatchObject({ caseIds: [id], team: 'cleaning', needsAccess: true,
      scope: { level: 'reservation', ...S01 }, brief: { access: { mode: 'unknown' } } })
    expect(ticketPhase(h.world, h.deps).some(e => e.payload.type === 'ticket.closed')).toBe(false)
  })

  it('creates just one follow-up after work was reported and asks the guest to verify clean work', () => {
    const { inspect, jobs, h, finish } = fixture()
    inspect(dirty)
    finish(jobs()[0].id)
    h.at('2026-11-28T10:00:00Z')
    inspect(dirty)
    inspect(dirty)
    expect(jobs()).toHaveLength(2)
    expect(jobs()[0].status).toBe('done_unconfirmed')
    const before = inspect(clean)
    expect(before.some(e => e.type === 'resolution.check_sent')).toBe(false)
    finish(jobs()[1].id)
    h.at('2026-11-28T11:00:00Z')
    const after = inspect(clean)
    expect(after).toContainEqual(expect.objectContaining({ type: 'resolution.check_sent', ticketIds: jobs().map(t => t.id) }))
    expect(after.some(e => e.type === 'resolution.reported' || e.type === 'case.resolved')).toBe(false)
  })

  it('keeps a different case or unit ticket outside the comparison', () => {
    const { inspect, jobs, h } = fixture()
    const original = inspect(dirty).find((e): e is TicketCreated => e.type === 'ticket.created')!
    const foreign = asId<TicketId>('foreign-job')
    h.given({ ...original, ticketId: foreign, team: 'maintenance', scope: { ...S01, level: 'reservation', unitId: asId('other-unit') } })
    const count = jobs().length
    const after = inspect({ ...dirty, sourceTicketId: foreign, referencePurpose: 'before_work' })
    expect(jobs()).toHaveLength(count)
    expect(after.some(e => e.type === 'resolution.check_sent' || e.type === 'agent.message_sent')).toBe(false)
  })
})
