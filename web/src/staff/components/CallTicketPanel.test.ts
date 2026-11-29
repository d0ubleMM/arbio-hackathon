import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { staffCaseHeating } from '../../fixtures/staff'
import page from '../StaffCasePage.tsx?raw'
import { CallTicketPanel, CallTicketView, type CallTicketViewProps } from './CallTicketPanel'
import { emptyForm, errorSentence, type MicState, type PanelState } from './callTicketLogic'

const idle: MicState = { phase: 'idle', seconds: 0, error: null }
const base: PanelState = {
  form: emptyForm(), touched: [], changed: [], held: {}, previous: null, heard: [], basis: null, note: '', instruction: '',
  capabilities: { draft: true, speech: true }, capabilitiesFailed: false, busy: null, error: null, notice: null, requestId: 'r-1', draftMark: null, draftSettling: false, outcome: null,
}
const drafted: PanelState = {
  ...base,
  form: { ...emptyForm(), title: 'Heizung prüfen', brief: 'Die Heizung bleibt kalt.', team: 'maintenance', priority: 'high', due: '2026-11-30T09:00', needsAccess: true },
  heard: [
    { speaker: 'guest', text: 'Die Heizung wird nicht warm.', at: '2026-11-29T10:01:00.000Z' },
    { speaker: 'staff', text: 'Ich schicke morgen um neun die Haustechnik.', at: '2026-11-29T10:02:00.000Z' },
  ],
  basis: 'call', outcome: 'filled', draftMark: 'm',
}
const nothing = () => {}

function render(state: Partial<PanelState> = {}, props: Partial<CallTicketViewProps> = {}) {
  const merged = { ...base, ...state }
  return renderToStaticMarkup(createElement(CallTicketView, {
    state: merged, mic: idle, offer: !merged.capabilities ? 'loading' : !merged.capabilities.draft ? 'unavailable' : merged.draftMark ? 'current' : 'first',
    resolved: false, demo: false, canRecord: true,
    onEdit: nothing, onDraft: nothing, onInstruction: nothing, onRevise: nothing, onUndo: nothing, onAcceptHeld: nothing, onKeepMine: nothing,
    onMic: nothing, onMicDiscard: nothing, onCreate: nothing, onRetryCapabilities: nothing, ...props,
  }))
}
/** The opening tag of the button that carries this label. */
function button(html: string, text: string): string {
  const tags = [...html.matchAll(/<button([^>]*)>(.*?)<\/button>/gs)].filter((match) => match[2]!.replace(/<[^>]+>/g, ' ').includes(text))
  expect(tags, `button "${text}"`).toHaveLength(1)
  return tags[0]![1]!
}
const words = (html: string) => html.replace(/<[^>]+>/g, ' ')

