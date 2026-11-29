// @ts-expect-error The web build has no Node types; vitest runs this file in Node.
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import type { IsoTime, StaffCallRow } from '@core/contracts'
import { asId } from '@core/contracts'
import { App } from '../app/App'
import { LanguageScope } from '../app/i18n'
import type { Lang } from '../app/format'
import { findFixture, fixturePath } from '../fixtures'
import { CallsScreen, CallStrip } from './CallsPage'
import { callKindLabel, callSinceText, callsShortText, callsWaitingText } from './calls-logic'
import { StaffShell } from './StaffShell'

const now = new Date('2026-11-29T12:10:00.000Z')
const call = (over: Partial<StaffCallRow> = {}): StaffCallRow => ({
  caseId: asId('cas-heat-31'), unitLabel: 'Lindenhof Loft 31', buildingName: 'Lindenhof', guestName: 'Anna Zielińska',
  kind: 'whatsapp_ai', state: 'waiting', since: '2026-11-29T12:08:00.000Z' as IsoTime,
  joinPath: '/staff/case/cas-heat-31/whatsapp-call', ...over,
})
const running = call({ caseId: asId('cas-clean-41'), unitLabel: 'Kanalblick Loft 4.1', buildingName: 'Kanalblick', guestName: undefined,
  kind: 'browser', state: 'connected', joinPath: '/staff/case/cas-clean-41' })

const inLang = (lang: Lang, node: React.ReactNode) => renderToStaticMarkup(
  <MemoryRouter><LanguageScope lang={lang} setLang={() => {}}>{node}</LanguageScope></MemoryRouter>)

describe('calls folder texts', () => {
  it('counts waiting calls in German and English', () => {
    expect(callsWaitingText(1, 'de')).toBe('1 Anruf wartet auf dich')
    expect(callsWaitingText(2, 'de')).toBe('2 Anrufe warten auf dich')
    expect(callsWaitingText(1, 'en')).toBe('1 call is waiting for you')
    expect(callsWaitingText(3, 'en')).toBe('3 calls are waiting for you')
    expect(callsShortText(2, 'de')).toBe('2 Anrufe warten')
  })

  it('names each kind of call and how long it waits', () => {
    expect(callKindLabel('whatsapp_ai', 'de')).toBe('WhatsApp-Anruf mit KI')
    expect(callKindLabel('whatsapp', 'de')).toBe('WhatsApp-Anruf')
    expect(callKindLabel('browser', 'de')).toBe('Audiogespräch im Browser')
    expect(callSinceText(call(), now, 'de')).toBe('wartet seit 2 Min.')
    expect(callSinceText(call(), now, 'en')).toBe('waiting for 2 min')
    expect(callSinceText(call({ since: '2026-11-29T12:09:40.000Z' as IsoTime }), now, 'de')).toBe('wartet seit unter 1 Min.')
    expect(callSinceText(running, now, 'de')).toBe('läuft seit 2 Min.')
  })
})

