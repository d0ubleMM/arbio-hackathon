import { describe, expect, it } from 'vitest'
import type { QuestionCard, TicketRow } from '@core/contracts'
import { staffInbox } from '../fixtures/staff'
import { currentTicketQuestion, ticketDecision, ticketNextStep } from './ticket-next-step'

const sample = staffInbox.tickets[0]!
const staff: TicketRow = {
  ...sample,
  status: 'open',
  owner: 'staff',
  team: 'guest_comms',
  nextStep: 'Guest Communication has the next action',
}

describe('staff ticket instructions', () => {
  const question: QuestionCard = {
    ...staffInbox.questions[0]!, ticketId: staff.ticketId, team: 'maintenance', text: 'Can this wait until morning?',
  }

  it('shows only the active projected question when several are attached to the ticket', () => {
    const other = { ...question, questionId: 'another' as QuestionCard['questionId'] }
    expect(currentTicketQuestion({ ...staff, nextQuestionId: other.questionId }, [question, other])).toBe(other)
    expect(currentTicketQuestion(staff, [question, other])).toBeUndefined()
    expect(currentTicketQuestion(staff, [question])).toBe(question)
    expect(currentTicketQuestion({ ...staff, owner: 'guest' }, [question])).toBeUndefined()
  })

  it('summarizes an overnight fee in the staff language and preserves a contact call instruction', () => {
    const approval: QuestionCard = { ...question, afterHoursCallOut: true, amount: { amountMinor: 5910, currency: 'EUR' } }
    expect(ticketDecision(approval, 'de')).toMatch(/^Notdienstpauschale von 59,10\s€ freigeben\?$/)
    expect(ticketDecision(approval, 'en')).toBe('Approve the €59.10 call-out fee?')
    expect(ticketDecision({ ...question, contactCall: { kind: 'building_management', contacts: [], work: 'Check the main boiler' } }, 'en'))
      .toBe('Call the building management emergency line')
  })

  it('uses the active language for a generated staff action', () => {
    expect(ticketNextStep(staff, 'de')).toBe('Guest Communication übernimmt den nächsten Schritt.')
    expect(ticketNextStep(staff, 'en')).toBe(staff.nextStep)
    expect(ticketNextStep({ ...staff, team: 'maintenance', nextStep: 'Technicians is working on this ticket' }, 'de')).toBe(
      'Technik bearbeitet das Ticket.',
    )
  })
  it('names the emergency line and its contact in the selected language', () => {
    const row: TicketRow = { ...staff, nextCall: { kind: 'building_management', contactName: 'Reception' } }
    expect(ticketNextStep(row, 'de')).toBe('Notdienst der Hausverwaltung anrufen · Reception')
    expect(ticketNextStep(row, 'en')).toBe('Call the building management emergency line · Reception')
  })
  it('keeps free text and a question quoting a template as entered', () => {
    for (const nextStep of ['Guest Communication: Guest Communication has the next action', 'The tap is still dripping.']) {
      expect(ticketNextStep({ ...staff, nextStep }, 'de')).toBe(nextStep)
    }
    expect(ticketNextStep({ ...staff, owner: 'agent' }, 'de')).toBe(staff.nextStep)
  })
  it('preserves contractor details and scheduled times', () => {
    const visit: TicketRow = {
      ...staff,
      owner: 'contractor',
      contractorName: 'A. Winter',
      status: 'scheduled',
      nextStep: 'A. Winter comes 16:00–17:00 (window passed, no report yet)',
    }
    expect(ticketNextStep(visit, 'de')).toBe(
      'A. Winter kommt 16:00–17:00 Uhr. Das Zeitfenster ist vorbei, der Bericht steht aus.',
    )
    const follow: TicketRow = {
      ...visit,
      status: 'awaiting_follow_up',
      nextStep: 'A. Winter has to come back (part: replacement valve 2A)',
    }
    expect(ticketNextStep(follow, 'de')).toContain('replacement valve 2A')
  })
  it('replaces a legacy contractor ID only in a recognized instruction', () => {
    const id = sample.contractorId!
    const row: TicketRow = { ...sample, owner: 'contractor', status: 'accepted', contractorName: id, nextStep: id + ' has to give a time' }
    expect(ticketNextStep(row, 'en')).toBe('The contractor has to give a time')
    expect(ticketNextStep(row, 'de')).toBe('Der Dienstleister gibt einen Termin an.')
    const note = id + ' called about a second job'
    expect(ticketNextStep({ ...row, nextStep: note }, 'en')).toBe(note)
  })
})