describe('panel "Ticket aus dem Gespräch"', () => {
  it('shows one form with every field of the ticket desk, editable from the start', () => {
    const html = render()
    expect(html).toContain('Ticket aus dem Gespräch')
    for (const label of ['Auftrag', 'Informationen für das Team', 'Vorgang', 'Team', 'Priorität', 'Geltungsbereich', 'Fällig bis', 'Zutritt zum Apartment erforderlich']) expect(html).toContain(label)
    expect(html).toContain('type="datetime-local"')
    expect(html).toContain('type="checkbox"')
    for (const option of ['Technik', 'Reinigung', 'Dringend', 'Hoch', 'Mittel', 'Niedrig', 'Buchung', 'Apartment', 'Gebäude', 'Serviceauftrag']) expect(html).toContain(`>${option}</option>`)
    expect(html).not.toMatch(/<(input|textarea|select)[^>]*\s(disabled|readonly)/i)
    expect(button(html, 'Ticket anlegen')).not.toContain('disabled')
    expect(button(html, 'Entwurf aus dem Gespräch')).not.toContain('disabled')
  })

  it('keeps an unapplied instruction visible when another operator has filed the call', () => {
    const html = render({ ...drafted, notice: 'filed', instruction: 'Termin mit dem Gast abstimmen' }, { paused: true, approved: true })
    expect(words(html)).toContain('Termin mit dem Gast abstimmen')
    expect(button(html, 'Ticket anlegen')).toContain('disabled')
    expect(button(html, 'Bisherigen Entwurf verwerfen')).not.toContain('disabled')
  })

  it('gives every field its own label', () => {
    const html = render(drafted)
    const idsOf = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]!)
    expect(new Set(idsOf).size).toBe(idsOf.length)
    const targets = [...html.matchAll(/<label[^>]*\sfor="([^"]+)"/g)].map((match) => match[1]!)
    expect(targets).toHaveLength(8)
    for (const target of targets) expect(html).toMatch(new RegExp(`<(input|textarea|select) id="${target}"`))
  })

  it('limits a refund review to its teams and to the reservation', () => {
    const html = render({ form: { ...emptyForm(), purpose: 'refund_review', team: 'guest_experience' } })
    expect(html).not.toContain('>Technik</option>')
    expect(html).not.toContain('>Gebäude</option>')
    expect(html).not.toContain('Zutritt zum Apartment erforderlich')
    expect(html).toContain('ausdrücklich anfragen')
  })

  it('is locked and says so while the ticket is being saved', () => {
    const html = render({ ...drafted, busy: 'create' })
    expect(button(html, 'Ticket wird angelegt …')).toContain('disabled')
    expect(button(html, 'Entwurf neu erstellen')).toContain('disabled')
    expect(button(html, 'Sprechen')).toContain('disabled')
  })

  it('shows the 409 of the ticket desk as a plain sentence next to the button', () => {
    const html = render({ ...drafted, error: { step: 'create', kind: 'conflict' } })
    expect(html).toMatch(/role="alert"[^>]*>[^<]*Das Ticket konnte so nicht angelegt werden/)
    expect(html).toContain(errorSentence('conflict', true))
    expect(button(html, 'Ticket anlegen')).not.toContain('disabled')
  })

  it('confirms a created ticket and refuses a closed case', () => {
    expect(render({ notice: 'created' })).toMatch(/role="status"[^>]*>Ticket angelegt/)
    const closed = render({}, { resolved: true })
    expect(closed).toContain('Der Fall ist abgeschlossen')
    expect(button(closed, 'Ticket anlegen')).toContain('disabled')
  })

  it('shows the draft, what it was built from under "Gehört", and the one-tap approval', () => {
    const html = render(drafted)
    expect(html).toContain('value="Heizung prüfen"')
    expect(html).toContain('Die Heizung bleibt kalt.</textarea>')
    expect(html).toMatch(/<summary>Gehört.*2 Sätze/s)
    expect(html).toContain('Ich schicke morgen um neun die Haustechnik.')
    expect(html).toContain('>Gast</span>')
    expect(html).toContain('>Team</span>')
    expect(html).toContain('Entwurf aus dem Gespräch eingetragen')
    expect(button(html, 'Ticket anlegen')).toContain('btn--primary')
  })

  it('offers the draft again when the conversation moved on', () => {
    const html = render(drafted, { offer: 'refresh' })
    expect(html).toContain('Seit dem Entwurf gibt es Neues im Gespräch.')
    expect(button(html, 'Entwurf aktualisieren')).not.toContain('disabled')
  })

  it('asks before a draft replaces what the operator typed', () => {
    const html = render({ ...drafted, held: { title: 'Heizung im Wohnzimmer reparieren', priority: 'emergency' }, touched: ['title', 'priority'], outcome: 'changed' })
    expect(html).toContain('value="Heizung prüfen"')
    expect(html).toContain('Der Entwurf schlägt vor: Heizung im Wohnzimmer reparieren')
    expect(html).toContain('Der Entwurf schlägt vor: Dringend')
    expect(html).toContain('für 2 Felder etwas anderes vor')
    expect(html.match(/>Übernehmen<\/button>/g)).toHaveLength(2)
    button(html, 'Alle Vorschläge übernehmen')
    button(html, 'Meine Eingaben behalten')
  })

  it('marks the fields a revision changed and offers to take the change back', () => {
    const html = render({ ...drafted, form: { ...drafted.form, priority: 'emergency', due: '2026-11-30T08:00' }, changed: ['priority', 'due'], previous: drafted.form, outcome: 'changed', basis: 'instruction' })
    expect(html.match(/>geändert<\/span>/g)).toHaveLength(2)
    expect(html.match(/class="input is-changed"/g)).toHaveLength(2)
    expect(html).toContain('Vorher: Hoch')
    expect(html).toMatch(/Vorher: 30\.11\., 09:00/)
    expect(html).toContain('2 Felder geändert.')
    button(html, 'Änderung zurücknehmen')
  })

  it('has the box "Was soll anders sein?" and asks what the ticket should say while the form is empty', () => {
    const filled = render({ ...drafted, instruction: 'mach es dringend' })
    expect(filled).toContain('Was soll anders sein?')
    expect(filled).toContain('mach es dringend</textarea>')
    expect(button(filled, 'Entwurf überarbeiten')).not.toContain('disabled')
    expect(button(render(drafted), 'Entwurf überarbeiten')).toContain('disabled')
    const empty = render()
    expect(empty).toContain('Was soll ins Ticket?')
    button(empty, 'Entwurf erstellen')
    expect(button(render({ ...drafted, instruction: 'x', busy: 'revise' }), 'Wird überarbeitet …')).toContain('disabled')
  })

  it('keeps the form and hides the agent when no model is available', () => {
    const html = render({ capabilities: { draft: false, speech: true }, error: { step: 'draft', kind: 'model_unavailable' } })
    expect(html).toContain('Der Entwurf aus dem Gespräch steht hier nicht zur Verfügung. Du kannst das Ticket von Hand ausfüllen.')
    expect(html).not.toContain('role="alert"')
    expect(html).not.toContain('Entwurf aus dem Gespräch</button>')
    expect(html).not.toContain('Was soll')
    expect(html).not.toContain('Sprechen')
    expect(html).toContain('Auftrag')
    expect(button(html, 'Ticket anlegen')).not.toContain('disabled')
  })

  it('keeps the agent on screen when the model failed only this time', () => {
    const html = render({ ...drafted, error: { step: 'revise', kind: 'model_unavailable' }, instruction: 'dringend' })
    expect(html).toMatch(/role="alert"[^>]*>Der Entwurf steht gerade nicht zur Verfügung/)
    expect(button(html, 'Entwurf überarbeiten')).not.toContain('disabled')
    expect(html).toContain('dringend</textarea>')
  })

  it('shows the note of the server instead of saying the same twice', () => {
    const html = render({ ...drafted, outcome: 'unchanged', note: 'Die Anweisung hat nichts am Entwurf geändert. Formulier sie bitte genauer.' })
    expect(html).toContain('Die Anweisung hat nichts am Entwurf geändert.')
    expect(html).not.toContain('Der Entwurf bleibt, wie er ist.')
    expect(render({ ...drafted, note: 'Erstattungen laufen als Prüfung.' })).toMatch(/Entwurf aus dem Gespräch eingetragen\. Prüfe ihn und leg das Ticket an\. Erstattungen laufen als Prüfung\./)
  })

  it('offers to check again when the capabilities could not be read, and waits while they load', () => {
    button(render({ capabilities: { draft: false, speech: false }, capabilitiesFailed: true }), 'Erneut prüfen')
    const loading = render({ capabilities: null })
    expect(loading).toContain('Einen Moment')
    expect(loading).not.toContain('Entwurf aus dem Gespräch</button>')
    expect(button(loading, 'Ticket anlegen')).not.toContain('disabled')
  })

  it('shows errors of the draft and of the speech input as plain sentences', () => {
    expect(render({ error: { step: 'draft', kind: 'rate_limited' } })).toMatch(/role="alert"[^>]*>Das waren zu viele Anfragen/)
    expect(render({ error: { step: 'speech', kind: 'speech_empty' } })).toContain(errorSentence('speech_empty', true))
    expect(render({ outcome: 'empty', basis: 'empty' })).toContain('Im Gespräch gibt es noch nichts')
  })
})

