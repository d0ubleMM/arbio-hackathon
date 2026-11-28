import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, CaseHistoryImported, EventPayload, ExternalMessageReceived, IsoTime, ReservationId, TicketId, UnitId, WorldState } from '@core/contracts'
import {
  B1,
  C1,
  C2,
  C3,
  ISSUE1,
  ISSUE2,
  LOCK1,
  RES1,
  RES2,
  SAMPLES,
  T1,
  U1,
  U2,
  X1,
  after,
  externalMessage,
  guestMessage,
  issueDetected,
  message,
  opened,
  plannedJob,
  reservation,
  ticketCreated,
  time,
  worldOf,
} from './fixtures'
import { stateApi } from './index'

/** The routing of internal notes (CaseNote in contracts/state.ts), proactive issues and imported history. */

const RES3 = asId<ReservationId>('res_3')
const U3 = asId<UnitId>('unit_3')
const B2 = asId<BuildingId>('building_2')

/**
 * C1: RES1 in U1, open. C2: RES2 in U1, open. C3: RES3 in U3 of B1, resolved.
 * A fourth case in another building checks that nothing leaks across buildings.
 */
function neighbourhood(): WorldState {
  return worldOf(
    opened(C1),
    opened(C2, { reservationId: RES2 }),
    opened(C3, { reservationId: RES3, unitId: U3 }),
    { type: 'case.resolved', caseId: C3, confirmedBy: 'guest' },
    opened(asId('case_far'), { reservationId: asId('res_far'), unitId: asId('unit_far'), buildingId: B2 }),
  )
}

function notedCases(before: WorldState, next: WorldState): string[] {
  return Object.values(next.cases)
    .filter((c) => c.notes.length > (before.cases[c.id]?.notes.length ?? 0))
    .map((c) => c.id)
}

function noteRouting(payload: EventPayload, world: WorldState = neighbourhood()): string[] {
  return notedCases(world, after(world, payload))
}

describe('external.message_received', () => {
  const route = (relatesTo: ExternalMessageReceived['relatesTo']) => noteRouting(externalMessage({ relatesTo }))

  it('goes to the named case, even a resolved one', () => {
    expect(route({ caseId: C3, reservationId: RES1, buildingId: B1 })).toStrictEqual([C3])
  })

  it('goes to the open cases of the reservation when no case is named', () => {
    expect(route({ reservationId: RES2, unitId: U1 })).toStrictEqual([C2])
  })

  it('goes to the open cases of the unit when no reservation is named', () => {
    expect(route({ unitId: U1 })).toStrictEqual([C1, C2])
  })

  it('goes to the open cases of the building, never to resolved ones or to other buildings', () => {
    expect(route({ buildingId: B1 })).toStrictEqual([C1, C2])
  })

  it('falls back to the wider level when the narrower one matches no case', () => {
    expect(route({ caseId: asId('case_unknown'), reservationId: asId('res_unknown'), unitId: U1 })).toStrictEqual([C1, C2])
    // RES3 only has a resolved case.
    expect(route({ reservationId: RES3, buildingId: B1 })).toStrictEqual([C1, C2])
  })

  it('goes to the open cases of a named ticket before the reservation', () => {
    const world = after(neighbourhood(), ticketCreated(T1, [C2]))
    expect(noteRouting(externalMessage({ relatesTo: { ticketId: T1, unitId: U1 } }), world)).toStrictEqual([C2])
  })

  it('notes nothing when it relates to nothing', () => {
    expect(route({})).toStrictEqual([])
  })

  it('keeps the party and the message id, and writes the untrusted text as one cut line', () => {
    const long = `${'Bitte  \n rufen Sie zurück. '.repeat(30)}`
    const world = after(neighbourhood(), externalMessage({ text: long, subject: undefined, relatesTo: { caseId: C1 } }))
    const note = world.cases[C1].notes.at(-1)
    expect(note).toMatchObject({ kind: 'external', partyName: 'Hausverwaltung Kranz', partyRole: 'building_management', refId: X1 })
    expect(note?.text).not.toMatch(/\n|\s{2}/)
    expect(note?.text.length).toBeLessThanOrEqual(200)
  })

  it('does not change any status', () => {
    const before = neighbourhood()
    const next = after(before, externalMessage({ relatesTo: { buildingId: B1 } }))
    for (const c of Object.values(next.cases)) expect(c.status).toBe(before.cases[c.id]?.status)
  })
})

