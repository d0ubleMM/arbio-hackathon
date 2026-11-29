import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type {
  CaseId,
  CaseOpened,
  EventEnvelope,
  IsoTime,
  LiveDirectory,
  MessageId,
  Playbook,
  QuestionAsked,
  QuestionId,
  Reservation,
  ReservationId,
  StaffId,
  TicketCreated,
  TicketId,
  UnitId,
} from '@core/contracts'
import { playbookApi } from '@core/playbook'
import { seedReference } from '@data/seed'
import { proactiveApi } from './index'
import type { SecretScheduleSource, SecretWindow } from './index'
import { caseId, detectedIn, harness, keysOf, SNAPSHOT } from './test-world'
import type { Harness } from './test-world'

// Arbio's pack (data/arbio-pack): the ids the situations start with.
const STUDIO_11 = 'unt-04d1cfc2733a'
const BALCONY_21 = 'unt-6afae923ccc8'
const FRONT_BUILDING = 'bld-c4dd6b9eba2c'
const LOCK_STUDIO_11 = 'sml-a8eb8ee4c426'
const KANALBLICK_LOFT = 'unt-01c572fed84c'
const KANALBLICK_12 = 'unt-467bd4d4d64f'
const LOFT_31 = 'unt-a80ad179fd0b'
const TOP_7 = 'unt-7c8c5824772c' // Hofgarten Family 7 (S06)
const HOFGARTEN = 'bld-9582c4544209'
const DANIEL = 'rsv-198d6c3f0eda' // S02
const SARAH = 'rsv-03585cf0370c' // S04
const CARLOS = 'rsv-7d4f21c4d58c' // S05
const TOBIAS = 'rsv-844fbcc19919' // S05, the previous guests of the loft
const HOFFMANN = 'rsv-20f03ee86992' // S06
const BERGER = 'rsv-a461f8854adb' // S06
const KLINE = 'rsv-e4c67947410e' // S08
const TANAKA = 'rsv-35d51096e409' // S08
const HENRIK = 'rsv-c3c3c18f9dec' // S09
const OWEN = 'rsv-4008fed7aa7f' // S12
const TOP_7_CLEANING = '31961140'
const LOFT_CLEANING = '31295767'
const CODE_CHANGE = '2026-11-30T23:00:00.000Z' // 1 December 00:00 in Berlin
const LOCK_LAST_SEEN = '2026-11-28T08:58:00.000Z' // Studio 11's lock, last seen before the snapshot
const TOP_7_CLEANING_AT = '2026-11-28T10:00:00.000Z' // 11:00 in Vienna
const HOFFMANN_LATE_CHECKOUT = '2026-11-28T12:00:00.000Z' // 13:00 in Vienna

const KEYS = {
  battery: `lock_battery_low:${LOCK_STUDIO_11}:${DANIEL}`,
  doubleBooking: `double_booking:${KLINE}:${TANAKA}`,
  washingMachine: `equipment_out_of_order:${KANALBLICK_LOFT}:washing_machine:${CARLOS}`,
  promise: `promise_unkept:${OWEN}:2026-11-12T11:45:00.000Z`,
  staleRouter: `stale_knowledge:kne-4ce8284acf81:${KANALBLICK_12}`,
  codeCarlos: `access_code_change:${CARLOS}:${CODE_CHANGE}`,
  codeHenrik: `access_code_change:${HENRIK}:${CODE_CHANGE}`,
}

function reservation(id: string): Reservation {
  const found = seedReference.reservations.find((candidate) => candidate.id === id)
  if (found === undefined) throw new Error(`no reservation ${id}`)
  return found
}

function playbook(h: Harness, id: string): Playbook {
  const found = h.deps.playbooks.byId[id]
  if (found === undefined) throw new Error(`no playbook ${id}`)
  return found
}

function workFor(h: Harness, issueKey: string): string[] {
  const found = h.caseOf(issueKey)
  if (found === undefined || found.playbookId === null) throw new Error(`no classified case for ${issueKey}`)
  return playbookApi.applicableWork(playbook(h, found.playbookId), found.facts, { confirmedOnly: true }).map((rule) => rule.id)
}

function issueEvent(events: EventEnvelope[], issueKey: string): EventEnvelope[] {
  return events.filter((event) => event.payload.type === 'issue.detected' && event.payload.issueKey === issueKey)
}

function resolvedKeys(events: EventEnvelope[]): string[] {
  return events.flatMap((event) => (event.payload.type === 'issue.resolved' ? [event.payload.issueKey] : []))
}

function openedCase(input: { caseId: string; reservationId: string; unitId: string; buildingId: string }): CaseOpened {
  return {
    type: 'case.opened',
    caseId: asId<CaseId>(input.caseId),
    reservationId: asId<ReservationId>(input.reservationId),
    unitId: asId(input.unitId),
    buildingId: asId(input.buildingId),
    channel: 'channel_manager',
    language: 'en',
    source: 'import',
  }
}

