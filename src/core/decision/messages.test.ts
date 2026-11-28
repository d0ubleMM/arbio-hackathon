import { describe, expect, it } from 'vitest'
import type { AgentAction, CoreDeps, LocalizedText, NewEvent } from '@core/contracts'
import { seedReference } from '@data/seed'
import { allowedActions } from './menu'
import { execute } from './execute'
import { COMPENSATION_KIND_OFFICE, GUEST_TEXT, MEDIA_REQUEST, OFFICE_TEXT, SYSTEM_ACTION_OFFICE, SYSTEM_ACTION_STEP, VERIFICATION_REASON, formatMoney } from './messages'
import { CASE_1, HOFGARTEN_7, KANALBLICK_12, S01, STUDIO_11, WorldBuilder, makeDeps } from './test-support'

const CATALOGUES: Record<string, Record<string, LocalizedText>> = {
  GUEST_TEXT,
  MEDIA_REQUEST,
  VERIFICATION_REASON,
  SYSTEM_ACTION_STEP,
  OFFICE_TEXT,
  COMPENSATION_KIND_OFFICE,
  SYSTEM_ACTION_OFFICE,
}

describe('the catalogue', () => {
  for (const [name, catalogue] of Object.entries(CATALOGUES)) {
    it(`${name}: every text exists in German and English and uses the same placeholders`, () => {
      for (const [key, text] of Object.entries(catalogue)) {
        expect(text.en.trim(), `${name}.${key}.en`).not.toBe('')
        expect(text.de?.trim() ?? '', `${name}.${key}.de`).not.toBe('')
        const placeholders = (value: string): string[] => [...value.matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1] ?? '').sort()
        expect(placeholders(text.de ?? ''), `${name}.${key}`).toEqual(placeholders(text.en))
      }
    })
  }

  it('every holding text says until when', () => {
    for (const key of ['holdingSoon', 'holdingNextShift', 'handoverSoon', 'handoverNextShift'] as const) {
      for (const text of [GUEST_TEXT[key].en, GUEST_TEXT[key].de]) expect(text).toMatch(/\{\{minutes\}\}|\{\{time\}\}/)
    }
  })

  it('money is written the way each language writes it', () => {
    expect(formatMoney({ amountMinor: 2950, currency: 'EUR' }, 'en')).toBe('€29.50')
    expect(formatMoney({ amountMinor: 2950, currency: 'EUR' }, 'de-AT')).toBe('29,50 €')
  })
})

// ---------------------------------------------------------------------------------------------------
// Everything the agent can say in Arbio's situations, checked for what must never reach a guest.
// ---------------------------------------------------------------------------------------------------

const SECRET_VALUES = seedReference.secrets.map(secret => secret.value).filter(value => value.length >= 4)
const INTERNAL_WORDS = [
  ...seedReference.contractors.map(contractor => contractor.name),
  ...seedReference.staff.map(member => member.name),
  'maintenance',
  'local_ops',
  'guest_comms',
  'guest_experience',
  'central_ops',
  'Property Management',
  'Kowalczyk',
  'policy',
  'ticket',
  'undefined',
  '{{',
]

function guestTexts(events: NewEvent[]): { kind: string; text: string }[] {
  return events.flatMap(event => (event.payload.type === 'agent.message_sent' ? [{ kind: event.payload.kind, text: event.payload.text }] : []))
}

function scenarios(language: string): { name: string; builder: WorldBuilder }[] {
  return [
    {
      name: 'S01 Loft 31 boiler',
      builder: new WorldBuilder()
        .openCase({ ref: S01, source: 'import', channel: 'channel_manager', language })
        .guestSays('No heating, F.28', S01.reservationId)
        .classify('heating')
        .facts({ 'heating.status': 'all_cold', 'heating.error_code': 'F.28', 'heating.boiler_display': 'error_code', 'household.small_child': true }),
    },
    {
      name: 'Studio 11 lock',
      builder: new WorldBuilder()
        .openCase({ ref: STUDIO_11, language })
        .guestSays('The keypad blinks red', STUDIO_11.reservationId)
        .classify('access')
        .facts({ 'access.status': 'code_not_working', 'access.layer': 'apartment_door' }, 'guest_confirmed'),
    },
    {
      name: 'Kanalblick 1.2 router',
      builder: new WorldBuilder()
        .openCase({ ref: KANALBLICK_12, language })
        .guestSays('No internet', KANALBLICK_12.reservationId)
        .classify('wifi')
        .facts({ 'wifi.status': 'no_internet' }, 'guest_confirmed'),
    },
    {
      name: 'Hofgarten Top 7 late check-out',
      builder: new WorldBuilder().openCase({ ref: HOFGARTEN_7, language }).guestSays('Late check-out?', HOFGARTEN_7.reservationId).classify('late_checkout'),
    },
  ]
}

const EXTRA_ACTIONS: AgentAction[] = [
  { type: 'handover', reason: 'low_confidence' },
  { type: 'handover', reason: 'policy_block' },
  { type: 'ask_backoffice', kind: 'other' },
  { type: 'offer_human' },
  { type: 'check_resolution' },
]

describe('guest texts in Arbio’s situations', () => {
  for (const language of ['en', 'de']) {
    for (const now of ['2026-11-28T09:00:00.000Z', '2026-11-28T01:00:00.000Z']) {
      for (const scenario of scenarios(language)) {
        it(`${scenario.name} (${language}, ${now.slice(11, 16)}Z): no secrets, no internal names, every holding text has a time`, () => {
          const deps: CoreDeps = makeDeps({ now })
          const world = scenario.builder.world()
          const menu = allowedActions(world, CASE_1, deps).map(entry => entry.action)
          const said = [...menu, ...EXTRA_ACTIONS].flatMap(action => guestTexts(execute(world, CASE_1, action, deps, 'free text')))
          expect(said.length).toBeGreaterThan(0)
          for (const { kind, text } of said) {
            for (const secret of SECRET_VALUES) expect(text).not.toContain(secret)
            for (const word of INTERNAL_WORDS) expect(text.toLowerCase()).not.toContain(word.toLowerCase())
            expect(text).not.toMatch(/€|EUR/)
            if (kind === 'holding') expect(text).toMatch(/\d+ (minutes|Minuten)|\d{2}:\d{2}/)
          }
          // German guests are addressed with "du", like the web client; no text uses a dash as punctuation.
          const joined = said.map(item => item.text).join(' ')
          if (language === 'de') {
            expect(joined).toMatch(/\b(du|dir|dich|dein\w*)\b/)
            expect(joined).not.toMatch(/\b(Ihnen|Ihre[nmrs]?|Möchten Sie|Können Sie)\b/)
          }
          expect(joined).not.toMatch(/[–—]| - /)
        })
      }
    }
  }
})
