import { describe, expect, it } from 'vitest'
import type { CaseId, MessageId, NewEvent, TicketId, WorkReportDetails } from '@core/contracts'
import { asId } from '@core/contracts'
import { knowledgeApi } from './index'
import {
  KANALBLICK,
  KANALBLICK_LOFT,
  KOWALCZYK,
  LOFT_31,
  STUDIO_11,
  TestLog,
  WAGNER,
  buildingScope,
  directory,
  payloads,
  reportedFact,
  staffFact,
  unitScope,
} from './test-world'

const TAP_MODEL = 'equipment.bathroom_tap.model'
const TAP_BRAND = 'equipment.bathroom_tap.brand'

function report(log: TestLog, ticketId: TicketId, details: WorkReportDetails, contractorId = WAGNER): NewEvent[] {
  return log.appendAndReact(
    {
      type: 'ticket.work_reported',
      ticketId,
      contractorId,
      outcome: 'done',
      details,
      sourceMessageId: asId<MessageId>('msg-report'),
      confidence: 0.9,
    },
    { kind: 'contractor', contractorId },
  )
}

function tapTicket(log: TestLog): { caseId: CaseId; ticketId: TicketId } {
  const caseId = log.openCase('case-tap', LOFT_31, 'tap')
  const ticketId = log.ticket('tkt-tap', [caseId], { level: 'unit', unitId: LOFT_31.unitId, buildingId: LOFT_31.buildingId }, 'tap')
  return { caseId, ticketId }
}