/** S04: the building ticket of the front building's central heating, as the reconciler would create it. */
function heatingTicket(caseIdValue: string): TicketCreated {
  return {
    type: 'ticket.created',
    ticketId: asId<TicketId>('ticket-front-heating'),
    caseIds: [caseId(caseIdValue)],
    scope: { level: 'building', buildingId: asId(FRONT_BUILDING) },
    team: 'guest_comms',
    skill: 'building_management',
    category: 'heating',
    title: 'Central heating of the building is out',
    guestLabel: 'We are in contact with the building management about the heating',
    priority: 'high',
    needsAccess: false,
    brief: { problem: ['No heating and no hot water in the front building'], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
    derivedFrom: { playbookId: 'heating', playbookVersion: 2, workRuleId: 'call_building_management_heating' },
    dedupeKey: `building:${FRONT_BUILDING}|heating|call_building_management_heating`,
  }
}

// ---------------------------------------------------------------------------------------------------

describe('scan on Arbio’s pack at the snapshot (Saturday 28 November 2026, 10:00 Berlin)', () => {
  it('finds exactly the issues of S02, S05, S08, S09 and S12, with stable keys', () => {
    const h = harness()
    expect(keysOf(h.scan()).sort()).toEqual(Object.values(KEYS).sort())
  })

  it('S02: the 9 % lock of Studio 11 before Daniel’s arrival is high, to be acted on before his check-in', () => {
    const issue = detectedIn(harness().scan()).find((candidate) => candidate.issueKey === KEYS.battery)
    expect(issue).toMatchObject({ kind: 'lock_battery_low', category: 'access', priority: 'high', unitId: STUDIO_11, reservationIds: [DANIEL], actBy: reservation(DANIEL).checkIn })
    expect(issue?.evidence).toEqual(expect.arrayContaining([`lock:${LOCK_STUDIO_11}`, 'battery:9']))
  })

  it('S08: the paid Expedia and Airbnb bookings of Kanalblick 1.2 overlap; the earlier arrival comes first, act by the later one', () => {
    const issue = detectedIn(harness().scan()).find((candidate) => candidate.issueKey === KEYS.doubleBooking)
    expect(issue).toMatchObject({ category: 'double_booking', priority: 'high', reservationIds: [KLINE, TANAKA], actBy: reservation(TANAKA).checkIn })
  })

  it('S05: only Carlos relies on the broken washing machine (he asked); the previous guests did not', () => {
    const keys = keysOf(harness().scan())
    expect(keys).toContain(KEYS.washingMachine)
    expect(keys.filter((key) => key.includes(TOBIAS))).toEqual([])
  })

  it('S05, S09: the Kanalblick door code changes on 1 December for Carlos and Henrik, not for Kline who arrives on 3 December', () => {
    const issues = detectedIn(harness().scan()).filter((issue) => issue.kind === 'access_code_change')
    expect(issues.map((issue) => issue.reservationIds)).toEqual([[CARLOS], [HENRIK]])
    expect(issues.every((issue) => issue.actBy === CODE_CHANGE && issue.priority === 'normal')).toBe(true)
  })

  it('S12: Tomás’s promise of 12 November is the only staff promise older than 48 hours without a later staff message', () => {
    const issues = detectedIn(harness().scan()).filter((issue) => issue.kind === 'promise_unkept')
    expect(issues).toEqual([expect.objectContaining({ issueKey: KEYS.promise, category: 'compensation_claim', priority: 'high', reservationIds: [OWEN], unitId: LOFT_31 })])
  })

  it('S09: the entry naming a Vodafone Station contradicts the FRITZ!Box on record; low, no reservation', () => {
    const issue = detectedIn(harness().scan()).find((candidate) => candidate.issueKey === KEYS.staleRouter)
    expect(issue).toMatchObject({ kind: 'stale_knowledge', category: 'wifi', priority: 'low', reservationIds: [] })
    expect(issue?.summary).toContain('Vodafone Station')
    expect(issue?.summary).toContain('FRITZ!Box 5590 Fiber')
  })

  it('finds no cleaning conflict, no offline device, no arrival into an open problem and no flat without backup', () => {
    const kinds = new Set(detectedIn(harness().scan()).map((issue) => issue.kind))
    for (const kind of ['cleaning_conflict', 'device_offline', 'arrival_into_open_problem', 'no_backup_access'] as const) expect(kinds.has(kind)).toBe(false)
  })
})

describe('scan is state-based and idempotent', () => {
  it('a second scan after the first one’s events adds nothing', () => {
    const h = harness()
    expect(h.scan().length).toBeGreaterThan(0)
    expect(proactiveApi.scan(h.world(), h.deps)).toEqual([])
  })

  it('also after the reactions (cases and the question) were stored', () => {
    const h = harness()
    h.react(h.scan())
    expect(proactiveApi.scan(h.world(), h.deps)).toEqual([])
  })

  it('leaves the world it reads untouched', () => {
    const h = harness()
    const world = h.world()
    const before = structuredClone(world)
    proactiveApi.scan(world, h.deps)
    expect(world).toEqual(before)
  })

  it('does not detect a key again once it was resolved', () => {
    const h = harness()
    h.scan()
    h.append([{ type: 'issue.resolved', issueKey: KEYS.battery, reason: 'staff_dismissed' }])
    expect(proactiveApi.scan(h.world(), h.deps)).toEqual([])
  })

  it('never resolves an issue another module raised (kind other)', () => {
    const h = harness()
    h.scan()
    h.append([{ type: 'issue.detected', issueKey: 'other:notice', kind: 'other', category: 'heating', buildingId: asId(FRONT_BUILDING), reservationIds: [], priority: 'high', summary: 'Notice', evidence: [] }])
    expect(resolvedKeys(h.scan())).not.toContain('other:notice')
  })
})

describe('each rule detects and resolves on the real situations', () => {
  it('S08: the double booking becomes an emergency within 24 hours of the later arrival, and resolves when one booking is cancelled', () => {
    const late = harness()
    late.setTime('2026-12-03T15:00:00.000Z')
    expect(detectedIn(late.scan()).find((issue) => issue.issueKey === KEYS.doubleBooking)?.priority).toBe('emergency')

    const h = harness()
    h.scan()
    h.append([{ type: 'reservation.upserted', reservation: { ...reservation(TANAKA), status: 'cancelled' }, source: 'channel_manager' }])
    expect(resolvedKeys(h.scan())).toContain(KEYS.doubleBooking)
  })

  it('S08: an overlapping booking that is not paid does not count (HOW_WE_WORK #10)', () => {
    const h = harness()
    const unpaid: Reservation = { ...reservation(KLINE), id: asId<ReservationId>('rsv-unpaid'), paymentState: 'awaiting_charge' }
    h.append([{ type: 'reservation.upserted', reservation: unpaid, source: 'sim' }])
    expect(keysOf(h.scan()).filter((key) => key.includes('rsv-unpaid'))).toEqual([])
  })

  it('S02: a check-in this evening makes the low battery an emergency; new batteries resolve it', () => {
    const tonight = harness()
    tonight.append([{ type: 'reservation.upserted', reservation: { ...reservation(DANIEL), checkIn: asId<IsoTime>('2026-11-28T22:30:00.000Z') }, source: 'sim' }])
    expect(detectedIn(tonight.scan()).find((issue) => issue.issueKey === KEYS.battery)?.priority).toBe('emergency')

    const h = harness()
    h.scan()
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'other', batteryLevel: 100, unitId: asId(STUDIO_11), text: 'Batteries changed' }])
    expect(resolvedKeys(h.scan())).toEqual([KEYS.battery])
  })

  it('S02: new batteries count even when the directory is a plain snapshot that still says 9 %', () => {
    const h = harness()
    h.scan()
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'other', batteryLevel: 100, unitId: asId(STUDIO_11), text: 'Batteries changed' }])
    h.directory.reset()
    expect(h.directory.getLockDevice(LOCK_STUDIO_11)?.batteryLevel).toBe(9)
    expect(resolvedKeys(h.scan())).toEqual([KEYS.battery])
  })

  it('S02: the lock not reachable at 23:46 is an emergency while Daniel stands at the door; online again resolves it', () => {
    const h = harness()
    h.scan()
    h.setTime('2026-11-28T22:46:00.000Z')
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'unreachable', unitId: asId(STUDIO_11), text: 'Keypad Lindenhof 11: code entered, lock not reachable.' }])
    const issue = detectedIn(h.scan()).find((candidate) => candidate.kind === 'device_offline')
    expect(issue).toMatchObject({ issueKey: `device_offline:${LOCK_STUDIO_11}:${DANIEL}:${LOCK_LAST_SEEN}`, category: 'access', priority: 'emergency' })
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'online', unitId: asId(STUDIO_11), text: 'Lock online' }])
    expect(resolvedKeys(h.scan())).toContain(`device_offline:${LOCK_STUDIO_11}:${DANIEL}:${LOCK_LAST_SEEN}`)
  })

  it('S02 at 23:46: gate and house door opened with a code, then the keypad cannot reach the lock: the guest is at the apartment door', () => {
    const GATE = 'sml-66f47d830895'
    const HOUSE_DOOR = 'sml-32265bcdf9fd'
    const h = harness()
    h.react(h.scan())
    const battery = h.caseOf(KEYS.battery)
    expect(battery?.facts['access.guest_at_door']).toBeUndefined()
    h.setTime('2026-11-28T22:41:00.000Z')
    h.append([{ type: 'device.event_received', deviceId: GATE, kind: 'unlocked', reservationId: asId(DANIEL), text: "Courtyard gate opened with Daniel's personal code." }])
    h.setTime('2026-11-28T22:44:00.000Z')
    h.append([{ type: 'device.event_received', deviceId: HOUSE_DOOR, kind: 'unlocked', reservationId: asId(DANIEL), text: "Front building door opened with Daniel's personal code." }])
    h.setTime('2026-11-28T22:46:00.000Z')
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'unreachable', unitId: asId(STUDIO_11), text: 'Keypad Lindenhof 11: code entered, lock not reachable.' }])
    h.react(h.scan())
    const facts = h.caseOf(KEYS.battery)?.facts ?? {}
    expect(facts['access.device_offline']?.value).toBe(true)
    expect(facts['access.guest_at_door']?.value).toBe(true)
    expect(facts['access.layer']?.value).toBe('apartment_door')
    expect(facts['access.status']?.value).toBe('code_not_working')
  })

  it('S02: the lock unreachable with nobody walking in (no door opened in the last 15 minutes) is not a guest at the door', () => {
    const h = harness()
    h.react(h.scan())
    h.setTime('2026-11-28T22:46:00.000Z')
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'unreachable', unitId: asId(STUDIO_11), text: 'Lock not reachable.' }])
    h.react(h.scan())
    const facts = h.caseOf(KEYS.battery)?.facts ?? {}
    expect(facts['access.device_offline']?.value).toBe(true)
    expect(facts['access.guest_at_door']).toBeUndefined()
  })

  it('S02: repeated "not reachable" reports are one issue; the lock failing again the next day is a new one', () => {
    const offline = (h: Harness): string[] => keysOf(h.scan()).filter((key) => key.startsWith('device_offline'))
    const h = harness()
    h.scan()
    h.setTime('2026-11-28T22:46:00.000Z')
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'unreachable', unitId: asId(STUDIO_11), text: 'Lock not reachable.' }])
    expect(offline(h)).toHaveLength(1)
    h.setTime('2026-11-28T22:48:00.000Z')
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'unreachable', unitId: asId(STUDIO_11), text: 'Lock not reachable.' }])
    expect(offline(h)).toEqual([])
    h.setTime('2026-11-28T23:10:00.000Z')
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'online', unitId: asId(STUDIO_11), text: 'Lock online' }])
    h.scan()
    h.setTime('2026-11-29T19:00:00.000Z')
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'offline', unitId: asId(STUDIO_11), text: 'Lock offline' }])
    expect(offline(h)).toEqual([`device_offline:${LOCK_STUDIO_11}:${DANIEL}:2026-11-28T23:10:00.000Z`])
  })

  it('S06: a cleaning conflict that comes back after a second late check-out is detected again', () => {
    const conflicts = (h: Harness): string[] => keysOf(h.scan()).filter((key) => key.startsWith('cleaning_conflict'))
    const h = harness()
    h.append([{ type: 'stay.changed', reservationId: asId(HOFFMANN), change: 'check_out_moved', checkOut: asId<IsoTime>('2026-11-28T11:00:00.000Z') }])
    expect(conflicts(h)).toHaveLength(1)
    const job = h.directory.getJob(TOP_7_CLEANING)
    if (job === undefined) throw new Error('no job')
    h.append([{ type: 'job.updated', job: { ...job, scheduledAt: asId<IsoTime>('2026-11-28T11:00:00.000Z') }, change: 'rescheduled', by: 'Sauber & Co Wien' }])
    expect(resolvedKeys(h.scan())).toHaveLength(1)
    h.append([{ type: 'stay.changed', reservationId: asId(HOFFMANN), change: 'check_out_moved', checkOut: asId<IsoTime>(HOFFMANN_LATE_CHECKOUT) }])
    expect(conflicts(h)).toEqual([`cleaning_conflict:${TOP_7_CLEANING}:before_checkout:2026-11-28T11:00:00.000Z:${HOFFMANN_LATE_CHECKOUT}`])
  })

  it('S05: the washing machine issue resolves once Carlos has left', () => {
    const h = harness()
    h.scan()
    h.setTime('2026-12-02T10:30:00.000Z')
    h.append([{ type: 'stay.changed', reservationId: asId(CARLOS), change: 'departed' }])
    expect(resolvedKeys(h.scan())).toContain(KEYS.washingMachine)
  })

  it('S06: a granted late check-out to 13:00 while the cleaning stays at 11:00 is a late check-out conflict; moving the job resolves it', () => {
    const h = harness()
    h.scan()
    h.append([{ type: 'stay.changed', reservationId: asId(HOFFMANN), change: 'check_out_moved', checkOut: asId<IsoTime>('2026-11-28T12:00:00.000Z') }])
    const issue = detectedIn(h.scan()).find((candidate) => candidate.kind === 'cleaning_conflict')
    expect(issue).toMatchObject({ issueKey: `cleaning_conflict:${TOP_7_CLEANING}:before_checkout:${TOP_7_CLEANING_AT}:${HOFFMANN_LATE_CHECKOUT}`, category: 'late_checkout', priority: 'high', reservationIds: [HOFFMANN, BERGER] })
    const job = h.directory.getJob(TOP_7_CLEANING)
    if (job === undefined) throw new Error('no job')
    h.append([{ type: 'job.updated', job: { ...job, scheduledAt: asId<IsoTime>('2026-11-28T12:00:00.000Z') }, change: 'rescheduled', by: 'Sauber & Co Wien' }])
    expect(resolvedKeys(h.scan())).toEqual([`cleaning_conflict:${TOP_7_CLEANING}:before_checkout:${TOP_7_CLEANING_AT}:${HOFFMANN_LATE_CHECKOUT}`])
  })

  it('S06: a departure cleaning moved past the Bergers’ check-in is a cleanliness conflict for the arriving family', () => {
    const h = harness()
    h.scan()
    const job = h.directory.getJob(TOP_7_CLEANING)
    if (job === undefined) throw new Error('no job')
    h.append([{ type: 'job.updated', job: { ...job, scheduledAt: asId<IsoTime>('2026-11-28T14:30:00.000Z') }, change: 'rescheduled', by: 'Sauber & Co Wien' }])
    const issue = detectedIn(h.scan()).find((candidate) => candidate.kind === 'cleaning_conflict')
    expect(issue).toMatchObject({ issueKey: `cleaning_conflict:${TOP_7_CLEANING}:after_next_checkin:2026-11-28T14:30:00.000Z:${reservation(BERGER).checkIn}`, category: 'cleanliness', reservationIds: [BERGER, HOFFMANN], actBy: reservation(BERGER).checkIn })
  })

  it('S05: the 12:30 check-out promised in the chat, once recorded, collides with the 11:30 departure cleaning of the loft', () => {
    const h = harness()
    h.scan()
    h.append([{ type: 'stay.changed', reservationId: asId(TOBIAS), change: 'check_out_moved', checkOut: asId<IsoTime>('2026-11-28T11:30:00.000Z') }])
    expect(keysOf(h.scan())).toContain(`cleaning_conflict:${LOFT_CLEANING}:before_checkout:2026-11-28T10:30:00.000Z:2026-11-28T11:30:00.000Z`)
  })

  it('S04, S02: the open building ticket of the front building’s heating and Daniel arriving in Studio 11 tonight; closing it resolves', () => {
    const h = harness()
    h.scan()
    h.append([openedCase({ caseId: 'case-sarah', reservationId: SARAH, unitId: BALCONY_21, buildingId: FRONT_BUILDING }), heatingTicket('case-sarah')])
    const issue = detectedIn(h.scan()).find((candidate) => candidate.kind === 'arrival_into_open_problem')
    expect(issue).toMatchObject({
      issueKey: `arrival_into_open_problem:${DANIEL}:heating:${FRONT_BUILDING}`,
      category: 'heating',
      priority: 'high',
      reservationIds: [DANIEL],
      actBy: reservation(DANIEL).checkIn,
    })
    expect(issue?.evidence).toContain('ticket:ticket-front-heating')
    h.append([{ type: 'ticket.closed', ticketId: asId<TicketId>('ticket-front-heating'), reason: 'staff_closed' }])
    expect(resolvedKeys(h.scan())).toEqual([`arrival_into_open_problem:${DANIEL}:heating:${FRONT_BUILDING}`])
  })

  it('S06: the unit ticket that moves the cleaning of a conflict is no "open problem" for the Bergers the conflict already names', () => {
    const h = harness()
    // 09:00 Vienna: the cleaner is planned for 09:30, half an hour before the Hoffmanns' check-out at 10:00.
    h.setTime('2026-11-28T08:00:00.000Z')
    const job = h.directory.getJob(TOP_7_CLEANING)
    if (job === undefined) throw new Error('no job')
    h.append([{ type: 'job.updated', job: { ...job, scheduledAt: asId<IsoTime>('2026-11-28T08:30:00.000Z') }, change: 'rescheduled', by: 'Sauber & Co Wien' }])
    const conflict = issueEvent(h.scan(), `cleaning_conflict:${TOP_7_CLEANING}:before_checkout:2026-11-28T08:30:00.000Z:${reservation(HOFFMANN).checkOut}`)
    h.react(conflict)
    const handling = h.caseOf(`cleaning_conflict:${TOP_7_CLEANING}:before_checkout:2026-11-28T08:30:00.000Z:${reservation(HOFFMANN).checkOut}`)
    if (handling === undefined) throw new Error('no case')
    h.append([
      {
        ...heatingTicket(handling.id),
        ticketId: asId<TicketId>('ticket-top-7-cleaning'),
        scope: { level: 'unit', unitId: asId(TOP_7), buildingId: asId(HOFGARTEN) },
        team: 'cleaning',
        skill: 'cleaning',
        category: 'cleanliness',
        derivedFrom: { playbookId: 'cleanliness', playbookVersion: 1, workRuleId: 'move_cleaning_after_checkout' },
        dedupeKey: `unit:${TOP_7}|cleanliness|move_cleaning_after_checkout`,
      },
    ])
    expect(keysOf(h.scan()).filter((key) => key.startsWith('arrival_into_open_problem'))).toEqual([])
  })

  it('S04: Sarah, whose case the ticket belongs to, is not "another" reservation', () => {
    const h = harness()
    h.append([openedCase({ caseId: 'case-sarah', reservationId: SARAH, unitId: BALCONY_21, buildingId: FRONT_BUILDING }), heatingTicket('case-sarah')])
    expect(keysOf(h.scan()).filter((key) => key.includes(SARAH))).toEqual([])
  })

  it('S12: a staff answer to Owen resolves the unkept promise', () => {
    const h = harness()
    h.scan()
    h.append([
      openedCase({ caseId: 'case-owen', reservationId: OWEN, unitId: LOFT_31, buildingId: 'bld-650cdd7b0c00' }),
      { type: 'staff.message_sent', caseId: caseId('case-owen'), staffId: asId<StaffId>('staff-lena'), messageId: asId<MessageId>('msg-1'), text: 'Hi Owen, Lena here. I am sorry we did not get back to you.' },
    ])
    expect(resolvedKeys(h.scan())).toEqual([KEYS.promise])
  })

  it('S04: Lena’s "we will come back to you" of 09:14 becomes an unkept promise only after 48 hours', () => {
    const early = harness()
    early.setTime('2026-11-30T08:00:00.000Z')
    expect(keysOf(early.scan()).filter((key) => key.startsWith(`promise_unkept:${SARAH}`))).toEqual([])
    const late = harness()
    late.setTime('2026-11-30T08:30:00.000Z')
    expect(keysOf(late.scan())).toContain(`promise_unkept:${SARAH}:2026-11-28T08:14:00.000Z`)
  })

  it('S09: the stale entry is handled once the back office answered the correction question', () => {
    const h = harness()
    h.react(h.scan())
    const question = Object.values(h.world().questions)[0]
    if (question === undefined) throw new Error('no question')
    h.append([
      {
        type: 'question.answered',
        questionId: asId<QuestionId>(question.id),
        staffId: asId<StaffId>('staff-lena'),
        via: 'tap',
        answerText: 'Corrected',
        understoodAs: 'The entry now names the FRITZ!Box',
        store: { as: 'none', scope: { level: 'case' } },
      },
    ])
    const events = h.scan()
    expect(events.filter((event) => event.payload.type === 'issue.resolved').map((event) => event.payload)).toEqual([
      { type: 'issue.resolved', issueKey: KEYS.staleRouter, reason: 'handled' },
    ])
  })

  it('S09: an entry that names the right router and only mentions a provider is not stale', () => {
    const reference = structuredClone(seedReference)
    const article = reference.articles.find((candidate) => candidate.id === 'kne-4ce8284acf81')
    if (article === undefined) throw new Error('no article')
    article.bodyMarkdown = `${article.bodyMarkdown.replace(/Vodafone Station/g, 'FRITZ!Box')}\nDuring an outage, check the Telekom status page.`
    expect(keysOf(harness(reference).scan()).filter((key) => key.startsWith('stale_knowledge'))).toEqual([])
  })

  it('S05, S09: the code change issues resolve once the change has happened', () => {
    const h = harness()
    h.scan()
    h.setTime('2026-11-30T23:30:00.000Z')
    expect(resolvedKeys(h.scan())).toEqual(expect.arrayContaining([KEYS.codeCarlos, KEYS.codeHenrik]))
  })

  it('S05: a directory that knows the codes’ validity finds the change without the monthly sentence', () => {
    const reference = structuredClone(seedReference)
    for (const unit of reference.units) for (const step of unit.checkInSteps ?? []) step.instructions = step.instructions.replace(/ and changes on the 1st of each month/, '')
    for (const building of reference.buildings) if (building.notes !== undefined) building.notes = building.notes.replace(/Building door code changes on the 1st of every month!!/, '')
    const withoutText = harness(reference)
    expect(keysOf(withoutText.scan()).filter((key) => key.startsWith('access_code_change'))).toEqual([])

    const h = harness(reference)
    const windows = seedReference.secrets.map(({ unitId, name, reservationId, validFrom, validUntil }) => ({ unitId, name, reservationId, validFrom, validUntil }))
    const scheduled: LiveDirectory & SecretScheduleSource = Object.assign(Object.create(h.directory) as LiveDirectory, {
      secretSchedule: (unitId: UnitId): SecretWindow[] =>
        windows.filter((window) => window.unitId === unitId).map(({ name, reservationId, validFrom, validUntil }) => ({ name, reservationId, validFrom, validUntil })),
    })
    const deps = { ...h.deps, directory: scheduled }
    const keys = proactiveApi.scan(h.world(), deps).flatMap((event) => (event.payload.type === 'issue.detected' ? [event.payload.issueKey] : []))
    expect(keys).toEqual(expect.arrayContaining([KEYS.codeCarlos, KEYS.codeHenrik]))
  })

  it('S02: Studio 11 without its backup key box and Daniel arriving around 23:30 is a flat without backup tonight', () => {
    const reference = structuredClone(seedReference)
    const studio = reference.units.find((unit) => unit.id === STUDIO_11)
    if (studio === undefined) throw new Error('no studio')
    studio.checkInSteps = (studio.checkInSteps ?? []).filter((step) => step.title !== 'Backup key')
    studio.secrets = studio.secrets.filter((name) => name !== 'backup_code' && name !== 'lockbox_code')
    reference.secrets = reference.secrets.filter((secret) => !(secret.unitId === STUDIO_11 && (secret.name === 'backup_code' || secret.name === 'lockbox_code')))
    const issue = detectedIn(harness(reference).scan()).find((candidate) => candidate.kind === 'no_backup_access')
    expect(issue).toMatchObject({ issueKey: `no_backup_access:${STUDIO_11}:${DANIEL}`, category: 'access', priority: 'normal', reservationIds: [DANIEL] })
  })
})