describe('microphone button', () => {
  it('is a click toggle with a hint, not a hold button', () => {
    const html = render()
    const tag = button(html, 'Sprechen')
    expect(tag).toContain('aria-pressed="false"')
    expect(tag).not.toContain('disabled')
    expect(tag).not.toMatch(/onpointer|onmouse|ontouch/i)
    expect(html).toContain('einmal klicken und sprechen, zum Beenden noch einmal klicken')
    expect(words(html)).not.toMatch(/halten|gedrückt/i)
  })

  it('shows clearly that it records: label, colour class, elapsed time, and how to stop', () => {
    const html = render(drafted, { mic: { phase: 'recording', seconds: 7, error: null } })
    const tag = button(html, 'Aufnahme läuft')
    expect(tag).toContain('is-recording')
    expect(tag).toContain('aria-pressed="true"')
    expect(tag).not.toContain('disabled')
    expect(html).toContain('>0:07</span>')
    expect(html).toContain('>Stopp</span>')
    expect(html).toContain('Ein zweiter Klick oder die Esc-Taste beendet und sendet sie. Nach 90 Sekunden endet sie von selbst.')
    button(html, 'Aufnahme verwerfen')
    // While the operator speaks, nothing else can be started by accident.
    expect(button(html, 'Ticket anlegen')).toContain('disabled')
    expect(button(html, 'Entwurf überarbeiten')).toContain('disabled')
  })

  it('cannot be clicked again while the audio is being sent or the microphone opens', () => {
    expect(button(render(drafted, { mic: { phase: 'sending', seconds: 0, error: null } }), 'Aufnahme wird gesendet …')).toContain('disabled')
    expect(button(render(drafted, { mic: { phase: 'opening', seconds: 0, error: null } }), 'Mikrofon wird geöffnet …')).toContain('disabled')
  })

  it('is hidden when the server has no speech to text or the browser cannot record', () => {
    const off = render({ capabilities: { draft: true, speech: false } })
    expect(off).not.toContain('Sprechen')
    expect(off).not.toContain('Mikrofon')
    expect(off).toContain('Was soll ins Ticket?')
    expect(render({}, { canRecord: false })).not.toContain('Sprechen')
  })

  it('explains a refused microphone', () => {
    expect(render({}, { mic: { phase: 'idle', seconds: 0, error: 'denied' } })).toMatch(/role="alert"[^>]*>Der Browser hat das Mikrofon nicht freigegeben/)
  })
})

