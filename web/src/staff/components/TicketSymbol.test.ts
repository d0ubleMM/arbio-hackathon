import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TicketRow } from '@core/contracts'
import { ExampleContext } from '../../app/context'
import { TicketArtwork } from './TicketArtwork'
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
  it('builds a cache-only image URL that follows the live situation', () => {
    const base = sampleTicket()
    const dispatched = sampleTicket({ status: 'scheduled', nextStep: 'Techniker unterwegs' })
    const escalated = sampleTicket({ priority: 'emergency' })
    const renamed = sampleTicket({ title: 'Zentralheizung Vorderhaus aus' })

    expect(ticketSymbolVersion(base)).not.toBe(ticketSymbolVersion(dispatched))
    expect(ticketSymbolVersion(base)).not.toBe(ticketSymbolVersion(escalated))
    expect(ticketSymbolVersion(base)).not.toBe(ticketSymbolVersion(renamed))
    expect(ticketSymbolUrl(base)).toBe(`/api/staff/ticket-artwork/tkt-lock-11/image?cached=1&v=${ticketSymbolVersion(base)}`)
  })

  it('renders a local pictogram alongside the cache-only image for live tickets', () => {
    const ticket = sampleTicket()
    const liveHtml = renderToStaticMarkup(createElement(TicketSymbol, { ticket, size: 'sm' }))
    expect(liveHtml).toContain('<img')
    expect(liveHtml).toContain('<svg')
    expect(liveHtml).toContain('ticket__symbol--sm')
    expect(liveHtml).toContain(`/api/staff/ticket-artwork/tkt-lock-11/image?cached=1&amp;v=${ticketSymbolVersion(ticket)}`)

    const demoHtml = renderToStaticMarkup(createElement(ExampleContext.Provider, { value: 'morning' }, createElement(TicketSymbol, { ticket })))
    expect(demoHtml).toContain('<svg')
    expect(demoHtml).not.toContain('<img')
    const archived = renderToStaticMarkup(createElement(TicketSymbol, { ticket: sampleTicket({ status: 'closed' }) }))
    expect(archived).toContain('<svg')
    expect(archived).not.toContain('<img')
  })

  it.each([
    ['Heizkörper reinigen', 'cleanliness', 'cleaning'],
    ['Clean the hot water tap', 'cleanliness', 'cleaning'],
    ['Reinigungspartner meldet: kein Warmwasser', 'hot_water', 'water'],
    ['Cleaning partner reports a heating outage', 'heating', 'boiler'],
  ])('shows the same work on the focus card and queue for %s', (title, motif, glyph) => {
    const ticket = sampleTicket({ title, team: 'cleaning' })
    const card = renderToStaticMarkup(createElement(TicketArtwork, { ticket, category: 'cleanliness', live: false }))
    expect(card).toContain('data-motif="' + motif + '"')
    expect(classifyTicketSymbol(ticket).main).toBe(glyph)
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
    expect(classifyTicketSymbol(sampleTicket({ title: 'Reinigungspartner meldet: kein Warmwasser', team: 'cleaning' }))).toMatchObject({ main: 'water', badge: 'cross' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Heating outage reported by cleaning partner', team: 'central_ops' }))).toMatchObject({ main: 'boiler', badge: 'cross' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Rückfrage klären', team: 'central_ops' }))).toMatchObject({ main: 'wrench' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Rauchmelder piept' }))).toMatchObject({ main: 'smoke', badge: 'wave' })
    expect(classifyTicketSymbol(sampleTicket({ title: 'Erstattung prüfen', team: 'guest_experience' }))).toMatchObject({ main: 'euro', badge: 'check' })
  })
})
