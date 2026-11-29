import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { StaffCaseRow, TicketRow } from '@core/contracts'
import { staffInbox } from '../fixtures/staff'
import { TicketResponsibility } from './components/TicketPresentation'

const sample = staffInbox.cases[0]!
const ticket = { ...staffInbox.tickets[0]!, caseIds: [sample.caseId] }
const render = (cases: StaffCaseRow[], next: TicketRow = ticket) =>
  renderToStaticMarkup(<TicketResponsibility cases={cases} ticket={next} />)

describe('ticket responsibility', () => {
  it('shows the current case handler independently of the next ticket action', () => {
    const row = { ...sample, handledBy: 'team' as const, status: 'handed_over' as const }
    const next = { ...ticket, owner: 'contractor' as const, contractorName: 'Hausservice' }
    for (const [current, label] of [
      [{ ...row, handledBy: 'assistant' }, 'Wartet auf Übernahme'],
      [{ ...row, handledBy: 'assistant', status: 'open' }, 'Arbio-Agent'],
      [row, 'Vom Team übernommen'],
      [{ ...row, staffHandler: { kind: 'self' } }, 'Du'],
      [{ ...row, staffHandler: { kind: 'available' } }, 'Zur Übernahme frei'],
      [{ ...row, staffHandler: { kind: 'named', name: 'Alex' } }, 'Alex'],
    ] as const) {
      const text = render([current], next)
      expect(text).toContain(`<dd>${label}</dd>`)
      expect(text).toContain('<dd>Hausservice</dd>')
    }
  })

  it('distinguishes an unknown case, a resolved case and a standalone ticket', () => {
    expect(render([])).toContain('<dd>Keine Angabe</dd>')
    expect(render([], { ...ticket, resolvedCases: [{ caseId: sample.caseId, unitLabel: 'Studio' }] })).toContain('<dd>gelöst</dd>')
    expect(render([], { ...ticket, caseIds: [] })).not.toContain('Betreuung des Gästefalls')
  })

  it('uses the contractor role if an older view used the internal ID as the name', () => {
    const next: TicketRow = { ...ticket, owner: 'contractor', team: 'maintenance', contractorName: ticket.contractorId }
    expect(render([], next)).toContain('<dd>Technik</dd>')
  })
})