describe('S01 end to end: the F.28 boiler of Lindenhof Loft 31', () => {
  const ANNA = 'rsv-3eeb36b503f1'
  const BACK_BUILDING = 'bld-650cdd7b0c00'

  function boilerTicket(): TicketCreated {
    return {
      ...heatingTicket('case-anna'),
      ticketId: asId<TicketId>('ticket-loft-31-boiler'),
      scope: { level: 'unit', unitId: asId(LOFT_31), buildingId: asId(BACK_BUILDING) },
      team: 'maintenance',
      skill: 'heating',
      title: 'Gas boiler shows F.28 again',
      derivedFrom: { playbookId: 'heating', playbookVersion: 2, workRuleId: 'repair_boiler' },
      dedupeKey: `unit:${LOFT_31}|heating|repair_boiler`,
    }
  }

  it('S01: at the snapshot nothing about Anna is proactive (Lena wrote 56 minutes ago, not 48 hours)', () => {
    expect(keysOf(harness().scan()).filter((key) => key.includes(ANNA))).toEqual([])
  })

  it('S01: the boiler repair still open the day before the next guest arrives in Loft 31 tells that guest before travel; Anna is not "another" guest', () => {
    const h = harness()
    h.append([openedCase({ caseId: 'case-anna', reservationId: ANNA, unitId: LOFT_31, buildingId: BACK_BUILDING }), boilerTicket()])
    const next = h.directory.nextCheckIn(asId<UnitId>(LOFT_31), reservation(ANNA).checkOut)
    if (next === undefined) throw new Error('no next guest in Loft 31')
    h.setTime(new Date(Date.parse(next.checkIn) - 20 * 60 * 60 * 1000).toISOString())
    const key = `arrival_into_open_problem:${next.id}:heating:${LOFT_31}`
    const events = h.scan()
    expect(keysOf(events).filter((candidate) => candidate.startsWith('arrival_into_open_problem'))).toEqual([key])
    expect(keysOf(events).filter((candidate) => candidate.includes(ANNA) && candidate.startsWith('arrival'))).toEqual([])
    h.react(issueEvent(events, key))
    expect(h.caseOf(key)?.reservationId).toBe(next.id)
    expect(h.caseOf(key)?.facts['heating.scope']?.value).toBe('unit')
    expect(workFor(h, key)).toEqual(['tell_arriving_guest_heating'])
  })
})

