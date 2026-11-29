import { describe, expect, it } from 'vitest'
import type { GuestCaseView, Team, TicketId } from '@core/contracts'
import { WIFI_CHECK } from '../wifi'
import { visibilityApi } from './index'
import { RECONCILER, S09, Story, fixedClock, viewDeps } from './test-support'

/**
 * Audit item wlan-8: the remote Wi-Fi check is a job of the office team. Nobody is found and sent, so the guest
 * must not read "being arranged" or "we are arranging help".
 */

const EMPTY_BRIEF = { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' as const }, likelyParts: [] }

function withJob(input: { team: Team; workRuleId: string; needsAccess: boolean; guestLabel: string; language?: 'de' | 'en' }): { story: Story; ticketId: TicketId; view: () => GuestCaseView } {
  const story = new Story()
  const stay = { ...S09, language: input.language ?? 'de' }
  const caseId = story.openCase(stay, '2026-11-28T09:00:00.000Z', { history: false })
  const ticketId = story.ids.next('ticket')
  story.add(
    '2026-11-28T09:10:00.000Z',
    {
      type: 'ticket.created',
      ticketId,
      caseIds: [caseId],
      scope: { level: 'reservation', reservationId: stay.reservationId, unitId: stay.unitId, buildingId: stay.buildingId },
      team: input.team,
      category: 'wifi',
      title: 'WLAN-Ferndiagnose und Störungsmeldungen prüfen',
      guestLabel: input.guestLabel,
      priority: 'normal',
      needsAccess: input.needsAccess,
      brief: EMPTY_BRIEF,
      derivedFrom: { playbookId: 'wifi', playbookVersion: 1, workRuleId: input.workRuleId },
      dedupeKey: `test|${input.workRuleId}`,
    },
    RECONCILER,
  )
  return { story, ticketId, view: () => visibilityApi.guestCase(story.world(), caseId, viewDeps(fixedClock('2026-11-28T09:12:00.000Z'))) }
}

const stepOf = (view: GuestCaseView, ticketId: TicketId) => view.steps.find((step) => step.id === `ticket:${ticketId}`)

describe('wlan-8: what the guest reads about a job of the office team', () => {
  it('the remote Wi-Fi check: the team checks from afar, nothing is being arranged, and the guest has nothing to do', () => {
    const job = withJob({ team: 'central_ops', workRuleId: WIFI_CHECK, needsAccess: false, guestLabel: 'Wir prüfen die Internetverbindung' })
    const view = job.view()
    expect(view.headline).toMatch(/^Unser Team prüft die Verbindung aus der Ferne, du musst dafür nichts tun\. Du hörst bis spätestens \d{2}:\d{2} von uns\.$/)
    expect(stepOf(view, job.ticketId)).toMatchObject({ label: 'Wir prüfen die Internetverbindung', detail: 'Liegt bei unserem Team' })
    expect(JSON.stringify(view)).not.toMatch(/organisier|Sie\b/)
  })

  it('once a colleague took the job in the ticket desk, the step says that the team is working on it', () => {
    const job = withJob({ team: 'central_ops', workRuleId: WIFI_CHECK, needsAccess: false, guestLabel: 'Wir prüfen die Internetverbindung' })
    job.story.add('2026-11-28T09:11:00.000Z', { type: 'ticket.updated', ticketId: job.ticketId, changes: { deskProgress: 'working' }, reason: 'Ich prüfe den Anschluss beim Anbieter.' })
    expect(stepOf(job.view(), job.ticketId)?.detail).toBe('Unser Team arbeitet daran')
  })

  it('another office job reads "our team takes care of this", in English as well', () => {
    const job = withJob({ team: 'guest_experience', workRuleId: 'review_stay', needsAccess: false, guestLabel: 'We review your stay', language: 'en' })
    const view = job.view()
    expect(view.headline).toMatch(/^Our team is taking care of this\. You will hear from us by \d{2}:\d{2} at the latest\.$/)
    expect(stepOf(view, job.ticketId)?.detail).toBe('With our team')
  })

  it('a job for a craftsman still reads as being arranged', () => {
    const job = withJob({ team: 'maintenance', workRuleId: 'check_router', needsAccess: true, guestLabel: 'Ein Techniker prüft den Router' })
    const view = job.view()
    expect(view.headline).toMatch(/^Wir organisieren einen Techniker\./)
    expect(stepOf(view, job.ticketId)?.detail).toBe('Wird organisiert')
  })
})