describe('texts and mounting', () => {
  it('uses no dash punctuation in the German interface', () => {
    const states: [Partial<PanelState>, Partial<CallTicketViewProps>][] = [
      [{}, {}], [drafted, { offer: 'refresh' }], [{ ...drafted, held: { title: 'Anders' } }, {}], [{ outcome: 'empty' }, {}], [{ outcome: 'unchanged' }, {}],
      [{ capabilities: { draft: false, speech: false }, capabilitiesFailed: true }, {}], [drafted, { mic: { phase: 'recording', seconds: 61, error: null } }],
      [{ notice: 'created' }, { resolved: true }], [{ form: { ...emptyForm(), purpose: 'refund_review', team: 'finance' } }, { demo: true }],
    ]
    for (const [state, props] of states) expect(words(render(state, props))).not.toMatch(/[–—]| - /)
  })

  it('links from a read-only example to the current cases for creating a ticket', () => {
    const html = renderToStaticMarkup(createElement(CallTicketPanel, { view: staffCaseHeating, demo: true, onCreated: nothing }))
    expect(html).toContain('Ticket aus dem Gespräch')
    expect(html).toContain('href="/staff/tickets?view=cases"')
    expect(html).not.toContain('<button')
  })

  it('sits on the case page directly after the call panel', () => {
    expect(page).toMatch(/panel--call[\s\S]*?<\/section>\s*<CallTicketPanel view=\{view\} demo=\{!!demo\} onCreated=\{onCallChange\} \/>/)
    expect(page.match(/<CallTicketPanel/g)).toHaveLength(1)
  })
})


