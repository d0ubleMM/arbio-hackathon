import { describe, expect, it } from 'vitest'
import { asId, isoTime } from '@core/contracts'
import type { CaseId, ContractorId, LiveCleanlinessComparison, LiveInspectionResult, MediaId, TicketCreated, TicketId } from '@core/contracts'
import { ticketCreated } from '../../state/fixtures'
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
    const payloads = events.map(e => e.payload)
    return [...payloads, ...h.submit(...payloads)]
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

  it.each(['before photo arrives', 'before photo unavailable', 'different surface', 'different room', 'completed clean', 'closed clean'] as const)(
    'matches an open cleaning finding when the reference changes: %s', scenario => {
      const { h, inspect, jobs, finish } = fixture()
      const sourceId = asId<TicketId>('source-visit')
      const crewId = asId<ContractorId>('source-crew')
      const area = 'bathroom'
      const observation = 'Dust on the basin next to the faucet.'
      h.given(ticketCreated(sourceId, [id], { team: 'maintenance', scope: { level: 'reservation', ...S01 } }),
        { type: 'ticket.accepted', ticketId: sourceId, contractorId: crewId })
      Object.assign(h.world.tickets[sourceId], { visitEvidence: [{ caseId: id, ticketId: sourceId, contractorId: crewId,
        visitId: 'visit-before', phase: 'before', kind: 'photo', mediaId: 'crew-photo', subject: area,
        recordedAt: '2026-11-28T09:05:00.000Z' }] })
      const standalone: LiveCleanlinessComparison = { verdict: 'unclear', sameArea: false, observation: 'No baseline.',
        currentDirt: { area: scenario === 'different room' ? 'kitchen' : area,
          observation: scenario === 'different surface' ? 'Dust on the floor by the door.' : observation } }
      const backed: LiveCleanlinessComparison = { verdict: 'dirty', sameArea: true, observation,
        currentDirt: { area, observation }, referencePurpose: 'before_work', sourceTicketId: sourceId, referenceMediaId: 'crew-photo' }
      const first = scenario === 'before photo unavailable' ? backed : standalone
      const second = first === backed ? standalone : backed
      const cleaning = () => jobs().filter(ticket => ticket.team === 'cleaning')
      inspect(first)
      const existing = cleaning()[0]!
      if (scenario === 'completed clean') {
        finish(existing.id)
        h.at('2026-11-28T11:00:00Z')
      } else if (scenario === 'closed clean') {
        h.given({ type: 'ticket.closed', ticketId: existing.id, reason: 'guest_confirmed' })
      }
      inspect(second)
      inspect(second)
      if (scenario === 'before photo arrives' || scenario === 'before photo unavailable') {
        expect(cleaning().map(ticket => ticket.id)).toEqual([existing.id])
      } else {
        expect(cleaning()).toHaveLength(2)
      }
    },
  )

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

  it('matches phase, job, stay and incarnation for a maintenance crew’s before photo', () => {
    const { inspect, jobs, h, finish } = fixture()
    const sample = inspect(dirty).find((e): e is TicketCreated => e.type === 'ticket.created')!
    const sourceId = asId<TicketId>('maintenance-job')
    const tech = asId<ContractorId>('crew-test')
    h.given({ ...sample, ticketId: sourceId, team: 'maintenance', category: 'heating',
      scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
      derivedFrom: { playbookId: 'heating', playbookVersion: 1, workRuleId: 'heater_visit' } })
    h.given({ type: 'ticket.accepted', ticketId: sourceId, contractorId: tech })
    const evidence = { caseId: id, ticketId: sourceId, contractorId: tech, visitId: 'visit-2', subject: 'Heizkörper',
      kind: 'photo', phase: 'before', mediaId: 'before-this-visit', recordedAt: '2026-11-28T09:05:00.000Z' }
    Object.assign(h.world.tickets[sourceId], { visitEvidence: [
      { ...evidence, mediaId: 'old-before', visitId: 'visit-1' }, evidence,
      { ...evidence, mediaId: 'after-this-visit', phase: 'after' },
    ] })
    finish(sourceId)
    h.at('2026-11-28T11:00:00Z')
    for (const ref of ['old-before', 'after-this-visit', 'not-on-the-job']) {
      const observed = inspect({ ...dirty, referencePurpose: 'before_work', sourceTicketId: sourceId, referenceMediaId: ref })
      expect(observed).toContainEqual(expect.objectContaining({ type: 'live.session_completed',
        cleanlinessComparison: expect.objectContaining({ verdict: 'unclear' }) }))
      expect(jobs()).toHaveLength(2)
    }
    const stillDirty = { ...clean, referencePurpose: 'before_work' as const, sourceTicketId: sourceId,
      referenceMediaId: evidence.mediaId, currentDirt: { area: 'Heizkörper', observation: 'Der Schmutz ist noch sichtbar.' } }
    inspect(stillDirty)
    inspect(stillDirty)
    expect(jobs()).toHaveLength(3)
    expect(jobs().filter(t => t.team === 'cleaning')).toHaveLength(2)
    expect(h.world.tickets[sourceId].status).toBe('done_unconfirmed')
  })

  it('uses the active cleaning job when its own before photograph was shown', () => {
    const { inspect, jobs, h } = fixture()
    inspect(dirty)
    const job = jobs()[0]
    const tech = asId<ContractorId>('crew-test')
    h.given({ type: 'ticket.accepted', ticketId: job.id, contractorId: tech })
    Object.assign(h.world.tickets[job.id], { visitEvidence: [{ caseId: id, ticketId: job.id, contractorId: tech,
      visitId: 'first', subject: current.area, kind: 'photo', phase: 'before', mediaId: 'before-this-visit', recordedAt: '2026-11-28T09:05:00.000Z' }] })
    inspect({ ...dirty, referencePurpose: 'before_work', sourceTicketId: job.id, referenceMediaId: 'before-this-visit' })
    expect(jobs()).toHaveLength(1)
    const kitchen = { ...dirty, verdict: 'unclear' as const, sameArea: false, referencePurpose: 'before_work' as const,
      sourceTicketId: job.id, referenceMediaId: 'before-this-visit', currentDirt: { area: 'Küchenboden', observation: 'Essensreste am Boden.' } }
    inspect(kitchen)
    inspect(kitchen)
    expect(jobs()).toHaveLength(2)
    expect(jobs()[1].brief.problem).toEqual(['Küchenboden', 'Essensreste am Boden.'])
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