describe('external.message_interpreted', () => {
  it('lands next to the note of its message, on every case that carries it, with the same party', () => {
    const world = after(neighbourhood(), externalMessage({ relatesTo: { unitId: U1 } }), SAMPLES['external.message_interpreted'])
    for (const caseId of [C1, C2]) {
      const notes = world.cases[caseId].notes
      expect(notes).toHaveLength(2)
      expect(notes[1]).toMatchObject({ kind: 'external', partyName: 'Hausverwaltung Kranz', refId: X1 })
      expect(notes[1]?.text).toContain('Water is shut off on Monday')
    }
    expect(world.cases[C3].notes).toStrictEqual([])
  })

  it('says when a decision is needed and how many options there are', () => {
    const world = after(neighbourhood(), externalMessage({ relatesTo: { caseId: C1 } }), {
      ...SAMPLES['external.message_interpreted'],
      intent: 'availability_offer',
      requiresDecision: true,
      options: [{ window: { from: time(360), to: time(420) } }, { note: 'Monday 08:00' }],
      summary: 'Plumber offers today 16:00 with surcharge or Monday.',
    })
    expect(world.cases[C1].notes.at(-1)?.text).toBe(
      'Read as availability_offer, decision needed, 2 option(s): Plumber offers today 16:00 with surcharge or Monday.',
    )
  })

  it('notes nothing for a message no case carries', () => {
    expect(noteRouting(SAMPLES['external.message_interpreted'])).toStrictEqual([])
  })
})

describe('device.event_received', () => {
  const device = (over: Partial<Extract<EventPayload, { type: 'device.event_received' }>>): EventPayload => ({
    ...SAMPLES['device.event_received'],
    ...over,
  })

  it('goes to the open cases of the reservation whose code was used', () => {
    expect(noteRouting(device({ reservationId: RES2, unitId: U1 }))).toStrictEqual([C2])
  })

  it('goes to the open cases of the unit otherwise', () => {
    expect(noteRouting(device({ unitId: U1 }))).toStrictEqual([C1, C2])
    expect(noteRouting(device({ unitId: U3 }))).toStrictEqual([])
  })

  it('keeps the last known battery level when a later event carries none', () => {
    const world = after(neighbourhood(), device({ unitId: U1, batteryLevel: 12 }), device({ unitId: U1, kind: 'offline', batteryLevel: undefined }))
    expect(world.devices[LOCK1]).toStrictEqual({ deviceId: LOCK1, lastKind: 'offline', batteryLevel: 12, lastEventAt: time(world.seq) })
  })

  it('records the device without a battery level when none was ever reported', () => {
    const world = after(neighbourhood(), device({ unitId: undefined, kind: 'unlocked', batteryLevel: undefined }))
    expect(world.devices[LOCK1]).toStrictEqual({ deviceId: LOCK1, lastKind: 'unlocked', lastEventAt: time(world.seq) })
  })
})

describe('job.updated, stay.changed, reservation.upserted', () => {
  const job = (over: Parameters<typeof plannedJob>[0]): EventPayload => ({ ...SAMPLES['job.updated'], job: plannedJob(over) })

  it('job.updated goes to the open cases of the job reservation, else of its unit', () => {
    expect(noteRouting(job({ reservationId: RES2 }))).toStrictEqual([C2])
    expect(noteRouting(job({ reservationId: undefined }))).toStrictEqual([C1, C2])
    expect(noteRouting(job({ reservationId: RES3, unitId: U3 }))).toStrictEqual([])
  })

  it('stay.changed goes to the open cases of the reservation only', () => {
    expect(noteRouting({ ...SAMPLES['stay.changed'], reservationId: RES2 })).toStrictEqual([C2])
    expect(noteRouting({ ...SAMPLES['stay.changed'], reservationId: RES3 })).toStrictEqual([])
  })

  it('reservation.upserted goes to the open cases of the unit whose stay overlaps the booking', () => {
    const upserted = (over: Parameters<typeof reservation>[0]): EventPayload => ({ ...SAMPLES['reservation.upserted'], reservation: reservation(over) })
    const fresh = asId<ReservationId>('res_new')
    // A booking of the unit that has not ended: both open cases of U1.
    expect(noteRouting(upserted({ id: fresh }))).toStrictEqual([C1, C2])
    // A booking that ended before the cases were opened overlaps only the case of its own reservation.
    expect(noteRouting(upserted({ id: fresh, checkIn: time(-5000), checkOut: time(-3000) }))).toStrictEqual([])
    expect(noteRouting(upserted({ id: RES1, checkIn: time(-5000), checkOut: time(-3000) }))).toStrictEqual([C1])
    // A cancelled booking still overlaps by its dates: its cancellation ends a double booking handled on another case.
    expect(noteRouting(upserted({ id: RES2, status: 'cancelled' }))).toStrictEqual([C1, C2])
    expect(noteRouting(upserted({ id: fresh, status: 'cancelled' }))).toStrictEqual([C1, C2])
    expect(noteRouting(upserted({ id: fresh, status: 'cancelled', checkIn: time(-5000), checkOut: time(-3000) }))).toStrictEqual([])
    // Another unit.
    expect(noteRouting(upserted({ id: fresh, unitId: U2 }))).toStrictEqual([])
  })

  it('reservation.upserted changes nothing but notes', () => {
    const before = neighbourhood()
    const next = after(before, { ...SAMPLES['reservation.upserted'], reservation: reservation({ id: asId('res_new') }) })
    const withoutNotes = (w: WorldState) => ({ ...w, seq: 0, cases: Object.values(w.cases).map((c) => ({ ...c, notes: [], lastSeq: 0 })) })
    expect(withoutNotes(next)).toStrictEqual(withoutNotes(before))
  })
})

