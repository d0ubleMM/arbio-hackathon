import { describe, expect, it } from 'vitest'
import { asId, type CaseId } from '@core/contracts'
import { briefForProvider } from '@server/engine/live-brief'
import { functionDeclarations, systemInstruction } from '../../../live/src/brain/gemini'
import { liveBrief } from '@core/decision/reactions/live'
import { Harness, S01, fact, openCase } from '@core/decision/reactions/test-support'

const caseId = asId<CaseId>('case-heating')

function providerBrief(scope: 'unit' | 'building', staleUnitScope = false, reportedUnit = false) {
  const h = new Harness()
  const stay = h.deps.directory.listReservations().find(r => h.deps.directory.getUnit(r.unitId)?.attributes['heating.scope'] === scope)!
  const unit = h.deps.directory.getUnit(scope === 'unit' ? S01.unitId : stay.unitId)!
  expect(unit.attributes['heating.scope']).toBe(scope)
  if (reportedUnit) h.deps.knowledge.lookupAttribute = () => ({ value: 'unit', source: 'knowledge' })
  h.given(...openCase({ caseId, unitId: unit.id, buildingId: unit.buildingId, reservationId: scope === 'unit' ? S01.reservationId : stay.id,
    playbookId: 'heating', language: 'de' }, [
    fact('heating.status', 'all_cold'), fact('heating.room_temperature_c', 16.5, 'guest_confirmed'),
    fact('heating.error_code', 'F.28'), fact('heating.reset_tried_today', false),
    ...(reportedUnit ? [fact('heating.scope', 'building', 'staff_stated')] : []),
    ...(staleUnitScope ? [fact('heating.scope', 'unit', 'system')] : []),
  ]),
  { type: 'live.session_offered', caseId, reason: 'media_unclear', openPoints: ['Zeig das Typenschild der Therme.'] })
  return briefForProvider(liveBrief(h.world, caseId, h.deps), caseId, text => text)
}

describe('equipment accessible during the guest heating call', () => {
  it.each([false, true])('uses building data even with an earlier private-system fact (%s)', stale => {
    const b = providerBrief('building', stale)
    expect(b.knownFacts.filter(f => f.key === 'heating.scope')).toEqual([{ key: 'heating.scope', value: 'building' }])
    expect(b.knownFacts).toContainEqual({ key: 'heating.room_temperature_c', value: 16.5 })
    expect(b.wantedEvidence.map(e => e.id)).toEqual(['room_heating_control'])
    expect(b.openPoints).not.toContain('Zeig das Typenschild der Therme.')
    expect([...b.knownFacts, ...b.wantedFacts].map(f => f.key)).not.toContain('heating.error_code')
    expect(b.wantedFacts.map(f => f.key)).not.toContain('heating.boiler_display')
    expect(b.wantedFacts.map(f => f.key)).not.toContain('heating.reset_tried_today')
    expect(b.selfHelp.map(s => s.id)).not.toContain('reset_boiler_once')
    for (const nativeAudio of [true, false]) {
      const instructions = systemInstruction(b, nativeAudio)
      expect(instructions).toContain('only the room thermostat or a radiator')
      expect(instructions).not.toContain('the pressure reading')
    }
    const phone = systemInstruction(b, true, true)
    expect(phone).toContain('audio-only call')
    expect(phone).toContain('what the room thermostat shows')
    expect(phone).not.toContain('For a camera check')
    const tools = JSON.stringify(functionDeclarations(b))
    expect(tools).toContain('room_heating_control')
    expect(tools).not.toMatch(/boiler_display|pressure_gauge|boiler_type_plate|reset_boiler_once/)
  })

  it('honours case-specific staff confirmation in preference to reported general knowledge', () => {
    const b = providerBrief('building', false, true)
    expect(b.knownFacts).toContainEqual({ key: 'heating.scope', value: 'building' })
    expect(b.wantedEvidence.map(e => e.id)).toEqual(['room_heating_control'])
    expect(b.selfHelp.map(s => s.id)).not.toContain('reset_boiler_once')
  })

  it('does not authorise additional boiler actions just from unit-level operation', () => {
    const b = providerBrief('unit')
    expect(b.knownFacts).toContainEqual({ key: 'heating.scope', value: 'unit' })
    expect(b.selfHelp.map(s => s.id)).not.toContain('reset_boiler_once')
  })

  it('keeps the private S01 boiler, including an available single reset and its own evidence', () => {
    const b = providerBrief('unit', true)
    expect(b.knownFacts.filter(f => f.key === 'heating.scope')).toEqual([{ key: 'heating.scope', value: 'unit' }])
    expect(systemInstruction(b, true, true)).not.toContain('centrally operated heating system')
    expect(b.knownFacts).toContainEqual({ key: 'heating.error_code', value: 'F.28' })
    expect(b.wantedEvidence.map(e => e.id)).toEqual(expect.arrayContaining(['boiler_display', 'pressure_gauge', 'boiler_type_plate']))
    expect(b.openPoints).toContain('Zeig das Typenschild der Therme.')
    expect(b.selfHelp.map(s => s.id)).toContain('reset_boiler_once')
  })
})
