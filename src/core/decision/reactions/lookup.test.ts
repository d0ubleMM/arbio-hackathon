import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type {
  BuildingId,
  CaseClassified,
  CaseId,
  EventPayload,
  FactValue,
  IsoTime,
  KnowledgeId,
  KnowledgeStored,
  MessageId,
  PlannedJob,
  ReservationId,
  StaffId,
  UnitId,
} from '@core/contracts'
import { playbookApi } from '@core/playbook'
import { seedPlaybooks } from '@data/seed'
import { RESERVATION_FACTS } from './lookup'
import { Harness, S02, S06, S09, fact, ofType, openCase } from './test-support'

const DANIEL = asId<CaseId>('case_s02')
const HENRIK = asId<CaseId>('case_s09')
const HENRIK_DOOR = asId<CaseId>('case_s09_door')
const HOFFMANN = asId<CaseId>('case_s06_late')
const BERGER = asId<CaseId>('case_s06_early')
const DOG = asId<CaseId>('case_s13')
const LENA = asId<StaffId>('80204b2637f39f058f9823c3')
/** S13: the guest booked into Lindenhof Balcony 21 from 3 December asks whether the dog may come. */
const S13 = { reservationId: asId<ReservationId>('rsv-972e641d2606'), unitId: asId<UnitId>('unt-6afae923ccc8') }

/** The looked-up facts the reactions asserted, by key. Every one must come from a lookup, as a system fact. */
function lookedUp(produced: EventPayload[]): Record<string, FactValue> {
  const facts: Record<string, FactValue> = {}
  for (const event of ofType(produced, 'facts.asserted')) {
    expect(event.source).toBe('lookup')
    for (const assertion of event.assertions) {
      expect(assertion.provenance).toBe('system')
      facts[assertion.key] = assertion.value
    }
  }
  return facts
}

function classified(caseId: CaseId, playbookId: string): CaseClassified {
  return { type: 'case.classified', caseId, playbookId, category: playbookId, confidence: 0.9, model: { provider: 'mock', model: 'rules' } }
}

function knowledge(id: string, key: string, value: string, unitId: UnitId, buildingId: BuildingId): KnowledgeStored {
  return {
    type: 'knowledge.stored',
    knowledgeId: asId<KnowledgeId>(id),
    kind: 'fact',
    key,
    value,
    scope: { level: 'unit', unitId, buildingId },
    author: { kind: 'staff', staffId: LENA },
    trust: 'confirmed',
  }
}

function repairJob(status: PlannedJob['status']): EventPayload {
  return {
    type: 'job.updated',
    job: {
      id: 'job_s06_tap',
      unitId: S06.unitId,
      department: 'maintenance',
      name: 'Bathroom tap drips',
      status,
      scheduledAt: asId<IsoTime>('2026-11-28T12:00:00.000Z'),
      assignees: [],
    },
    change: status === 'finished' ? 'finished' : 'created',
    by: 'Property Management',
  }
}

