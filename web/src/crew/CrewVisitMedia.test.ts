import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { CrewVisitMedia, type VisitMediaScope } from './CrewVisitMedia'

const scope: VisitMediaScope = { caseId: 'case-a', visitId: 'visit-a', caseLabel: 'Waschbecken', before: [] }
function render(scopes: VisitMediaScope[], cleaning = true) {
  return renderToStaticMarkup(createElement(CrewVisitMedia, { scopes, cleaning, jobId: 'job-a', refresh: async () => {}, close: () => {} }))
}

it('requires an explicit case choice for grouped jobs before offering the capture controls', () => {
  const view = render([scope, { ...scope, caseId: 'case-b', visitId: 'visit-b', caseLabel: 'Spüle' }])
  expect(view).toContain('Anliegen auswählen')
  expect(view).toContain('Waschbecken')
  expect(view).toContain('Spüle')
  expect(view).not.toContain('type="file"')
})

it('offers initial photo and original-sound video for a single case and requires a real before photo for after', () => {
  const view = render([scope])
  expect(view).toMatch(/name="phase" checked=""\/>Vor Beginn/)
  expect(view.match(/<input[^>]*>Nachher/)?.[0]).toContain('disabled=""')
  expect(view).toContain('Video mit Originalton')
  expect(view).toContain('capture="environment"')
  expect(view).toContain('Audiodatei wählen')
  expect(view).not.toContain('src="')
  const joined = render([{ ...scope, before: [{ mediaId: 'm1', subject: 'Waschbecken' }] }], false)
  expect(joined).toMatch(/name="phase" checked=""\/>Im Verlauf/)
  expect(joined.match(/<input[^>]*>Nachher/)?.[0]).not.toContain('disabled=""')
})