describe('calls page', () => {
  it('shows waiting calls with the join pill and running calls without it', () => {
    const html = inLang('de', <CallsScreen calls={[call(), running]} now={now} demo={null} />)
    expect(html).toContain('<h1>Anrufe</h1>')
    expect(html).toContain('Hier wartet ein Gast auf dich. Tritt dem Gespräch direkt bei.')
    expect(html).toContain('Lindenhof Loft 31 · Lindenhof')
    expect(html).toContain('Anna Zielińska')
    expect(html).toContain('WhatsApp-Anruf mit KI')
    expect(html).toContain('wartet seit 2 Min.')
    expect(html.match(/Jetzt beitreten/g)).toHaveLength(1)
    expect(html).toContain('href="/staff/case/cas-heat-31/whatsapp-call" target="_blank" rel="noopener noreferrer"')
    expect(html.match(/Fall öffnen/g)).toHaveLength(2)
    expect(html).toContain('Läuft gerade')
    expect(html.indexOf('Läuft gerade')).toBeLessThan(html.indexOf('Kanalblick Loft 4.1'))
    expect(html).toContain('Audiogespräch im Browser')
    expect(html).not.toContain('Gerade wartet kein Anruf')
    expect(html).toContain('class="call-pulse"')
  })

  it('opens other calls on the case page in the same tab', () => {
    const html = inLang('de', <CallsScreen calls={[call({ kind: 'whatsapp', joinPath: '/staff/case/cas-heat-31' })]} now={now} demo={null} />)
    expect(html).toContain('href="/staff/case/cas-heat-31"')
    expect(html).not.toContain('target="_blank"')
  })

  it('has an empty state, also without calling configured, and English strings', () => {
    for (const calls of [[], undefined]) {
      const html = inLang('de', <CallsScreen calls={calls} now={now} demo={null} />)
      expect(html).toContain('Gerade wartet kein Anruf.')
      expect(html).not.toContain('Jetzt beitreten')
    }
    const onlyRunning = inLang('de', <CallsScreen calls={[running]} now={now} demo={null} />)
    expect(onlyRunning).toContain('Gerade wartet kein Anruf.')
    expect(onlyRunning).toContain('Läuft gerade')
    const en = inLang('en', <CallsScreen calls={[call(), call({ caseId: asId('cas-2') })]} now={now} demo={null} />)
    expect(en).toContain('<h1>Calls</h1>')
    expect(en).toContain('2 guests are waiting for you here. Join a call right away.')
    expect(en).toContain('Join now')
    expect(en).toContain('Open case')
    expect(inLang('en', <CallsScreen calls={[]} now={now} demo={null} />)).toContain('No call is waiting right now.')
  })

  it('renders the example page under /demo', () => {
    const fixture = findFixture('staff-calls')!
    expect(fixturePath(fixture)).toBe('/demo/staff/calls?demo=staff-calls')
    const html = renderToStaticMarkup(<MemoryRouter initialEntries={[fixturePath(fixture)]}><App /></MemoryRouter>)
    expect(html).toContain('Lindenhof Loft 31')
    expect(html).toContain('Läuft gerade')
    expect(html).toContain('aria-current="page" class="rail-link is-active" href="/demo/staff/calls?demo=staff-calls"')
  })
})

describe('inbox strip', () => {
  it('shows the count, the first waiting call and the way to all calls', () => {
    const one = inLang('de', <CallStrip calls={[running, call()]} demo={null} />)
    expect(one).toContain('1 Anruf wartet auf dich')
    expect(one).toContain('Lindenhof Loft 31 · Lindenhof · Anna Zielińska')
    expect(one).toContain('Jetzt beitreten')
    expect(one).toContain('href="/staff/calls"')
    expect(one).toContain('Alle Anrufe')
    const two = inLang('de', <CallStrip calls={[call(), call({ caseId: asId('cas-2'), unitLabel: 'Studio 2' })]} demo={null} />)
    expect(two).toContain('2 Anrufe warten auf dich')
    expect(two).not.toContain('Studio 2')
  })

  it('is absent when nothing waits', () => {
    expect(inLang('de', <CallStrip calls={[]} demo={null} />)).toBe('')
    expect(inLang('de', <CallStrip calls={undefined} demo={null} />)).toBe('')
    expect(inLang('de', <CallStrip calls={[running]} demo={null} />)).toBe('')
  })
})

describe('calls entry in the sidebar', () => {
  const shell = (calls: StaffCallRow[]) => inLang('de',
    <StaffShell demo={null} session={{ status: 'signed_in', me: { staffId: 'stf-1', name: 'Lena' } }} calls={calls}
      onLogin={async () => null} onLogout={() => {}} onRetry={() => {}}><p>page</p></StaffShell>)

  it('links to the calls page and shows a count and a pulsing dot while calls wait', () => {
    const html = shell([call(), call({ caseId: asId('cas-2') }), running])
    expect(html).toContain('href="/staff/calls"')
    expect(html).toContain('<span>Anrufe</span>')
    expect(html).toContain('aria-label="2 Anrufe warten"')
    expect(html).toContain('rail-count--call')
    expect(html).toContain('call-pulse rail-call-pulse')
    expect(html).toContain('2 Anrufe warten')
  })

  it('stays quiet without waiting calls', () => {
    const html = shell([running])
    expect(html).toContain('<span>Anrufe</span>')
    expect(html).not.toContain('call-pulse')
    expect(html).not.toContain('rail-count--call')
    expect(html).not.toContain('rail-call-alert')
  })

  it('stops the pulse for people who prefer reduced motion', () => {
    const css: string = readFileSync(new URL('../styles/workspace.css', import.meta.url), 'utf8')
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{ \.call-pulse::after \{ animation: none;/)
  })
})