describe('looked-up facts: unit data and the booking', () => {
  it('S02: Studio 11, late arrival today: the access case learns that Daniel arrives today and how the doors of the flat work', () => {
    const h = new Harness()
    const produced = h.submit(...openCase({ caseId: DANIEL, ...S02, language: 'en', playbookId: 'access' }))
    expect(lookedUp(produced)).toEqual({
      'lock.type': 'smart_lock',
      'lock.backup.key_storage': 'keybox',
      'stay.arrives_today': true,
      // The booked check-in is 15:00; "tonight" is the booking's, as for the proactive layer.
      'stay.arrives_tonight': false,
      'stay.nights_remaining': 3,
    })
    // Lock battery and device state are the proactive layer's facts: not guessed here.
    expect(h.world.cases[DANIEL]?.facts['access.lock_battery_low']).toBeUndefined()
    expect(h.world.cases[DANIEL]?.facts['stay.arrives_today']).toMatchObject({ value: true, provenance: 'system' })
    // A second classification into the same playbook asserts nothing new.
    expect(h.submit(classified(DANIEL, 'access'))).toEqual([])
  })

  it('S02: after midnight the booking facts move with the clock when Daniel writes again; once he is in, he no longer arrives', () => {
    const h = new Harness()
    h.submit(...openCase({ caseId: DANIEL, ...S02, language: 'en', playbookId: 'access' }))
    // 00:15 in Berlin: "I found the box in the bike room. Which code?"
    const message: EventPayload = { type: 'guest.message_received', caseId: DANIEL, messageId: asId<MessageId>('m_box'), text: 'I found the box. Which code?', via: 'chat', mediaIds: [] }
    expect(lookedUp(h.at('2026-11-28T23:15:00.000Z').submit(message))).toEqual({ 'stay.arrives_today': false, 'stay.nights_remaining': 2 })
    expect(h.submit({ ...message, messageId: asId<MessageId>('m_again') })).toEqual([])

    const arrived = new Harness()
    arrived.submit(...openCase({ caseId: DANIEL, ...S02, language: 'en', playbookId: 'access' }))
    expect(lookedUp(arrived.at('2026-11-28T22:47:00.000Z').submit({ type: 'stay.changed', reservationId: S02.reservationId, change: 'arrived' }))).toEqual({
      'stay.arrives_today': false,
      'stay.nights_remaining': 2,
    })
    expect(arrived.submit({ type: 'stay.changed', reservationId: S02.reservationId, change: 'arrived' })).toEqual([])
  })

  it('S13: the dog question in Lindenhof Balcony 21 starts from what the flat allows: no pets', () => {
    const h = new Harness()
    const buildingId = h.deps.directory.getUnit(S13.unitId)?.buildingId
    expect(buildingId).toBeDefined()
    if (buildingId === undefined) return
    const produced = h.submit(...openCase({ caseId: DOG, ...S13, buildingId, language: 'de', playbookId: 'pets' }))
    // pets.building_forbidden is not in the unit data: it stays missing, so the agent asks the back office once.
    expect(lookedUp(produced)).toEqual({ 'pets.allowed': false, 'pets.max': 0 })
  })

  it('S09: Henrik’s wifi case knows the installed router, a FRITZ!Box and not the Vodafone Station of the auto-reply, and the 12 booked nights', () => {
    const h = new Harness()
    // The auto-reply's mistake, read by perception, is replaced by the unit data; a colleague's statement would not be.
    const produced = h.submit(...openCase({ caseId: HENRIK, ...S09, language: 'en', playbookId: 'wifi' }, [fact('wifi.router_model', 'Vodafone Station')]))
    expect(lookedUp(produced)).toEqual({ 'wifi.router_model': 'FRITZ!Box 5590 Fiber', 'reservation.nights': 12 })
    expect(h.world.cases[HENRIK]?.facts['wifi.router_model']).toMatchObject({ value: 'FRITZ!Box 5590 Fiber', provenance: 'system' })

    // A colleague says another box is installed now: a later lookup (a new classification, stored knowledge) keeps it.
    h.submit({ type: 'facts.asserted', caseId: HENRIK, assertions: [fact('wifi.router_model', 'FRITZ!Box 7590', 'staff_stated')], source: 'staff_answer' })
    expect(h.submit(classified(HENRIK, 'wifi'))).toEqual([])
    expect(h.submit(knowledge('kn_router', 'equipment.router.note', 'Checked by Lena', S09.unitId, S09.buildingId))).toEqual([])
    expect(h.world.cases[HENRIK]?.facts['wifi.router_model']).toMatchObject({ value: 'FRITZ!Box 7590', provenance: 'staff_stated' })
  })

  it('S06: Hofgarten Top 7: the late check-out sees that Berger arrives the same day; her early check-in sees that she arrives today and no repair is planned', () => {
    const h = new Harness()
    const late = h.submit(...openCase({ caseId: HOFFMANN, reservationId: S06.lateReservationId, unitId: S06.unitId, buildingId: S06.buildingId, language: 'de', playbookId: 'late_checkout' }))
    // Whether the departure cleaning starts too early is the proactive layer's finding, not a lookup.
    expect(lookedUp(late)).toEqual({ 'checkout.time': '10:00', 'stay.same_day_arrival': true })
    const early = h.submit(...openCase({ caseId: BERGER, reservationId: S06.earlyReservationId, unitId: S06.unitId, buildingId: S06.buildingId, language: 'de', playbookId: 'early_checkin' }))
    // The fee rule is not in the unit data: it stays missing until the back office answers.
    expect(lookedUp(early)).toEqual({ 'stay.arrives_today': true, 'early_checkin.repair_planned': false })
  })

  it('S06: a repair planned before Berger’s arrival turns repair_planned on, its end turns it off again, each once', () => {
    const h = new Harness()
    h.submit(...openCase({ caseId: BERGER, reservationId: S06.earlyReservationId, unitId: S06.unitId, buildingId: S06.buildingId, language: 'de', playbookId: 'early_checkin' }))
    const planned = h.submit(repairJob('not_started'))
    expect(ofType(planned, 'facts.asserted')).toMatchObject([{ caseId: BERGER }])
    expect(lookedUp(planned)).toEqual({ 'early_checkin.repair_planned': true })
    expect(h.submit(repairJob('not_started'))).toEqual([])
    expect(lookedUp(h.submit(repairJob('finished')))).toEqual({ 'early_checkin.repair_planned': false })
  })

  it('S06: the back office’s answer on the early check-in fee, stored as knowledge for the flat, reaches the waiting case once', () => {
    const h = new Harness()
    h.submit(...openCase({ caseId: BERGER, reservationId: S06.earlyReservationId, unitId: S06.unitId, buildingId: S06.buildingId, language: 'de', playbookId: 'early_checkin' }))
    const rule = 'Free from 12:00 if the flat is ready, otherwise 30 EUR'
    expect(lookedUp(h.submit(knowledge('kn_fee', 'early_checkin.fee_rule', rule, S06.unitId, S06.buildingId)))).toEqual({ 'early_checkin.fee_rule': rule })
    expect(h.submit(knowledge('kn_fee_again', 'early_checkin.fee_rule', rule, S06.unitId, S06.buildingId))).toEqual([])
  })
})