it('shows the persisted automatic receipt and requires a separate action before manual entry', () => {
  const one = staffCaseHeating.tickets[0]!
  const renderCase = (status: 'automatic' | 'filed' | 'review' | 'operator', ticketIds: string[] = []) =>
    renderToStaticMarkup(createElement(CallTicketPanel, {
      view: { ...staffCaseHeating, callTicketFiling: { ref: 'room', status, ticketIds } }, onCreated: nothing,
    }))
  const pending = renderCase('automatic')
  expect(pending).toContain('automatisch erfasst')
  expect(pending).not.toContain('<form')
  const filed = renderCase('filed', [one.ticketId, 'archived-ticket'])
  expect(filed).toContain(one.title)
  expect(filed).toContain('href="/staff/tickets?ticket=' + encodeURIComponent(one.ticketId) + '"')
  expect(filed).not.toContain('href="/staff/tickets?ticket=archived-ticket"')
  expect(filed).toContain(one.ticketId)
  expect(filed).toContain('archived-ticket')
  expect(filed).not.toContain('<form')
  expect(button(filed, 'Zusätzlichen Auftrag anlegen')).not.toContain('disabled')
  expect(renderCase('review')).toContain('Auftrag manuell erfassen')
  expect(renderCase('operator')).toContain('<form')
  const manual = render({}, { independent: true })
  expect(manual).toContain('Manueller Auftrag')
  expect(manual).not.toContain('Entwurf aus dem Gespräch')
})

describe('proposal after the call', () => {
  const ended = 'Das Gespräch ist beendet. Möchtest du etwas ändern, bevor du das Ticket anlegst?'
  const panel = (filing: { ref: string; status: 'operator' | 'approved'; ticketIds: string[]; draftReady?: true }, status = staffCaseHeating.status) =>
    renderToStaticMarkup(createElement(CallTicketPanel, { view: { ...staffCaseHeating, status, callTicketFiling: filing }, onCreated: nothing }))

  it('says at the top that the proposal is coming once the server confirms the finished call', () => {
    const html = panel({ ref: 'room', status: 'operator', ticketIds: [], draftReady: true })
    const loading = 'Das Gespräch ist beendet. Der Vorschlag wird erstellt …'
    expect(words(html)).toContain(loading)
    expect(html).not.toContain('Vorschlag für das nächste Ticket')
    expect(html.indexOf(loading)).toBeLessThan(html.indexOf('Ein Ticket entsteht erst mit'))
    expect(html).toContain('tabindex="-1"')
    expect(ended).not.toMatch(/[–—]| - /)
  })

  it('keeps the usual heading during the call, after approval and for a resolved case', () => {
    for (const html of [
      panel({ ref: 'room', status: 'operator', ticketIds: [] }),
      panel({ ref: 'room', status: 'operator', ticketIds: [], draftReady: true }, 'resolved'),
    ]) {
      expect(html).toContain('Ticket aus dem Gespräch')
      expect(html).not.toContain('Vorschlag für das nächste Ticket')
    }
    expect(panel({ ref: 'room', status: 'approved', ticketIds: ['t-1'], draftReady: true })).not.toContain('Vorschlag für das nächste Ticket')
  })

  it('shows the proposal with the line and an instruction box for the correction, and still needs the click', () => {
    const html = render({ ...drafted, proposal: 'room' }, { afterCall: true, proposalPhase: 'ready', focusKey: 'room' })
    expect(words(html)).toContain('Vorschlag für das nächste Ticket')
    expect(words(html)).toContain(ended)
    expect(html).toContain('Was soll anders sein?')
    expect(button(html, 'Ticket anlegen')).not.toContain('disabled')
  })

  it('shows the plain form with the end of the call, without asking about changes, when no model is available', () => {
    const html = render({ capabilities: { draft: false, speech: false } }, { afterCall: true, proposalPhase: 'open', focusKey: 'room' })
    expect(words(html)).toContain('Das Gespräch ist beendet.')
    expect(words(html)).not.toContain(ended)
    expect(html).not.toContain('Vorschlag für das nächste Ticket')
    expect(html).toContain('von Hand ausfüllen')
    expect(html).not.toContain('Was soll anders sein?')
  })
})
