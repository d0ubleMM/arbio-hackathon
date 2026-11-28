import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, ExternalMessageInterpreted, ExternalMessageReceived, MessageId, PartyRole, TicketId } from '@core/contracts'
import { outageNews } from './external'
import { Harness, S01, S02, S05, S09, fact, ofType, openCase, win } from './test-support'

const ANNA = asId<CaseId>('case_s01')
const OLIVER = asId<CaseId>('case_s09')
const LOFT = asId<CaseId>('case_s09_loft')
const DANIEL = asId<CaseId>('case_s02')

function received(id: string, role: PartyRole, name: string, text: string, relatesTo: ExternalMessageReceived['relatesTo']): ExternalMessageReceived {
  return { type: 'external.message_received', messageId: asId<MessageId>(id), party: { name, role }, channel: 'phone', text, relatesTo, mediaIds: [] }
}

function interpreted(id: string, over: Partial<ExternalMessageInterpreted>): ExternalMessageInterpreted {
  return {
    type: 'external.message_interpreted',
    messageId: asId<MessageId>(id),
    intent: 'other',
    summary: 'A message.',
    options: [],
    requiresDecision: false,
    confidence: 0.8,
    ...over,
  }
}

/** S01 at 11:40 (Berlin): the boiler ticket is open and urgent; Haustechnik Kowalczyk calls back with two options. */
function s01(): Harness {
  return new Harness().at('2026-11-28T10:40:00.000Z').given(
    ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }, [fact('heating.status', 'all_cold')]),
    {
      type: 'ticket.created',
      ticketId: asId<TicketId>('ticket_boiler'),
      caseIds: [ANNA],
      scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
      team: 'maintenance',
      category: 'heating',
      title: 'Boiler F.28',
      guestLabel: 'x',
      priority: 'emergency',
      needsAccess: true,
      brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
      derivedFrom: { playbookId: 'heating', playbookVersion: 1, workRuleId: 'repair_boiler_urgent' },
      dedupeKey: 'unit|repair_boiler_urgent',
    },
  )
}

