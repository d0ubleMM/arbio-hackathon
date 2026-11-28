import { describe, expect, it } from 'vitest'
import { loadArbioPack } from '../../../data/arbio/load'
import { jobsOfReservation } from '../../../data/arbio/indexes'
import { reservationDoorCodes } from '../../../data/arbio/to-reference'
import type { RedactedText, Redactor } from '../../core/contracts/security'
import { loadPilotReference } from './reference'

describe('pilot mapping of the official reference pack', () => {
  it('projects only the jobs of the requested reservation with bounded titles, statuses and dates', () => {
    const pack = loadArbioPack()
    const { reference, partnerJobs } = loadPilotReference()
    let total = 0
    for (const reservation of reference.reservations) {
      const expected = jobsOfReservation(pack, reservation.id)
      const jobs = partnerJobs(reservation.id, 'en')
      expect(jobs.length).toBe(expected.length)
      for (const row of jobs) {
        expect(Object.keys(row).sort()).toEqual(['status','title','when'])
        expect(['Maintenance','Cleaning','Departure cleaning','Additional cleaning','Washing machine service','Water heater service','Wi-Fi service','Lock service','Bathroom maintenance'].includes(row.title)).toBe(true)
        expect(['not_started','in_progress','finished','cancelled','unknown'].includes(row.status)).toBe(true)
        expect(row.when === '' || row.when === new Date(row.when).toISOString()).toBe(true)
      }
      total += jobs.length
    }
    expect(total).toBe(pack.jobs.filter(job => job.reservationResourceId !== null).length)
    expect(total).toBeGreaterThan(0)
    expect(partnerJobs('unknown-reservation')).toEqual([])
    if ('history' in reference) expect(Object.keys(reference.history as object)).toHaveLength(0)
  })

  it('masks actual reservations’ personal access codes and unit secrets without granting unit-wide access to personal credentials', () => {
    const pack = loadArbioPack()
    const pilot = loadPilotReference()
    const personal = reservationDoorCodes(pack).find(p => p.code.length >= 4)!
    const publicSecret = pilot.reference.secrets.find(s => s.unitId === personal.unitId && s.name === 'wifi_password')
    const unchanged = (s:string) => s as RedactedText
    const base: Redactor = { generic:unchanged, forReservation:()=>unchanged }
    const redact = pilot.scopeRedactor(base).forReservation(personal.reservationId)
    expect(redact('Personal code ' + personal.code).includes(personal.code)).toBe(false)
    expect(pilot.reference.secrets.some(s => s.value === personal.code)).toBe(false)
    expect(publicSecret !== undefined).toBe(true)
    if (publicSecret) expect(redact(publicSecret.value).includes(publicSecret.value)).toBe(false)
    const rows = JSON.stringify(pilot.partnerJobs(personal.reservationId))
    expect(rows.includes(personal.code)).toBe(false)
  })
})