describe('proactive issues', () => {
  it('issue.detected takes in the cases that already name the key and notes them', () => {
    const world = worldOf(opened(C1), opened(C2, { unitId: U2, channel: 'system', source: 'proactive', issueKey: ISSUE1 }), issueDetected(ISSUE1))
    expect(world.issues[ISSUE1]).toMatchObject({ status: 'open', caseIds: [C2], detectedAt: time(3) })
    expect(world.cases[C2].notes).toStrictEqual([
      { at: time(3), kind: 'issue', text: 'lock_battery_low: Lock battery at 9 % will not last until the late arrival.', refId: ISSUE1 },
    ])
    expect(world.cases[C1].notes).toStrictEqual([])
  })

  it('case.opened for a known issue joins the issue and carries the key', () => {
    const world = worldOf(issueDetected(ISSUE1), opened(C2, { channel: 'system', source: 'proactive', issueKey: ISSUE1 }))
    expect(world.issues[ISSUE1]?.caseIds).toStrictEqual([C2])
    expect(world.cases[C2]).toMatchObject({ source: 'proactive', channel: 'system', issueKeys: [ISSUE1] })
    expect(world.cases[C2].notes).toHaveLength(1)
  })

  it('case.opened for an issue nobody detected yet keeps the key and creates no issue', () => {
    const world = worldOf(opened(C2, { source: 'proactive', issueKey: ISSUE2 }))
    expect(world.cases[C2].issueKeys).toStrictEqual([ISSUE2])
    expect(world.issues).toStrictEqual({})
  })

  it('is detected once per key: a second detection changes nothing', () => {
    const once = worldOf(opened(C2, { issueKey: ISSUE1 }), issueDetected(ISSUE1))
    const twice = after(once, issueDetected(ISSUE1, { summary: 'Something else', priority: 'low' }))
    expect(twice.issues).toStrictEqual(once.issues)
    expect(twice.cases[C2].notes).toStrictEqual(once.cases[C2].notes)
  })

  it('issue.resolved resolves once, and ignores an unknown key', () => {
    const resolved = after(worldOf(issueDetected(ISSUE1)), { type: 'issue.resolved', issueKey: ISSUE1, reason: 'handled' })
    expect(resolved.issues[ISSUE1]).toMatchObject({ status: 'resolved', resolvedAt: time(2) })
    const again = after(resolved, { type: 'issue.resolved', issueKey: ISSUE1, reason: 'staff_dismissed' })
    expect(again.issues).toStrictEqual(resolved.issues)
    const unknown = after(resolved, { type: 'issue.resolved', issueKey: 'nothing', reason: 'handled' })
    expect(unknown.issues).toStrictEqual(resolved.issues)
  })

  it('refsOf names the cases of the issue before and after its detection', () => {
    const before = worldOf(opened(C2, { issueKey: ISSUE1 }))
    const payload = issueDetected(ISSUE1)
    expect(stateApi.refsOf(payload, before).caseIds).toStrictEqual([C2])
    expect(stateApi.refsOf(payload, after(before, payload)).caseIds).toStrictEqual([C2])
  })
})