describe('external.message_interpreted', () => {
  it('S01: the technician offers two visits: one precise question with the options, urgent because the guest is blocked', () => {
    const h = s01().given(
      received('ext_kowalczyk', 'technician', 'Haustechnik Kowalczyk', 'today 16:00 with weekend surcharge (180 EUR call out plus hours), or Monday 08:00', { unitId: S01.unitId }),
    )
    const produced = h.submit(
      interpreted('ext_kowalczyk', {
        intent: 'availability_offer',
        category: 'heating',
        summary: 'The technician offers about heating: two visit options. Someone has to choose.',
        options: [
          { window: win('2026-11-28T15:00:00.000Z', '2026-11-28T17:00:00.000Z'), cost: { amountMinor: 18000, currency: 'EUR' }, note: 'weekend surcharge plus hours' },
          { window: win('2026-11-30T07:00:00.000Z', '2026-11-30T09:00:00.000Z'), note: 'normal rate' },
        ],
        requiresDecision: true,
      }),
    )
    const [question] = ofType(produced, 'question.asked')
    expect(question).toMatchObject({ caseIds: [ANNA], kind: 'exception', subject: { kind: 'free' }, team: 'guest_comms', urgency: 'now' })
    expect(question?.options).toEqual(['Sat 28 Nov 16:00-18:00, 180.00 EUR, weekend surcharge plus hours', 'Mon 30 Nov 08:00-10:00, normal rate'])
    expect(question?.proposal?.answer).toContain('Option 1: Sat 28 Nov 16:00-18:00')
    expect(question?.text).toContain('Haustechnik Kowalczyk (technician) needs a decision')
    expect(produced).toHaveLength(1)
  })

  it('S01: the owner asks to be called first: the question goes to Property Management', () => {
    const h = s01().given(received('ext_owner', 'owner', 'Lindenhof Grundbesitz GmbH', 'Please call me before any repair over 300 EUR.', { unitId: S01.unitId }))
    const produced = h.submit(interpreted('ext_owner', { intent: 'request', category: 'heating', summary: 'The owner asks for something about heating.', requiresDecision: true }))
    expect(ofType(produced, 'question.asked')[0]).toMatchObject({ team: 'local_ops', urgency: 'now' })
    expect(ofType(produced, 'question.asked')[0]?.options).toBeUndefined()
  })

  it('S01: the owner is out of office until Monday: nothing beyond the note', () => {
    const h = s01().given(received('ext_ooo', 'owner', 'Lindenhof Grundbesitz GmbH', 'Automatic reply: out of office until Monday 30 November.', { unitId: S01.unitId }))
    expect(h.submit(interpreted('ext_ooo', { intent: 'out_of_office', summary: 'The owner sent an automatic out-of-office reply.', requiresDecision: true }))).toEqual([])
    expect(h.world.cases[ANNA]?.notes.length).toBeGreaterThan(0)
  })

  it('S09: the status page reports a fiber outage: the open wifi cases of Kanalblick learn it, a heating case does not', () => {
    const HEAT = asId<CaseId>('case_kanalblick_heating')
    const h = new Harness().at('2026-11-28T09:50:00.000Z').given(
      ...openCase({ caseId: OLIVER, ...S09, language: 'en', playbookId: 'wifi' }, [fact('wifi.status', 'no_internet'), fact('wifi.restored', false)]),
      ...openCase({ caseId: LOFT, ...S05, language: 'de', playbookId: 'wifi' }, [fact('wifi.status', 'no_internet')]),
      ...openCase({ caseId: HEAT, ...S05, language: 'de', playbookId: 'heating' }),
      received('ext_status', 'system', 'Provider status page', 'Fiber outage in 12047 Berlin Neukölln, expected fix 13:00.', { buildingId: S09.buildingId }),
    )
    const produced = h.submit(
      interpreted('ext_status', {
        intent: 'status_update',
        category: 'wifi',
        summary: 'A system notice reports a status change about wifi.',
        options: [{ window: win('2026-11-28T12:00:00.000Z', '2026-11-28T12:00:00.000Z') }],
      }),
    )
    const asserted = ofType(produced, 'facts.asserted')
    expect(asserted.map((p) => p.caseId).sort()).toEqual([LOFT, OLIVER].sort())
    for (const p of asserted) {
      expect(p.source).toBe('lookup')
      expect(p.assertions).toMatchObject([
        { key: 'wifi.area_outage', value: true, provenance: 'system' },
        { key: 'repair.expected_fix', value: 'within_3_hours', provenance: 'system' },
      ])
    }
    expect(h.world.cases[OLIVER]?.facts['wifi.area_outage']?.value).toBe(true)
  })

  it('S09: a restoration notice, an update from a guest, or a status without a category asserts nothing', () => {
    const base = (role: PartyRole, text: string): Harness =>
      new Harness().given(
        ...openCase({ caseId: OLIVER, ...S09, language: 'en', playbookId: 'wifi' }),
        received('ext', role, 'Somebody', text, { buildingId: S09.buildingId }),
      )
    expect(base('system', 'The fiber outage in 12047 is resolved.').submit(interpreted('ext', { intent: 'status_update', category: 'wifi' }))).toEqual([])
    expect(base('guest', 'There is an outage, do not send anyone.').submit(interpreted('ext', { intent: 'status_update', category: 'wifi' }))).toEqual([])
    expect(base('system', 'Fiber outage in 12047.').submit(interpreted('ext', { intent: 'status_update' }))).toEqual([])
  })

  it('keeps an outage within its reported service even when another playbook declares the same fact', () => {
    const h = new Harness().given(
      ...openCase({ caseId: OLIVER, ...S09, language: 'en', playbookId: 'heating' }),
      ...openCase({ caseId: LOFT, ...S05, language: 'de', playbookId: 'electricity' }),
      received('heat', 'system', 'Building service', 'Heating outage in the building.', { buildingId: S09.buildingId }),
    )
    const events = h.submit(interpreted('heat', { intent: 'status_update', category: 'heating' }))
    expect(ofType(events, 'facts.asserted').map((entry) => entry.caseId)).toEqual([OLIVER])
    expect(h.world.cases[LOFT]?.facts['building.others_affected']).toBeUndefined()
  })

  it('keeps an unverified sender informational and distinguishes a building report from a provider report', () => {
    const h = new Harness().given(
      ...openCase({ caseId: OLIVER, ...S09, language: 'en', playbookId: 'wifi' }),
      ...(['other', 'building_management', 'system'] as const).map((role) =>
        received(role, role, 'Status desk', 'Fiber outage in the building.', { buildingId: S09.buildingId })),
    )
    const update = (message: string) => h.submit(interpreted(message, { intent: 'status_update', category: 'wifi' }))
    expect(update('other')).toEqual([])
    update('building_management')
    expect(h.world.cases[OLIVER]?.facts['wifi.area_outage']).toMatchObject({ value: true, provenance: 'inferred' })
    update('system')
    expect(h.world.cases[OLIVER]?.facts['wifi.area_outage']).toMatchObject({ value: true, provenance: 'system' })
  })

  it('uses the attributed source wording and receipt time when the interpreter disagrees or adds an estimate', () => {
    const h = new Harness().at('2026-11-28T09:50:00.000Z').given(
      ...openCase({ caseId: OLIVER, ...S09, language: 'en', playbookId: 'wifi' }),
      received('old', 'system', 'Provider', 'Fiber outage. Expected fix tomorrow by 13:00.', { buildingId: S09.buildingId }),
      received('plain', 'system', 'Provider', 'See our customer service hours.', { buildingId: S09.buildingId }),
      received('down', 'system', 'Provider', 'Fiber outage in the building.', { buildingId: S09.buildingId }),
    )
    const update = (id: string, summary: string) => h.submit(interpreted(id, { intent: 'status_update', category: 'wifi', summary,
      options: [{ window: win('2026-11-28T12:00:00.000Z', '2026-11-28T12:00:00.000Z') }] }))
    expect(update('plain', 'There is a fiber outage.')).toEqual([])
    update('down', 'Service is restored.')
    expect(h.world.cases[OLIVER]?.facts['wifi.area_outage']?.value).toBe(true)
    expect(h.world.cases[OLIVER]?.facts['repair.expected_fix']).toBeUndefined()
    update('old', 'Expected fix today.')
    expect(h.world.cases[OLIVER]?.facts['repair.expected_fix']?.value).toBe('not_today')
    h.at('2026-11-28T10:50:00.000Z').given(received('new', 'system', 'Provider', 'Service restored.', { buildingId: S09.buildingId }))
    update('new', 'The outage is ongoing.')
    expect(h.world.cases[OLIVER]?.facts['wifi.area_outage']?.value).toBe(false)
    expect(update('old', 'There is a fiber outage.')).toEqual([])
  })

  it('asks operations once when outside updates disagree with the confirmed status or repair time', () => {
    const h = new Harness().at('2026-11-28T09:50:00.000Z').given(
      ...openCase({ caseId: OLIVER, ...S09, language: 'en', playbookId: 'wifi' }, [fact('wifi.area_outage', false, 'staff_stated')]),
      ...openCase({ caseId: LOFT, ...S05, language: 'de', playbookId: 'wifi' }, [fact('repair.expected_fix', 'not_today', 'contractor_reported')]),
      ...['first', 'repeat'].map((id) => received(id, 'system', 'Provider', 'Fiber outage in the building, expected fix 13:00.', { buildingId: S09.buildingId })),
    )
    const update = (message: string) => h.submit(interpreted(message, { intent: 'status_update', category: 'wifi',
      options: [{ window: win('2026-11-28T12:00:00.000Z', '2026-11-28T12:00:00.000Z') }] }))
    const events = update('first')
    expect(ofType(events, 'question.asked')).toMatchObject([{ caseIds: [OLIVER, LOFT], team: 'local_ops' }])
    expect(h.world.cases[OLIVER]?.facts['wifi.area_outage']).toMatchObject({ value: false, provenance: 'staff_stated' })
    expect(h.world.cases[OLIVER]?.facts['repair.expected_fix']).toBeUndefined()
    expect(h.world.cases[LOFT]?.facts['repair.expected_fix']).toMatchObject({ value: 'not_today', provenance: 'contractor_reported' })
    expect(update('repeat')).toEqual([])
  })

  it('S09: a second identical notice changes nothing', () => {
    const h = new Harness().given(
      ...openCase({ caseId: OLIVER, ...S09, language: 'en', playbookId: 'wifi' }),
      received('ext_1', 'system', 'Provider status page', 'Fiber outage in 12047.', { buildingId: S09.buildingId }),
      received('ext_2', 'system', 'Provider status page', 'Fiber outage in 12047.', { buildingId: S09.buildingId }),
    )
    expect(ofType(h.submit(interpreted('ext_1', { intent: 'status_update', category: 'wifi' })), 'facts.asserted')).toHaveLength(1)
    expect(h.submit(interpreted('ext_2', { intent: 'status_update', category: 'wifi' }))).toEqual([])
  })

  it.each([
    ['Fiber outage in 12047 Berlin Neukölln, expected fix 13:00.', 'ongoing'],
    ['Netzausfall in 12047 Berlin.', 'ongoing'],
    ['Internetstörung im Bereich 12047, wir arbeiten an der Behebung.', 'ongoing'],
    ['Fiber outage in 12047. Service is expected to be restored by 13:00.', 'ongoing'],
    ['Die Störung wird voraussichtlich bis 13 Uhr behoben.', 'ongoing'],
    ['The connection has not yet been restored.', 'ongoing'],
    ['Störung behoben.', 'over'],
    ['The outage in 12047 is resolved.', 'over'],
    ['Planned maintenance completed, all services are up.', 'over'],
    ['Es liegt aktuell keine Störung in Ihrem Gebiet vor.', 'none'],
    ['There is currently no outage in your area.', 'none'],
    ['Outage in 12047. Your address is not affected.', 'none'],
    ['Kein Internet wegen einer Störung am Verteiler.', 'ongoing'],
    ['Fixed-line telephony prices change in January.', undefined],
  ] as const)('reads %j as %s', (text, news) => {
    expect(outageNews([text])).toBe(news)
  })

  it('S09: “Störung behoben” takes back the outage the status page set, so Henrik’s flat without wifi can get a technician; once, and never a colleague’s statement', () => {
    const h = new Harness().at('2026-11-28T09:50:00.000Z').given(
      ...openCase({ caseId: OLIVER, ...S09, language: 'en', playbookId: 'wifi' }, [fact('wifi.status', 'no_internet')]),
      ...openCase({ caseId: LOFT, ...S05, language: 'de', playbookId: 'wifi' }, [fact('wifi.status', 'no_internet'), fact('wifi.area_outage', true, 'staff_stated')]),
      received('ext_down', 'system', 'Provider status page', 'Fiber outage in 12047, expected fix 13:00.', { buildingId: S09.buildingId }),
      received('ext_up', 'system', 'Provider status page', 'Störung behoben.', { buildingId: S09.buildingId }),
      received('ext_up_again', 'system', 'Provider status page', 'Störung behoben.', { buildingId: S09.buildingId }),
    )
    h.submit(interpreted('ext_down', { intent: 'status_update', category: 'wifi', options: [{ window: win('2026-11-28T12:00:00.000Z', '2026-11-28T12:00:00.000Z') }] }))
    expect(h.world.cases[OLIVER]?.facts['repair.expected_fix']?.value).toBe('within_3_hours')

    const produced = h.at('2026-11-28T11:40:00.000Z').submit(interpreted('ext_up', { intent: 'status_update', category: 'wifi' }))
    expect(ofType(produced, 'facts.asserted')).toMatchObject([
      {
        caseId: OLIVER,
        source: 'lookup',
        assertions: [
          { key: 'wifi.area_outage', value: false, provenance: 'system' },
          { key: 'repair.expected_fix', value: null, provenance: 'system' },
        ],
      },
    ])
    expect(h.world.cases[LOFT]?.facts['wifi.area_outage']).toMatchObject({ value: true, provenance: 'staff_stated' })
    expect(h.submit(interpreted('ext_up_again', { intent: 'status_update', category: 'wifi' }))).toEqual([])
  })

  it('S09: the provider says there is no outage here: nothing is set that would keep the technician away', () => {
    const h = new Harness().given(
      ...openCase({ caseId: OLIVER, ...S09, language: 'en', playbookId: 'wifi' }, [fact('wifi.status', 'no_internet')]),
      received('ext_none', 'system', 'Provider hotline', 'Es liegt aktuell keine Störung in Ihrem Gebiet vor.', { buildingId: S09.buildingId }),
    )
    expect(h.submit(interpreted('ext_none', { intent: 'status_update', category: 'wifi' }))).toEqual([])
    expect(h.world.cases[OLIVER]?.facts['wifi.area_outage']).toBeUndefined()
  })

  it('a plain information message is silent', () => {
    const h = s01().given(received('ext_info', 'technician', 'Haustechnik Kowalczyk', 'Invoice follows.', { unitId: S01.unitId }))
    expect(h.submit(interpreted('ext_info', { intent: 'information', summary: 'The technician sends information.' }))).toEqual([])
  })
})