describe('looked-up facts: never a secret, never past a person, never a key the table does not know', () => {
  it('S09: a knowledge answer that carries the key box code never becomes a fact; the same answer without the code does', () => {
    const answered = (value: string): { produced: EventPayload[]; h: Harness } => {
      const h = new Harness()
      h.submit(...openCase({ caseId: HENRIK_DOOR, ...S09, language: 'en', playbookId: 'access' }))
      return { produced: h.submit(knowledge('kn_box', 'lock.backup.key_storage', value, S09.unitId, S09.buildingId)), h }
    }
    const withCode = answered('Key box in the bike room, code 4711')
    expect(withCode.produced).toEqual([])
    expect(JSON.stringify(withCode.h.world.cases[HENRIK_DOOR]?.facts)).not.toContain('4711')
    expect(lookedUp(answered('Key box in the bike room').produced)).toEqual({ 'lock.backup.key_storage': 'Key box in the bike room' })
  })

  it('S02: a resolved case and a case without a playbook look nothing up', () => {
    const h = new Harness()
    h.given(...openCase({ caseId: DANIEL, ...S02, language: 'en', playbookId: 'access' }), { type: 'case.resolved', caseId: DANIEL, confirmedBy: 'guest' })
    expect(h.submit(classified(DANIEL, 'access'))).toEqual([])
    expect(h.submit({ type: 'stay.changed', reservationId: S02.reservationId, change: 'arrived' })).toEqual([])
    const unclassified = new Harness()
    expect(unclassified.submit(...openCase({ caseId: DANIEL, ...S02, language: 'en', playbookId: null }))).toEqual([])
  })

  it('every reservation-sourced fact of the seed playbooks has a row in the table, derived here or owned by someone named', () => {
    const declared = new Set(
      playbookApi
        .parse(seedPlaybooks)
        .all.flatMap((playbook) => playbook.facts)
        .filter((spec) => spec.source === 'reservation')
        .map((spec) => spec.key),
    )
    expect([...declared].filter((key) => !Object.hasOwn(RESERVATION_FACTS, key))).toEqual([])
  })
})