describe('case.history_imported', () => {
  const imported = (messages: CaseHistoryImported['messages']): CaseHistoryImported => ({
    type: 'case.history_imported',
    caseId: C1,
    source: 'channel_manager',
    messages,
  })
  const messages: CaseHistoryImported['messages'] = [
    { at: time(-60), from: 'staff', sentBy: 'Lena', text: 'Wir kümmern uns.', attachments: [] },
    { at: time(-120), from: 'guest', text: 'Die Heizung ist kalt.', attachments: ['radiator.jpg'] },
    { at: time(-119), from: 'automation', sentBy: 'Auto-reply', text: 'Danke, wir melden uns.', attachments: [] },
  ]

  it('adds one historical entry per message, oldest first, with ids by position', () => {
    const c = worldOf(opened(C1, { source: 'import', channel: 'channel_manager' }), imported(messages)).cases[C1]
    expect(c.transcript.map((e) => [e.id, e.from, e.sentBy, e.historical, e.mediaIds])).toStrictEqual([
      [`${C1}:h0`, 'guest', undefined, true, []],
      [`${C1}:h1`, 'automation', 'Auto-reply', true, []],
      [`${C1}:h2`, 'staff', 'Lena', true, []],
    ])
    expect(c.transcript[0]?.at).toBe(time(-120))
    expect(c.source).toBe('import')
  })

  it('does not count as guest contact and changes neither the status nor the last guest activity', () => {
    const start = worldOf(opened(C1, { source: 'import', channel: 'channel_manager' }))
    const withHistory = after(start, imported(messages))
    const c = withHistory.cases[C1]
    expect(c.guestContactCount).toBe(0)
    expect(c.status).toBe('open')
    expect(c.lastGuestActivityAt).toBe(start.cases[C1].lastGuestActivityAt)

    // The first live message is the first contact.
    const live = after(withHistory, guestMessage(C1, { messageId: message('live_1') })).cases[C1]
    expect(live.guestContactCount).toBe(1)
    expect(live.transcript.map((e) => e.historical ?? false)).toStrictEqual([true, true, true, false])
  })

  it('goes in front of what the system recorded, and a second import adds nothing twice', () => {
    const world = worldOf(opened(C1), guestMessage(C1), imported(messages), imported(messages))
    const transcript = world.cases[C1].transcript
    expect(transcript).toHaveLength(4)
    expect(transcript.at(-1)?.historical).toBeUndefined()
  })

  it('orders by instant when the times carry different offsets', () => {
    const mixed: CaseHistoryImported['messages'] = [
      // 08:30Z, written in Berlin winter time.
      { at: asId<IsoTime>('2026-11-28T09:30:00+01:00'), from: 'guest', text: 'first', attachments: [] },
      { at: asId<IsoTime>('2026-11-28T09:00:00Z'), from: 'automation', text: 'second', attachments: [] },
    ]
    const c = worldOf(opened(C1), imported(mixed)).cases[C1]
    expect(c.transcript.map((e) => [e.id, e.text])).toStrictEqual([
      [`${C1}:h0`, 'first'],
      [`${C1}:h1`, 'second'],
    ])
  })

  it('a later import with one more message adds exactly that message in its place and renumbers', () => {
    const [newest, oldest, middle] = messages
    if (newest === undefined || oldest === undefined || middle === undefined) throw new Error('fixture')
    const world = worldOf(opened(C1), guestMessage(C1), imported([newest, oldest]), imported(messages))
    expect(world.cases[C1].transcript.map((e) => [e.id, e.text])).toStrictEqual([
      [`${C1}:h0`, oldest.text],
      [`${C1}:h1`, middle.text],
      [`${C1}:h2`, newest.text],
      [message('guest_1'), 'Der Wasserhahn im Bad tropft'],
    ])
  })

  it('keeps two equal messages as two', () => {
    const twice: CaseHistoryImported['messages'] = [
      { at: time(-30), from: 'guest', text: 'Hallo?', attachments: [] },
      { at: time(-30), from: 'guest', text: 'Hallo?', attachments: [] },
    ]
    const once = worldOf(opened(C1), imported(twice))
    expect(once.cases[C1].transcript).toHaveLength(2)
    expect(after(once, imported(twice)).cases[C1].transcript).toStrictEqual(once.cases[C1].transcript)
  })

  it('leaves a handed-over case handed over', () => {
    const world = worldOf(opened(C1), { type: 'case.handed_over', caseId: C1, reason: 'guest_requested', summary: [] }, imported(messages))
    expect(world.cases[C1].status).toBe('handed_over')
  })

  it('is ignored for an unknown case', () => {
    const before = worldOf(opened(C2))
    const next = after(before, imported(messages))
    expect(next).toStrictEqual({ ...before, seq: next.seq })
  })
})

describe('notes never reach the transcript', () => {
  it('outside messages, devices, jobs, stays and issues leave the guest transcript as it is', () => {
    const before = neighbourhood()
    const next = after(
      before,
      externalMessage({ relatesTo: { unitId: U1 } }),
      SAMPLES['external.message_interpreted'],
      { ...SAMPLES['device.event_received'], unitId: U1 },
      { ...SAMPLES['job.updated'], job: plannedJob() },
      SAMPLES['stay.changed'],
      { ...SAMPLES['reservation.upserted'], reservation: reservation({ id: asId('res_new') }) },
    )
    for (const c of Object.values(next.cases)) expect(c.transcript).toStrictEqual(before.cases[c.id]?.transcript)
    expect(next.cases[C1].notes.map((n) => n.kind)).toStrictEqual(['external', 'external', 'device', 'job', 'stay', 'stay'])
  })

  it('a ticket id that does not exist does not block the fallback', () => {
    expect(noteRouting(externalMessage({ relatesTo: { ticketId: asId<TicketId>('ticket_none'), reservationId: RES1 } }))).toStrictEqual([C1])
  })
})
