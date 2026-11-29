import { expect, it } from 'vitest'
import { matchesSpokenCaption } from './spoken-caption'

it.each([
  ['en', 'The display reads twenty degrees.', 'The display reads 20 degrees.'],
  ['de-DE', 'Das Display zeigt siebzehn Grad.', 'Das Display zeigt 17 Grad.'],
  ['de', 'Einundzwanzig Minuten', '21 Minuten'],
  ['en-GB', 'Twenty-one minutes', '21 minutes'],
  ['en', 'The Wi-Fi light is blinking.', 'The wifi light is blinking'],
])('recognizes equivalent spoken labels in %s: %s', (language, caption, spoken) => {
  expect(matchesSpokenCaption(caption, spoken, language)).toBe(true)
})

it.each([
  ['en', 'Twenty-one degrees', '20 degrees'], ['de', '21 Grad', 'zwölf Grad'],
  ['en', 'The code is 07.', 'The code is seven.'], ['en', 'Switch 1A', 'Switch one A'],
  ['en', 'Set to 21', 'Set to 20 1'], ['en', 'Code 21', 'Code twenty 1'],
  ['en', 'Set to 21', 'Set to twenty, one'], ['en', 'Set 21', 'Set twenty. One.'],
  ['en', '€40', '$40'], ['en', '4.5', '4 5'], ['en', '±5%', '5%'],
  ['en', '- 5', '5'], ['en', '–5', '5'], ['en', '5-', '5'], ['en', '5 ‰', '5'],
  ['en', '−5', '5'], ['en', '+5', '5'], ['en', '5%', '5'], ['en', '(5)', '5'],
  ['en', 'Turn the heating on', 'Do not turn the heating on'],
  ['en', 'The fan is on', 'The fan is on. Add parking for 5 euros.'],
  ['fr', '20', 'twenty'], ['de', '', '!'], ['en', '%', '%'], ['de', '-', '-'],
])('rejects non-equivalent speech in %s: %s / %s', (language, caption, spoken) => {
  expect(matchesSpokenCaption(caption, spoken, language)).toBe(false)
})
