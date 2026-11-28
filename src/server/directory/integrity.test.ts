import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, GuestId, SeedReference, StaffId, UnitId } from '@core/contracts'
import { findReferenceIssues } from './index'
import { at, buildTinyReference, ids, nth } from './test-support'

/** Applies one change to the fixture and returns the codes of the issues that the change causes. */
function codesAfter(change: (reference: SeedReference) => void): string[] {
  const reference = buildTinyReference()
  change(reference)
  return findReferenceIssues(reference).map((issue) => issue.code)
}

describe('findReferenceIssues', () => {
  it('finds nothing in consistent data', () => {
    expect(findReferenceIssues(buildTinyReference())).toEqual([])
  })

  it('reports ids that are used twice, per kind', () => {
    const reference = buildTinyReference()
    const [unit] = reference.units
    const [guest] = reference.guests
    if (!unit || !guest) throw new Error('fixture entries are missing')
    reference.units.push({ ...unit })
    reference.guests.push({ ...guest })
    reference.staff.push({ id: asId<StaffId>('s_1'), name: 'Staff Twin' })
    expect(findReferenceIssues(reference)).toEqual([
      { code: 'duplicate_id', subject: `unit ${ids.flatA}`, detail: 'id is used more than once' },
      { code: 'duplicate_id', subject: 'guest g_1', detail: 'id is used more than once' },
      { code: 'duplicate_id', subject: 'staff s_1', detail: 'id is used more than once' },
    ])
  })

  it('reports references that do not resolve', () => {
    const reference = buildTinyReference()
    const [unit] = reference.units
    const [stay] = reference.reservations
    const electrician = reference.contractors[1]
    if (!unit || !stay || !electrician) throw new Error('fixture entries are missing')
    unit.buildingId = asId<BuildingId>('b_gone')
    stay.unitId = asId<UnitId>('u_gone')
    stay.guestId = asId<GuestId>('g_gone')
    electrician.serviceBuildingIds = [ids.north, asId<BuildingId>('b_gone')]
    reference.secrets.push({ unitId: asId<UnitId>('u_gone'), name: 'door_code', value: 'x' })

    const issues = findReferenceIssues(reference).filter((issue) => issue.code === 'unknown_reference')
    expect(issues.map((issue) => `${issue.subject}: ${issue.detail}`)).toEqual([
      `unit ${ids.flatA}: building b_gone does not exist`,
      'reservation r_later: unit u_gone does not exist',
      'reservation r_later: guest g_gone does not exist',
      `contractor ${ids.electrician}: building b_gone does not exist`,
      'secret door_code: unit u_gone does not exist',
    ])
  })

  it('reports stays that cannot be', () => {
    expect(codesAfter((reference) => { nth(reference.reservations, 0).checkOut = nth(reference.reservations, 0).checkIn })).toEqual(['invalid_stay'])
    expect(codesAfter((reference) => { nth(reference.reservations, 0).checkIn = at('soon') })).toEqual(['invalid_stay'])
    expect(codesAfter((reference) => { nth(reference.reservations, 0).nights = 0 })).toEqual(['invalid_stay'])
    expect(codesAfter((reference) => { nth(reference.reservations, 0).guestCount = 1.5 })).toEqual(['invalid_stay'])
    expect(codesAfter((reference) => { nth(reference.reservations, 0).totalPrice.amountMinor = 99.5 })).toEqual(['invalid_stay'])
  })

  it('reports two active reservations for the same unit at the same time, but not a cancelled one', () => {
    const doubleBooked = buildTinyReference()
    const cancelled = doubleBooked.reservations.find((reservation) => reservation.id === 'r_cancelled_next')
    if (!cancelled) throw new Error('fixture has no r_cancelled_next')
    expect(findReferenceIssues(doubleBooked)).toEqual([])
    cancelled.status = 'upcoming'
    expect(findReferenceIssues(doubleBooked)).toEqual([
      { code: 'overlapping_stays', subject: 'reservation r_cancelled_next', detail: `overlaps reservation r_next in unit ${ids.flatA}` },
    ])
  })

  it('does not call a departure and an arrival at the same moment an overlap', () => {
    expect(codesAfter((reference) => {
      const next = reference.reservations.find((reservation) => reservation.id === 'r_next')
      if (next) next.checkIn = at('2026-11-29T10:00:00.000Z')
    })).toEqual([])
  })

  it('reports secrets that are listed without a value, supplied without being listed, or supplied twice', () => {
    expect(codesAfter((reference) => { nth(reference.units, 1).secrets.push('door_code') })).toEqual(['secret_mismatch'])
    expect(codesAfter((reference) => { reference.secrets.push({ unitId: ids.flatB, name: 'wifi_password', value: 'x' }) })).toEqual(['secret_mismatch'])
    expect(codesAfter((reference) => { reference.secrets.push({ unitId: ids.flatA, name: 'door_code', value: 'other' }) })).toEqual(['secret_mismatch'])
  })

  it('reports contractor contacts that cannot be used', () => {
    expect(codesAfter((reference) => { nth(reference.contractors, 0).contact.addressE164 = '0155 5550 151' })).toEqual(['invalid_contact'])
    expect(codesAfter((reference) => { nth(reference.contractors, 1).contact.addressE164 = '0049 155 5550 151' })).toEqual(['invalid_contact'])
  })

  it('reports working hours that are not ordered "HH:mm" slots', () => {
    expect(codesAfter((reference) => { nth(reference.contractors, 0).workingHours = { 2: [{ from: '8:00', to: '16:00' }] } })).toEqual(['invalid_hours'])
    expect(codesAfter((reference) => { nth(reference.contractors, 0).workingHours = { 2: [{ from: '18:00', to: '08:00' }] } })).toEqual(['invalid_hours'])
    expect(codesAfter((reference) => { nth(reference.contractors, 0).workingHours = { 0: [{ from: '00:00', to: '24:00' }] } })).toEqual(['invalid_hours'])
    expect(codesAfter((reference) => { nth(reference.contractors, 0).workingHours = {} })).toEqual([])
  })

  it('never repeats names, phone numbers or secret values', () => {
    const reference = buildTinyReference()
    nth(reference.contractors, 0).contact.addressE164 = 'call me on 0155 5550 151'
    reference.secrets.push({ unitId: asId<UnitId>('u_gone'), name: 'door_code', value: 'TOP-SECRET-1234' })
    reference.guests.push({ ...nth(reference.guests, 0) })
    const text = JSON.stringify(findReferenceIssues(reference))
    expect(text).not.toContain('5550')
    expect(text).not.toContain('TOP-SECRET')
    expect(text).not.toContain('Guest One')
  })
})
