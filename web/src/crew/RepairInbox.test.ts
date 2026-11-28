import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { RepairInbox, type RepairListing } from './RepairInbox'

const empty = 'Dir ist aktuell kein Auftrag zugewiesen'
const job = {id:'test-job', unit:'Wohnung 11', title:'Wasserhahn prüfen'}
const render = (hasOtherJobs: boolean, listing?: RepairListing) =>
  renderToStaticMarkup(createElement(RepairInbox, {hasOtherJobs, listing, onOpen:() => {}}))

it('shows an assigned repair when the other ticket system has no jobs', () => {
  const view = render(false, {crewId:'test-crew',available:true, jobs:[job]})
  expect(view).toContain('Wasserhahn prüfen')
  expect(view).toContain('Auftrag öffnen')
  expect(view).not.toContain(empty)
})

it('shows the empty inbox only after both sources have confirmed it', () => {
  expect(render(false, {crewId:'test-crew',available:true, jobs:[]})).toContain(empty)
  expect(render(true, {crewId:'test-crew',available:true, jobs:[]})).not.toContain(empty)
  expect(render(false)).toContain('geladen')
  const unavailable = render(false, {crewId:'test-crew',available:false, jobs:[job]})
  expect(unavailable).toContain('erneut')
  expect(unavailable).not.toContain(job.unit)
  expect(unavailable).not.toContain(empty)
})

it('renders pilot jobs as crew cards including status and urgency, without a separate portal link', () => {
  const view = render(true, {crewId:'test-crew',available:true, jobs:[{...job, status:'accepted', priority:'high'}]})
  expect(view).toContain('class="crew-job"')
  expect(view).toContain('Angenommen')
  expect(view).toContain('Dringend')
  expect(view).not.toContain('Zugewiesene Einsätze')
  expect(view).not.toContain('href=')
})
