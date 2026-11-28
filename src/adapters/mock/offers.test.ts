import { expect, it } from 'vitest'
import { readOffers } from './offers'

const appointments = (text: string) => readOffers(text, '2026-11-28T11:40', 'Europe/Berlin', true, true)

it('retains the quoted S01 arrival times and the qualified call-out amount without inventing a duration', () => {
  const offers = appointments('They can come today at 16:00 with the weekend surcharge (180 EUR call out plus hours), or Monday at 08:00 at the normal rate.')
  expect(offers).toMatchObject([
    { window: { from: '2026-11-28T15:00:00.000Z', to: '2026-11-28T15:00:00.000Z' }, cost: { currency: 'EUR', amountMinor: 18000 }, note: expect.stringContaining('plus hours') },
    { window: { from: '2026-11-30T07:00:00.000Z', to: '2026-11-30T07:00:00.000Z' }, note: 'normal rate' },
  ])
  expect(appointments('Monday from 08:00 to 10:00 at the normal rate.')[0]?.window).toEqual({ from: '2026-11-30T07:00:00.000Z', to: '2026-11-30T09:00:00.000Z' })
})

it('keeps refusals, conditional slots and ambiguous prices out of the approval options', () => {
  for (const line of ['I can’t come today at 16:00.', 'Ich kann heute um 16:00 nicht kommen.', 'Today at 16:00 only if another client cancels.',
    'Heute um 16:00 nur wenn der andere Termin ausfällt.', 'Monday at 08:00 would cost USD 180.',
    'Monday at 08:00 for 180 EUR call-out and 90 EUR per hour.']) expect(appointments(line)).toEqual([])
  expect(appointments('I cannot come today at 16:00, but Monday at 08:00 works.')).toHaveLength(1)
  expect(appointments('Heute um 16:00 geht es nicht, aber Montag um 08:00 ist frei.')).toHaveLength(1)
})