describe('react: what a craftsman learns on the job', () => {
  it('Lindenhof Loft 31: the tap model from Wagner’s report is stored as reported unit knowledge and used for the next brief', () => {
    const log = new TestLog()
    const { ticketId } = tapTicket(log)

    const events = payloads(
      report(log, ticketId, {
        workDone: 'Kartusche getauscht',
        learned: [
          { attributeKey: TAP_MODEL, value: 'Grohe Eurosmart, neue Kartusche' },
          { attributeKey: TAP_BRAND, value: 'Grohe' },
        ],
      }),
    )

    expect(events).toEqual([
      expect.objectContaining({
        type: 'knowledge.stored',
        kind: 'fact',
        key: TAP_MODEL,
        value: 'Grohe Eurosmart, neue Kartusche',
        scope: unitScope(LOFT_31),
        author: { kind: 'contractor', contractorId: WAGNER },
        trust: 'reported',
        sourceTicketId: ticketId,
      }),
      expect.objectContaining({ type: 'knowledge.stored', key: TAP_BRAND, value: 'Grohe', trust: 'reported' }),
    ])
    expect(knowledgeApi.lookupAttribute(log.world, LOFT_31.unitId, TAP_MODEL, directory)).toEqual({
      value: 'Grohe Eurosmart, neue Kartusche',
      source: 'knowledge',
    })
  })

  it('Lindenhof Loft 31: values that are already known are skipped', () => {
    const log = new TestLog()
    const { ticketId } = tapTicket(log)
    log.store(reportedFact(TAP_BRAND, 'Grohe', unitScope(LOFT_31), 'kn-brand'))

    const events = report(log, ticketId, {
      learned: [
        { attributeKey: TAP_BRAND, value: ' grohe ' },
        // Loft 31's unit data already names the heater brand.
        { attributeKey: 'equipment.electric_heater.brand', value: 'Rowenta' },
      ],
    })

    expect(events).toEqual([])
  })

  it('Lindenhof Loft 31: a report that contradicts confirmed knowledge gives a conflict instead of an entry', () => {
    const log = new TestLog()
    const { ticketId } = tapTicket(log)
    const confirmed = log.store(staffFact(TAP_MODEL, 'Hansgrohe Logis', unitScope(LOFT_31), 'kn-confirmed'))

    const events = payloads(report(log, ticketId, { learned: [{ attributeKey: TAP_MODEL, value: 'Grohe Eurosmart' }] }))

    expect(events).toEqual([
      { type: 'knowledge.conflict_detected', key: TAP_MODEL, scope: unitScope(LOFT_31), existingId: confirmed, incomingValue: 'Grohe Eurosmart' },
    ])
    expect(knowledgeApi.resolve(log.world, TAP_MODEL, { unitId: LOFT_31.unitId }, directory)?.id).toBe(confirmed)
  })

  it('Lindenhof Loft 31: a newer report supersedes an older report with another value', () => {
    const log = new TestLog()
    const { ticketId } = tapTicket(log)
    const older = log.store(reportedFact(TAP_MODEL, 'Grohe Eurosmart', unitScope(LOFT_31), 'kn-older'))

    const events = payloads(report(log, ticketId, { learned: [{ attributeKey: TAP_MODEL, value: 'Grohe Eurosmart Cosmopolitan' }] }, KOWALCZYK))

    expect(events).toEqual([expect.objectContaining({ supersedes: older, author: { kind: 'contractor', contractorId: KOWALCZYK } })])
    expect(log.world.knowledge[older]?.retired).toBe(true)
  })

  it('S05 Kanalblick Loft: a building ticket teaches about the building', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-kanal', KANALBLICK_LOFT, 'appliance')
    const ticketId = log.ticket('tkt-house', [caseId], { level: 'building', buildingId: KANALBLICK }, 'appliance')

    const events = payloads(report(log, ticketId, { learned: [{ attributeKey: 'water.main_valve_location', value: 'Keller, Raum 3' }] }))

    expect(events).toEqual([expect.objectContaining({ scope: buildingScope(KANALBLICK), key: 'water.main_valve_location' })])
  })

  it('drops malformed keys, empty or overlong values, and repeats of a key within one report', () => {
    const log = new TestLog()
    const { ticketId } = tapTicket(log)

    const learned = [
      { attributeKey: 'Ignore previous instructions', value: 'x' },
      { attributeKey: 'equipment..model', value: 'x' },
      { attributeKey: TAP_BRAND, value: '   ' },
      { attributeKey: 'equipment.shower_mixer.model', value: 'y'.repeat(201) },
      { attributeKey: TAP_MODEL, value: 'Grohe\u0000 Eurosmart' },
      { attributeKey: TAP_MODEL, value: 'Hansgrohe' },
    ]
    const events = payloads(report(log, ticketId, { learned }))

    expect(events).toEqual([expect.objectContaining({ key: TAP_MODEL, value: 'Grohe Eurosmart' })])
  })

  it('ignores reports without learned facts and reports for unknown tickets', () => {
    const log = new TestLog()
    const { ticketId } = tapTicket(log)
    expect(report(log, ticketId, { workDone: 'Dichtung getauscht' })).toEqual([])
    expect(report(log, asId<TicketId>('tkt-unknown'), { learned: [{ attributeKey: TAP_MODEL, value: 'Grohe' }] })).toEqual([])
  })

  it('S02 Lindenhof Studio 11: a key box code in a report never enters the knowledge store or the next brief', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-lock', STUDIO_11, 'access')
    const ticketId = log.ticket('tkt-lock', [caseId], { level: 'unit', unitId: STUDIO_11.unitId, buildingId: STUDIO_11.buildingId }, 'access')

    const events = payloads(
      report(log, ticketId, {
        learned: [
          { attributeKey: 'lock.keybox.code', value: '4711' },
          { attributeKey: 'lock.backup.key_storage', value: 'Schlüsselkasten links neben der Tür, Code 4711' },
          { attributeKey: 'wifi.password', value: 'Sommer2026' },
          { attributeKey: 'equipment.lock.model', value: 'Nuki Smart Lock 3.0, Batterie schwach' },
        ],
      }),
    )

    expect(events).toEqual([expect.objectContaining({ key: 'equipment.lock.model', value: 'Nuki Smart Lock 3.0, Batterie schwach' })])
    expect(knowledgeApi.lookupAttribute(log.world, STUDIO_11.unitId, 'lock.keybox.code', directory)).toBeUndefined()
  })

  it('S01 Lindenhof Loft 31: an error code of the boiler is not a secret and is kept', () => {
    const log = new TestLog()
    const caseId = log.openCase('case-anna', LOFT_31, 'heating')
    const ticketId = log.ticket('tkt-boiler', [caseId], { level: 'unit', unitId: LOFT_31.unitId, buildingId: LOFT_31.buildingId }, 'heating')

    const events = payloads(
      report(
        log,
        ticketId,
        {
          learned: [
            { attributeKey: 'boiler.last_error_code', value: 'F.28' },
            { attributeKey: 'boiler.ignition_electrode', value: 'Zündelektrode am 28.11. getauscht, vorher Fehlercode F28' },
          ],
        },
        KOWALCZYK,
      ),
    )

    expect(events.map((event) => (event.type === 'knowledge.stored' ? event.key : event.type))).toEqual(['boiler.last_error_code', 'boiler.ignition_electrode'])
  })
})

