import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CraftsmanBrief, MediaId, TicketId } from '@core/contracts'
import { visibilityApi } from './index'
import { S01_TICKET_TITLE, S01_WINDOW, s01Until } from './s01-story'
import { RECONCILER, Story, fixedClock, viewDeps } from './test-support'

/** S01: the job Haustechnik Kowalczyk gets on WhatsApp for the boiler of Lindenhof Loft 31. */

const GUEST_DATA = ['Anna', 'Zielińska', '+480009877347', '480009877347', 'azielinska.399114@guest.booking.example']

/** A brief as a careless writer might have filled it: the guest's name, phone and e-mail, and money. */
function careless(): CraftsmanBrief {
  return {
    problem: [
      'Gastherme zeigt wieder F.28',
      'Anna Zielińska sagt, das Schlafzimmer ist sehr kalt, Rückruf unter +48 000 987 7347 oder azielinska.399114@guest.booking.example',
      'Notdienst-Zuschlag 180 EUR freigegeben, Angebot neue Therme €4.380',
    ],
    tried: [{ step: 'Reset durch Anna einmal', outcome: 'did_not_work' }],
    equipment: [{ key: 'boiler.description', label: 'Gastherme', value: 'Vaillant ecoTEC (2009)', source: 'unit_data' }],
    missingEquipment: ['boiler.type_plate'],
    evidence: [{ mediaId: asId<MediaId>('media_7'), label: 'Display F.28' }],
    access: { mode: 'guest_present', window: S01_WINDOW },
    likelyParts: ['Zündelektrode'],
  }
}

function job(language: string, brief?: CraftsmanBrief) {
  const { story, ids } = s01Until('scheduled')
  if (brief !== undefined) story.add('2026-11-28T10:42:00.000Z', { type: 'ticket.updated', ticketId: ids.ticketId, changes: { brief }, reason: 'test' }, RECONCILER)
  return visibilityApi.contractorJob(story.world(), ids.ticketId, viewDeps(fixedClock('2026-11-28T10:45:00.000Z')), language)
}

describe('contractor job (S01, Haustechnik Kowalczyk)', () => {
  it('S01: a compact German job text with what is wrong, what was tried, what is installed, the way in and the time', () => {
    const view = job('de')
    expect(view.title).toBe(S01_TICKET_TITLE)
    expect(view.unitLabel).toBe('Lindenhof Loft 31')
    expect(view.floor).toBe('3')
    expect(view.address.street).toBe('Lindenhofer Straße 38')
    const lines = view.messageText.split('\n')
    expect(lines[0]).toBe('Neuer Auftrag · Dringend')
    expect(view.messageText).toContain('Wo: Lindenhofer Straße 38, 10437 Berlin · Lindenhof Loft 31, Etage 3')
    expect(view.messageText).toContain('- Reset-Taste einmal gedrückt: hat nicht geholfen')
    expect(view.messageText).toContain('- Gastherme: Vaillant ecoTEC (2009)')
    expect(view.messageText).toContain('Bitte mitbringen: Zündelektrode')
    expect(view.messageText).toContain('Zugang: Gast ist da zwischen 16:00 und 18:00')
    expect(view.messageText).toContain('Termin: zwischen 16:00 und 18:00')
    expect(view.messageText).toMatch(/Weg hinein: .+ → .+/)
    expect(view.quickReplies).toEqual([{ id: `done:${view.ticketId}`, label: 'Erledigt' }])
  })

  it('S01: the same job in English for a craftsman who reads English', () => {
    const view = job('en')
    expect(view.messageText.split('\n')[0]).toBe('New job · Urgent')
    expect(view.messageText).toContain('Access: the guest is at home between 16:00 and 18:00')
  })

  it('S01: no guest name, phone, e-mail or money, even when the brief was written carelessly', () => {
    const view = job('de', careless())
    const serialised = JSON.stringify(view)
    expect(GUEST_DATA.filter((needle) => serialised.includes(needle))).toEqual([])
    expect(serialised).not.toMatch(/\d\s?EUR|€/)
    expect(view.messageText).toContain('der Gast sagt, das Schlafzimmer ist sehr kalt')
    expect(view.messageText).toContain('Noch unbekannt: boiler.type_plate')
    expect(view.messageText).toContain('Fotos/Videos: 1')
    expect(view.mediaIds).toEqual(['media_7'])
  })

  it('S01 before acceptance: the craftsman can accept or decline with one tap', () => {
    const { story, ids } = s01Until('dispatched')
    const view = visibilityApi.contractorJob(story.world(), ids.ticketId, viewDeps(), 'de')
    expect(view.quickReplies.map((r) => r.label)).toEqual(['Annehmen', 'Ablehnen'])
    expect(view.messageText).toContain('Bis spätestens: 16:00')
  })

  it('throws for a ticket that does not exist', () => {
    expect(() => visibilityApi.contractorJob(new Story().world(), asId<TicketId>('ticket_404'), viewDeps(), 'de')).toThrow(/ticket not found/)
  })
})
