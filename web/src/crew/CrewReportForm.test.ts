import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { NarratedVideoCapture } from '../pilot/NarratedVideoCapture'
import { RepairEvidence } from '../pilot/RepairEvidence'
import type { RepairAnalysis } from '../pilot/api'
import { addSuggestedLines, removeSuggestedLines, suggestedReportNote } from './CrewReportForm'

const german = (de: string) => de
const analysis: RepairAnalysis = {
  narration: 'extracted', durationSeconds: 75,
  draft: { workPerformed: 'Dichtung gewechselt.', failureReason: '', part: '', nextAction: '', result: 'unknown' },
  visual: { status: 'observed', observations: [{ atSeconds: 64, label: 'Wasser fließt.' }] },
}

it('marks reported work separately from timestamped visible details in the editable crew note', () => {
  expect(suggestedReportNote(analysis)).toBe('Laut gesprochenem Bericht: Dichtung gewechselt.\nIm Bild (1:04): Wasser fließt.')
  expect(suggestedReportNote({ ...analysis, visual: undefined, draft: {...analysis.draft, workPerformed:'', part:'Dichtung'} })).toBe('Laut gesprochenem Bericht: Bauteil: Dichtung')
  expect(suggestedReportNote({ ...analysis, narration: 'no_audio' })).toBe('Im Bild (1:04): Wasser fließt.')
  expect(suggestedReportNote({ ...analysis, narration: 'no_audio', visual: undefined })).toBe('')
})

it('presents unsuccessful extraction without implying the work happened', () => {
  const view = renderToStaticMarkup(createElement(RepairEvidence, {
    t: german, analysis: { ...analysis, narration: 'unrecognized', visual: { status: 'unclear', observations: [] } },
  }))
  expect(view).toContain('keine eindeutigen Angaben')
  expect(view).toContain('kein eindeutiges Reparaturdetail')
  expect(view).not.toContain('Dichtung')
})

it('offers work-camera files only on the repair upload surface and preserves the guest limits', () => {
  const render = (guest: boolean) => renderToStaticMarkup(createElement(NarratedVideoCapture, {
    busy: false, upload: () => {}, t: german, guest,
  }))
  expect(render(false)).toContain('Einsatzvideo auswählen')
  expect(render(false)).toContain('video/quicktime')
  expect(render(false)).toContain('bis 3 Min.')
  expect(render(true)).toContain('30 Sekunden')
  expect(render(true)).toContain('image/jpeg')
  expect(render(true)).not.toContain('Kamerabrille')
  expect(render(true)).not.toContain('video/quicktime')
})

it('adds distinct proposals after the handwritten note and removes only unchanged proposed lines with the clip', () => {
  const original = 'Vor Ort bestätigt.\nIm Bild (1:04): Wasser fließt.'
  const proposal = addSuggestedLines(original, suggestedReportNote(analysis))
  expect(proposal.text).toBe(original + '\nLaut gesprochenem Bericht: Dichtung gewechselt.')
  expect(removeSuggestedLines(proposal.text, proposal.added)).toBe(original)
  expect(removeSuggestedLines(proposal.text + '\nBeim Gast rückgefragt.', proposal.added)).toBe(original + '\nBeim Gast rückgefragt.')
  expect(addSuggestedLines('a'.repeat(1500), suggestedReportNote(analysis)).text.length).toBeGreaterThan(1500)
})
