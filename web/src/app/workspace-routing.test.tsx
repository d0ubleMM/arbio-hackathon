import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { demoStaffLink, findFixture, fixturePath } from '../fixtures'
import { App } from './App'

const render = (url: string) => renderToStaticMarkup(<MemoryRouter initialEntries={[url]}><App /></MemoryRouter>)

describe('operational links and design examples', () => {
  it('renders the static inbox only on its explicit gallery route', () => {
    const preview = fixturePath(findFixture('staff-inbox')!)
    expect(preview).toBe('/demo/staff?demo=staff-inbox')
    const markup = render(preview)
    expect(markup).toContain('Aktuellen Posteingang öffnen')
    expect(markup).not.toContain('Vorschlag übernehmen')
    expect(render('/staff?demo=staff-inbox')).not.toContain('Aktuellen Posteingang öffnen')
    expect(render('/demo/staff?demo=unknown')).not.toContain('Aktuellen Posteingang öffnen')
  })

  it('keeps a missing example distinct from an operational case or a different example', () => {
    expect(demoStaffLink('/staff/case/cas-fuse-3')).toBe('/demo/unavailable')
    expect(render('/demo/unavailable')).toContain('Für diesen Fall gibt es keine Beispielansicht')
    expect(render('/c/demo/case/cas-fuse-3')).toContain('Persönlicher Gästelink erforderlich')
    expect(render('/demo/c/demo/case/cas-wrong?demo=guest-on-the-way')).not.toContain('composer-dock')
  })

  it('opens each resident chat at its own transcript and gates the operational list', () => {
    const path = demoStaffLink('/staff/chats')
    expect(path).toBe('/demo/staff/chats?demo=staff-chats')
    const list = render(path)
    for (const name of ['staff-case-heating', 'staff-case-cleanliness']) {
      const fixture = findFixture(name)!
      expect(list).toContain(fixturePath(fixture) + '#conv-title')
      const backLink = render(fixturePath(fixture) + '#conv-title').match(/<a\b[^>]*class="workspace-back"[^>]*>/)?.[0]
      expect(backLink).toContain('href="' + path + '"')
    }
    expect(render('/staff/chats')).not.toContain('resident-chats__list')
  })

  it('requires a personal booking link for guest messages and team contact', () => {
    const markup = render(fixturePath(findFixture('guest-first-message')!))
    expect(markup).toContain('Öffne den Gästelink aus deiner Buchung')
    expect(markup).not.toContain('Team anrufen')
    expect(markup).not.toContain('Mit einer Person sprechen')
    expect(markup).not.toContain('composer-dock')
  })
})
