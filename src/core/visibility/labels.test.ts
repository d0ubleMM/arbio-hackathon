import { describe, expect, it } from 'vitest'
import { PEOPLE_LABELS, priorityLabel, teamLabel } from './index'
import { clockText, nextShiftStart, backOfficeOpen } from './time'
import { seedPolicyRules } from '@data/seed'

describe('labels for people', () => {
  it("priorities in Arbio's words, German and English", () => {
    expect((['emergency', 'high', 'normal', 'low'] as const).map((p) => priorityLabel(p, 'de'))).toEqual(['Dringend', 'Hoch', 'Mittel', 'Niedrig'])
    expect((['emergency', 'high', 'normal', 'low'] as const).map((p) => priorityLabel(p, 'en'))).toEqual(['Urgent', 'High', 'Medium', 'Low'])
  })

  it("teams in Arbio's words, with every team of the contract in the table", () => {
    expect(Object.keys(PEOPLE_LABELS.team).sort()).toEqual(['central_ops', 'cleaning', 'finance', 'guest_comms', 'guest_experience', 'local_ops', 'maintenance'])
    expect(teamLabel('guest_comms', 'de')).toBe('Guest Communication')
    expect(teamLabel('local_ops', 'en')).toBe('Property Management')
    expect(teamLabel('finance', 'en')).toBe('FinOps')
    expect(teamLabel('maintenance', 'de')).toBe('Technik')
    expect(teamLabel('maintenance', 'en')).toBe('Technicians')
    expect(teamLabel('cleaning', 'de')).toBe('Reinigung')
    // Unknown languages fall back to English.
    expect(teamLabel('cleaning', 'fr')).toBe('Cleaning')
  })
})

describe('back-office hours (07:00 to 23:00 Berlin)', () => {
  it('knows when someone is in, across midnight and the winter offset', () => {
    expect(backOfficeOpen(new Date('2026-11-28T05:59:00.000Z'), seedPolicyRules)).toBe(false)
    expect(backOfficeOpen(new Date('2026-11-28T06:00:00.000Z'), seedPolicyRules)).toBe(true)
    expect(backOfficeOpen(new Date('2026-11-28T21:59:00.000Z'), seedPolicyRules)).toBe(true)
    expect(backOfficeOpen(new Date('2026-11-28T22:00:00.000Z'), seedPolicyRules)).toBe(false)
    expect(nextShiftStart(new Date('2026-11-28T22:30:00.000Z'), seedPolicyRules).toISOString()).toBe('2026-11-29T06:00:00.000Z')
    expect(nextShiftStart(new Date('2026-11-28T02:30:00.000Z'), seedPolicyRules).toISOString()).toBe('2026-11-28T06:00:00.000Z')
    // Summer time: 07:00 in Berlin is 05:00 UTC.
    expect(nextShiftStart(new Date('2026-07-01T01:00:00.000Z'), seedPolicyRules).toISOString()).toBe('2026-07-01T05:00:00.000Z')
    expect(clockText(new Date('2026-11-28T23:00:00.000Z'), 'Europe/Berlin')).toBe('00:00')
  })
})
