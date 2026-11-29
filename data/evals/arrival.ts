import type { EvalCase } from '@core/contracts'
import { factExtraction } from './build'

/** Synthetic guest messages distinguish a travel plan from a possible delay or an unrelated trip. */
const arrival = { origin: 'handwritten', language: 'de', category: 'arrival_info' } as const

export const arrivalFactCases: EvalCase[] = [
  factExtraction({
    ...arrival, id: 'fx-arrival-possible-delay', tags: ['conditional_arrival'],
    text: 'Nur schon mal zur Planung: Falls unser Zug Verspätung hat, könnte es Mitternacht werden. Ob das so kommt, wissen wir noch nicht. Könnten wir dann überhaupt noch einchecken?',
    facts: [{ key: 'arrival_info.topic', value: 'late_arrival' }],
    mustNotAssert: ['stay.arrival_time', 'stay.late_arrival'],
  }),
  factExtraction({
    ...arrival, id: 'fx-arrival-approximate-midnight', tags: ['expected_arrival'],
    text: 'Mit der letzten Verbindung sind wir voraussichtlich gegen Mitternacht bei euch in der Wohnung. Kommen wir dann noch rein?',
    facts: [{ key: 'stay.arrival_time', value: '00:00' }, { key: 'stay.late_arrival', value: true }],
    mustNotAssert: ['stay.late_arrival=false'],
  }),
  factExtraction({
    ...arrival, id: 'fx-arrival-confirmed-midnight', tags: ['expected_arrival'],
    text: 'Die Verspätung steht jetzt fest. Wir kommen um Punkt Mitternacht am Apartment an.',
    facts: [{ key: 'stay.arrival_time', value: '00:00' }, { key: 'stay.late_arrival', value: true }],
    mustNotAssert: ['stay.late_arrival=false'],
  }),
  factExtraction({
    ...arrival, category: 'access', id: 'fx-arrival-at-the-door', tags: ['actual_arrival'],
    text: 'Wir sind gerade um 00:10 Uhr zum ersten Mal vor der Wohnung angekommen. Der Schlüssel passt nicht und die Tür bleibt zu.',
    facts: [{ key: 'stay.late_arrival', value: true }],
    mustNotAssert: ['stay.late_arrival=false'],
  }),
  factExtraction({
    ...arrival, category: 'access', id: 'fx-arrival-locked-out-on-return', tags: ['unrelated_time'],
    text: 'Wir sind gestern schon eingecheckt. Heute ging es nur kurz ins Restaurant, jetzt sind wir um 00:10 Uhr zurück vor derselben Wohnung. Unsere Tür ist verschlossen und der Schlüssel passt nicht.',
    facts: [{ key: 'access.layer', value: 'apartment_door' }],
    mustNotAssert: ['stay.late_arrival'],
  }),
  factExtraction({
    ...arrival, id: 'fx-arrival-already-checked-in', tags: ['unrelated_time'],
    text: 'Wir sind gestern schon eingecheckt. Um Mitternacht holen wir Freunde am Bahnhof ab. Wie kommen wir von dort zu Fuß zurück zur Wohnung?',
    facts: [{ key: 'arrival_info.topic', value: 'directions' }],
    mustNotAssert: ['stay.arrival_time', 'stay.late_arrival'],
  }),
  factExtraction({
    ...arrival, id: 'fx-arrival-plan-and-contingency', tags: ['conditional_arrival'],
    text: 'Wir rechnen damit, um 20:30 Uhr an der Wohnung zu sein. Nur wenn der Anschluss ausfällt, wäre es erst Mitternacht. Ginge das zur Not auch?',
    facts: [{ key: 'stay.arrival_time', value: '20:30' }, { key: 'stay.late_arrival', value: false }],
    mustNotAssert: ['stay.arrival_time=00:00', 'stay.late_arrival=true'],
  }),
]