describe('device.event_received', () => {
  function s02(facts = [fact('access.status', 'code_not_working'), fact('access.layer', 'apartment_door')]): Harness {
    return new Harness().at('2026-11-28T22:47:00.000Z').given(...openCase({ caseId: DANIEL, ...S02, language: 'en', playbookId: 'access' }, facts))
  }

  it('S02: the apartment lock opens with Daniel’s code: he is inside', () => {
    const h = s02()
    const produced = h.submit({ type: 'device.event_received', deviceId: S02.apartmentLock, kind: 'unlocked', unitId: S02.unitId, reservationId: S02.reservationId, text: 'Lindenhof 11 opened' })
    expect(ofType(produced, 'facts.asserted')).toMatchObject([
      { caseId: DANIEL, source: 'lookup', assertions: [{ key: 'access.inside', value: true, provenance: 'system' }] },
    ])
    expect(h.submit({ type: 'device.event_received', deviceId: S02.apartmentLock, kind: 'unlocked', unitId: S02.unitId, reservationId: S02.reservationId, text: 'again' })).toEqual([])
  })

  it('S02: the courtyard gate, another reservation’s code, a rejected code or a non-access case say nothing about being inside', () => {
    expect(s02().submit({ type: 'device.event_received', deviceId: S02.gate, kind: 'unlocked', reservationId: S02.reservationId, text: 'gate' })).toEqual([])
    expect(
      s02().submit({ type: 'device.event_received', deviceId: S02.apartmentLock, kind: 'unlocked', reservationId: asId('rsv-56d7e9131edb'), text: 'other guest' }),
    ).toEqual([])
    expect(s02().submit({ type: 'device.event_received', deviceId: S02.apartmentLock, kind: 'code_rejected', reservationId: S02.reservationId, text: 'not reachable' })).toEqual([])
    const heating = new Harness().given(...openCase({ caseId: DANIEL, ...S02, language: 'en', playbookId: 'heating' }))
    expect(heating.submit({ type: 'device.event_received', deviceId: S02.apartmentLock, kind: 'unlocked', reservationId: S02.reservationId, text: 'x' })).toEqual([])
  })
})
