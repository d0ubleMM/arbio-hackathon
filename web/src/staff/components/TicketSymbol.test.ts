import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TicketRow } from '@core/contracts'
import { ExampleContext } from '../../app/context'
import { classifyTicketSymbol, TicketSymbol, ticketSymbolUrl, ticketSymbolVersion } from './TicketSymbol'

function sampleTicket(overrides: Partial<TicketRow> = {}): TicketRow {
  return {
    ticketId: 'tkt-lock-11' as TicketRow['ticketId'],
    title: 'Türschloss: Batterie fast leer',
    team: 'maintenance',
    scope: { level: 'unit', unitId: 'u-1' as never, buildingId: 'b-1' as never },
    scopeLabel: 'Lindenhof Studio 11',
    priority: 'high',
    status: 'accepted',
    nextStep: 'Batterie tauschen vor der Anreise',
    owner: 'contractor',
    caseIds: ['c-1' as never],
    ...overrides,
  }
}

describe('TicketSymbol', () => {
  it('builds a stable authenticated image URL that ignores status changes and updates on situation edits', () => {
    const base = sampleTicket()
    const dispatched = sampleTicket({ status: 'scheduled', nextStep: 'Techniker unterwegs' })
    const escalated = sampleTicket({ priority: 'emergency' })
    const renamed = sampleTicket({ title: 'Zentralheizung Vorderhaus aus' })

    expect(ticketSymbolVersion(base)).toBe(ticketSymbolVersion(dispatched))
    expect(ticketSymbolVersion(base)).not.toBe(ticketSymbolVersion(escalated))
    expect(ticketSymbolVersion(base)).not.toBe(ticketSymbolVersion(renamed))
    expect(ticketSymbolUrl(base)).toBe(`/api/staff/tickets/tkt-lock-11/symbol?v=${ticketSymbolVersion(base)}`)
  })

  it('renders the Gemini symbol endpoint in live mode and the fallback composite SVG in demo fixture mode', () => {
    const ticket = sampleTicket()
    const liveHtml = renderToStaticMarkup(createElement(TicketSymbol, { ticket, size: 'sm' }))
    expect(liveHtml).toContain('<img')
    expect(liveHtml).toContain('ticket__symbol--sm')
    expect(liveHtml).toContain(`/api/staff/tickets/tkt-lock-11/symbol?v=${ticketSymbolVersion(ticket)}`)

    const demoHtml = renderToStaticMarkup(createElement(ExampleContext.Provider, { value: 'morning' }, createElement(TicketSymbol, { ticket })))
    expect(demoHtml).toContain('<svg')
    expect(demoHtml).not.toContain('<img')
  })

  it('maps key Arbio operational situations cleanly without false lock or cleaning matches', () => {
    expect(classifyTicketSymbol(sampleTicket())).toMatchObject({ main: 'lock', badge: 'battery', accent: '#E0561B' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Schlossbatterie schwach' }))).toMatchObject({ main: 'lock', badge: 'battery' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Türcode ändert sich' }))).toMatchObject({ main: 'lock', badge: 'alert' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Boiler error code F.28' }))).toMatchObject({ main: 'boiler', badge: 'cross' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Wäschetrockner startet nicht' }))).toMatchObject({ main: 'washer', badge: 'cross' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Zentralheizung Vorderhaus aus', scope: { level: 'building', buildingId: 'b-1' as never }, priority: 'emergency' }))).toMatchObject({ main: 'building', badge: 'cross', accent: '#D92D20' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'WLAN ausgefallen', priority: 'normal' }))).toMatchObject({ main: 'wifi', badge: 'cross', accent: '#D08A14' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Abreisereinigung Top 7', team: 'cleaning' }))).toMatchObject({ main: 'cleaning', badge: 'clock' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Rauchmelder piept' }))).toMatchObject({ main: 'smoke', badge: 'wave' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Erstattung prüfen', team: 'guest_experience' }))).toMatchObject({ main: 'euro', badge: 'check' })
  })
})