describe('react turns an issue into a case whose playbook derives the work', () => {
  it('S02: the battery issue opens a proactive access case whose facts lead to the battery change at unit scope', () => {
    const h = harness()
    const stored = h.react(issueEvent(h.scan(), KEYS.battery))
    expect(stored.map((event) => event.payload.type)).toEqual(['case.opened', 'case.classified', 'facts.asserted'])
    expect(stored[0]?.payload).toMatchObject({ type: 'case.opened', reservationId: DANIEL, unitId: STUDIO_11, channel: 'system', source: 'proactive', issueKey: KEYS.battery, language: 'en' })
    expect(stored.every((event) => event.actor.kind === 'agent' && event.causedBy !== undefined)).toBe(true)

    const found = h.caseOf(KEYS.battery)
    expect(found?.category).toBe('access')
    expect(found?.facts['access.lock_battery_percent']).toMatchObject({ value: 9, provenance: 'system' })
    expect(found?.facts['stay.arrives_tonight']?.value).toBe(false)
    expect(h.world().issues[KEYS.battery]?.caseIds).toEqual([found?.id])

    const rules = playbookApi.applicableWork(playbook(h, 'access'), found?.facts ?? {}, { confirmedOnly: true })
    expect(rules.map((rule) => rule.id)).toEqual(['change_lock_battery'])
    expect(rules[0]).toMatchObject({ team: 'local_ops', scopeLevel: 'unit', priority: 'high', actFirst: true })
  })

  it('S02: an evening check-in leads to the emergency battery change instead', () => {
    const h = harness()
    h.append([{ type: 'reservation.upserted', reservation: { ...reservation(DANIEL), checkIn: asId<IsoTime>('2026-11-28T22:30:00.000Z') }, source: 'sim' }])
    h.react(issueEvent(h.scan(), KEYS.battery))
    expect(workFor(h, KEYS.battery)).toEqual(['change_lock_battery_tonight'])
  })

  it('S02: an open access case of Daniel already handles the battery issue: no second case, the battery facts go into his case', () => {
    const h = harness()
    h.append([
      openedCase({ caseId: 'case-daniel', reservationId: DANIEL, unitId: STUDIO_11, buildingId: FRONT_BUILDING }),
      { type: 'case.classified', caseId: caseId('case-daniel'), playbookId: 'access', category: 'access', confidence: 0.9, model: { provider: 'test', model: 'test' } },
      { type: 'facts.asserted', caseId: caseId('case-daniel'), source: 'perception', assertions: [{ key: 'stay.arrives_tonight', value: true, provenance: 'guest_confirmed', at: asId<IsoTime>(SNAPSHOT) }] },
    ])
    const stored = h.react(issueEvent(h.scan(), KEYS.battery))
    expect(stored.map((event) => event.payload.type)).toEqual(['facts.asserted'])
    expect(Object.keys(h.world().cases)).toEqual(['case-daniel'])
    const facts = h.world().cases[caseId('case-daniel')]?.facts ?? {}
    expect(facts['access.lock_battery_low']).toMatchObject({ value: true, provenance: 'system' })
    // What the guest said is never overwritten by a lookup.
    expect(facts['stay.arrives_tonight']).toMatchObject({ value: true, provenance: 'guest_confirmed' })
    expect(proactiveApi.react(h.world(), issueEvent(h.log, KEYS.battery)[0] as EventEnvelope, h.deps)).toEqual([])
  })

  it('S02: the lock not reachable at 23:46 while his battery case is open adds the on-call work to that case', () => {
    const h = harness()
    h.react(h.scan())
    h.setTime('2026-11-28T17:30:00.000Z')
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'battery_critical', batteryLevel: 5, unitId: asId(STUDIO_11), text: 'Battery critical (5%)' }])
    h.react(h.scan())
    h.setTime('2026-11-28T22:46:00.000Z')
    h.append([{ type: 'device.event_received', deviceId: LOCK_STUDIO_11, kind: 'unreachable', unitId: asId(STUDIO_11), text: 'Keypad Lindenhof 11: code entered, lock not reachable.' }])
    const stored = h.react(h.scan())
    expect(stored.map((event) => event.payload.type)).toEqual(['facts.asserted'])
    const daniels = Object.values(h.world().cases).filter((candidate) => candidate.reservationId === DANIEL)
    expect(daniels).toHaveLength(1)
    expect(workFor(h, KEYS.battery)).toEqual(['change_lock_battery', 'device_offline_on_call'])
  })

  it('S08: the double booking case asks Central Ops to check the overlap and hold a replacement before anyone is told', () => {
    const h = harness()
    h.react(issueEvent(h.scan(), KEYS.doubleBooking))
    expect(h.caseOf(KEYS.doubleBooking)?.reservationId).toBe(KLINE)
    expect(workFor(h, KEYS.doubleBooking)).toEqual(['verify_overlap', 'hold_replacement'])
  })

  it('S05: the washing machine case chases the repair, corrects what Carlos was told and finds a laundry', () => {
    const h = harness()
    h.react(issueEvent(h.scan(), KEYS.washingMachine))
    expect(h.caseOf(KEYS.washingMachine)?.language).toBe('es')
    expect(workFor(h, KEYS.washingMachine)).toEqual(
      expect.arrayContaining(['chase_washing_machine_repair', 'correct_listing_washing_machine', 'warn_guest_broken_appliance', 'find_laundry_alternative']),
    )
    expect(workFor(h, KEYS.washingMachine)).not.toContain('repair_washing_machine')
  })

  it('S05, S09: the code change case tells the guest and updates the stored code at building scope', () => {
    const h = harness()
    h.react(issueEvent(h.scan(), KEYS.codeHenrik))
    expect(workFor(h, KEYS.codeHenrik)).toEqual(['tell_new_building_code', 'update_building_code_records'])
  })

  it('S12: the unkept promise opens a compensation case that answers Owen today and finds where it got lost', () => {
    const h = harness()
    h.react(issueEvent(h.scan(), KEYS.promise))
    expect(workFor(h, KEYS.promise)).toEqual(['review_claim', 'broken_promise_review'])
  })

  it('S06: the late check-out conflict moves the cleaning', () => {
    const h = harness()
    h.append([{ type: 'stay.changed', reservationId: asId(HOFFMANN), change: 'check_out_moved', checkOut: asId<IsoTime>('2026-11-28T12:00:00.000Z') }])
    const key = `cleaning_conflict:${TOP_7_CLEANING}:before_checkout:${TOP_7_CLEANING_AT}:${HOFFMANN_LATE_CHECKOUT}`
    h.react(issueEvent(h.scan(), key))
    expect(workFor(h, key)).toEqual(['cleaning_follows_late_checkout'])
    expect(h.caseOf(key)?.facts['stay.same_day_arrival']?.value).toBe(true)
  })

  it('S06: the cleaning after the Bergers’ check-in gets the flat ready before they come', () => {
    const h = harness()
    const job = h.directory.getJob(TOP_7_CLEANING)
    if (job === undefined) throw new Error('no job')
    h.append([{ type: 'job.updated', job: { ...job, scheduledAt: asId<IsoTime>('2026-11-28T14:30:00.000Z') }, change: 'rescheduled', by: 'Sauber & Co Wien' }])
    const key = `cleaning_conflict:${TOP_7_CLEANING}:after_next_checkin:2026-11-28T14:30:00.000Z:${reservation(BERGER).checkIn}`
    h.react(issueEvent(h.scan(), key))
    expect(h.caseOf(key)?.reservationId).toBe(BERGER)
    expect(workFor(h, key)).toEqual(['clean_before_next_arrival'])
  })

  it('S04, S02: Daniel gets a heating case that tells him before he travels and needs the same building work as Sarah', () => {
    const h = harness()
    h.append([openedCase({ caseId: 'case-sarah', reservationId: SARAH, unitId: BALCONY_21, buildingId: FRONT_BUILDING }), heatingTicket('case-sarah')])
    const key = `arrival_into_open_problem:${DANIEL}:heating:${FRONT_BUILDING}`
    h.react(issueEvent(h.scan(), key))
    const facts = h.caseOf(key)?.facts ?? {}
    expect(facts['heating.scope']?.value).toBe('building')
    // His flat is on the same central heating: cold and not restored, so the reconciler links his case to the
    // building case (S04#4) instead of leaving it next to the lock-battery ticket of Studio 11.
    expect(facts['heating.status']?.value).toBe('all_cold')
    expect(facts['heating.restored']?.value).toBe(false)
    expect(workFor(h, key)).toEqual(['call_building_management_heating', 'tell_arriving_guest_heating'])
  })

  it('S09: the stale entry becomes one knowledge question to Guest Communication, not a case', () => {
    const h = harness()
    const stored = h.react(issueEvent(h.scan(), KEYS.staleRouter))
    expect(stored.map((event) => event.payload.type)).toEqual(['question.asked'])
    const asked = stored[0]?.payload as QuestionAsked
    expect(asked).toMatchObject({ kind: 'knowledge', team: 'guest_comms', urgency: 'next_shift', caseIds: [], scopeHint: { level: 'unit', unitId: KANALBLICK_12 } })
    expect(asked.text).toContain('Vodafone Station')
    expect(asked.text).toContain('FRITZ!Box 5590 Fiber')
    expect(Object.keys(h.world().cases)).toEqual([])
    expect(proactiveApi.react(h.world(), issueEvent(h.log, KEYS.staleRouter)[0] as EventEnvelope, h.deps)).toEqual([])
  })

  it('ignores every other event', () => {
    const h = harness()
    const [stored] = h.append([{ type: 'stay.changed', reservationId: asId(DANIEL), change: 'arrived' }])
    expect(proactiveApi.react(h.world(), stored as EventEnvelope, h.deps)).toEqual([])
  })

  it('uses the clock of its deps: the facts carry the snapshot time', () => {
    const h = harness()
    h.react(issueEvent(h.scan(), KEYS.battery))
    expect(h.caseOf(KEYS.battery)?.facts['access.lock_battery_low']?.at).toBe(SNAPSHOT)
  })
})
