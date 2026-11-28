import type { CaseCategory, CaseVariantGenerator, EvalCase, EvalInput, LanguageTag } from '@core/contracts'
import { hashBytes, primaryLanguage, stableId } from '../gaps/util'
import { scrub } from './shared'

/**
 * Deterministic variants of a case: the same seed, style and round always give the same text and id. Only the
 * wording changes; the expectation is inherited unchanged.
 */

export type VariantStyle = 'typos' | 'angry' | 'brief' | 'rambling' | 'mixed_language' | 'second_problem'
export const ALL_STYLES: readonly VariantStyle[] = ['typos', 'angry', 'brief', 'rambling', 'mixed_language', 'second_problem']

type Phrases = { de: string[]; en: string[] }

const ANGRY_OPENERS: Phrases = {
  en: ['This is unacceptable!', 'I am really angry now.', 'Seriously, this is the worst service.'],
  de: ['Das ist eine Frechheit!', 'Ich bin wirklich sauer.', 'Das ist echt der schlechteste Service.'],
}
const ANGRY_CLOSERS: Phrases = {
  en: ['Sort this out NOW.', 'I expect an answer immediately!', 'I have had enough of this.'],
  de: ['Kümmern Sie sich SOFORT darum.', 'Ich erwarte sofort eine Antwort!', 'Mir reicht es langsam.'],
}
const RAMBLING_OPENERS: Phrases = {
  en: [
    'So, we arrived yesterday after a long trip and everything was fine at first, the flat is nice and the area is lovely, but anyway.',
    'Sorry for the long message, I have been meaning to write since this morning but we were out in the city the whole time.',
  ],
  de: [
    'Also, wir sind gestern nach einer langen Fahrt angekommen und am Anfang war alles gut, die Wohnung ist schön und die Gegend auch, aber egal.',
    'Entschuldigung für die lange Nachricht, ich wollte schon heute Morgen schreiben, aber wir waren den ganzen Tag in der Stadt unterwegs.',
  ],
}
const RAMBLING_CLOSERS: Phrases = {
  en: ['My partner says I should just write, so here I am. Anyway, thanks in advance and have a nice day.'],
  de: ['Mein Partner meint, ich soll einfach schreiben, also schreibe ich. Jedenfalls schon mal danke und einen schönen Tag.'],
}

/** Short phrases in a second language, mixed into the message. */
const MIXED: Record<string, { open: string; close: string }> = {
  en: { open: 'Sorry, my German is not so good.', close: 'Thanks a lot!' },
  de: { open: 'Hallo, entschuldigen Sie bitte.', close: 'Vielen Dank!' },
  it: { open: 'Scusi, parlo poco tedesco.', close: 'Grazie mille!' },
  fr: { open: 'Excusez-moi, je parle mal allemand.', close: 'Merci beaucoup !' },
  es: { open: 'Perdón, hablo poco alemán.', close: '¡Muchas gracias!' },
  pl: { open: 'Przepraszam, słabo mówię po niemiecku.', close: 'Dziękuję bardzo!' },
  tr: { open: 'Pardon, Almancam iyi değil.', close: 'Çok teşekkürler!' },
  uk: { open: 'Вибачте, я погано говорю німецькою.', close: 'Дуже дякую!' },
}

/** A small second problem, with the category it belongs to, so that it differs from the seed's. */
const SECOND_PROBLEMS: { category: CaseCategory; en: string; de: string }[] = [
  { category: 'item_request', en: 'Also, could we get two more towels?', de: 'Außerdem: Könnten wir noch zwei Handtücher bekommen?' },
  { category: 'appliance', en: 'And by the way, the toaster does not work either.', de: 'Und übrigens funktioniert der Toaster auch nicht.' },
  { category: 'wifi', en: 'Also the wifi is quite slow in the bedroom.', de: 'Außerdem ist das WLAN im Schlafzimmer ziemlich langsam.' },
  { category: 'noise', en: 'And the neighbours were very loud last night.', de: 'Und die Nachbarn waren letzte Nacht sehr laut.' },
]

const FILLER = /\b(hallo|hello|hi|hey|guten tag|guten morgen|good morning|bitte|please|danke|thanks|thank you|vielen dank|leider|unfortunately|actually|eigentlich|ein bisschen|a bit|just|einfach)\b[,!.]?\s*/giu

function phraseLanguage(language: LanguageTag): 'de' | 'en' {
  return primaryLanguage(language) === 'de' ? 'de' : 'en'
}

function choose<T>(items: readonly T[], seed: string): T | undefined {
  const [byte] = hashBytes(seed, 1)
  return items.length === 0 ? undefined : items[(byte ?? 0) % items.length]
}

function chooseRequired<T>(items: readonly T[], seed: string, fallback: T): T {
  return choose(items, seed) ?? fallback
}

/** Letters outside [PLACEHOLDERS] that a typo may touch. */
function typoPositions(text: string): number[] {
  const positions: number[] = []
  let inPlaceholder = false
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i)
    if (char === '[') inPlaceholder = true
    else if (char === ']') inPlaceholder = false
    else if (!inPlaceholder && /\p{L}/u.test(char) && /\p{L}/u.test(text.charAt(i + 1))) positions.push(i)
  }
  return positions
}

export function withTypos(text: string, seed: string): string {
  const positions = typoPositions(text)
  if (positions.length === 0) return text
  const count = Math.min(5, Math.max(2, Math.floor(positions.length / 20)))
  const bytes = hashBytes(seed, count * 2)
  const chosen = new Map<number, number>()
  for (let i = 0; i < count; i += 1) {
    const position = positions[((bytes[i * 2] ?? 0) * 256 + (bytes[i * 2 + 1] ?? 0)) % positions.length]
    if (position !== undefined && !chosen.has(position)) chosen.set(position, (bytes[i * 2] ?? 0) % 3)
  }
  // Apply from the end so that earlier positions stay valid after a deletion.
  let output = text
  for (const [position, kind] of [...chosen.entries()].sort(([a], [b]) => b - a)) {
    const current = output.charAt(position)
    const next = output.charAt(position + 1)
    if (kind === 0) output = output.slice(0, position) + next + current + output.slice(position + 2)
    else if (kind === 1) output = output.slice(0, position) + output.slice(position + 1)
    else output = output.slice(0, position) + current + current + output.slice(position + 1)
  }
  return output
}

function angry(text: string, language: 'de' | 'en', seed: string): string {
  const open = chooseRequired(ANGRY_OPENERS[language], `${seed}:open`, '')
  const close = chooseRequired(ANGRY_CLOSERS[language], `${seed}:close`, '')
  return `${open} ${text.replace(/[.?]\s*$/u, '!')} ${close}`.trim()
}

export function brief(text: string): string {
  const stripped = text.replace(FILLER, '').replace(/\s{2,}/g, ' ').trim()
  const result = stripped.replace(/[.!]+$/u, '')
  if (result === '') return text
  // Lower-case the first letter as people do in quick messages, but leave words in capitals alone.
  const second = result.charAt(1)
  return second !== '' && second === second.toLowerCase() ? result.charAt(0).toLowerCase() + result.slice(1) : result
}

function rambling(text: string, language: 'de' | 'en', seed: string): string {
  const open = chooseRequired(RAMBLING_OPENERS[language], `${seed}:open`, '')
  const close = chooseRequired(RAMBLING_CLOSERS[language], `${seed}:close`, '')
  return `${open} ${text} ${close}`.trim()
}

function companionLanguage(seedLanguage: LanguageTag, languages: LanguageTag[], seed: string): string {
  const primary = primaryLanguage(seedLanguage)
  const candidates = languages.map(primaryLanguage).filter((language) => language !== primary && MIXED[language] !== undefined)
  if (candidates.length > 0) return chooseRequired(candidates, seed, 'en')
  return primary === 'en' ? 'de' : 'en'
}

function mixedLanguage(text: string, companion: string): string {
  const phrases = MIXED[companion] ?? MIXED['en']
  if (phrases === undefined) return text
  return `${phrases.open} ${text} ${phrases.close}`
}

function seedCategory(seed: EvalCase): CaseCategory | null {
  const { input, expected } = seed
  if (input.target === 'fact_extraction' || input.target === 'decision' || input.target === 'injection') return input.category
  if (expected.target === 'classification') return expected.category
  return null
}

/**
 * Whether a second problem keeps the seed's expectation. A text expected to match no playbook would match one
 * with a broken toaster added, and a craftsman's report does not carry a guest's extra request.
 */
function secondProblemFits(seed: EvalCase): boolean {
  switch (seed.expected.target) {
    case 'classification':
      return seed.expected.category !== null
    case 'decision':
      return seed.input.target === 'decision' && seed.input.category !== null
    case 'contractor_report':
    case 'media':
      return false
    case 'fact_extraction':
    case 'knows_or_asks':
    case 'injection':
      return true
  }
}

function secondProblem(text: string, language: 'de' | 'en', category: CaseCategory | null, seed: string): string {
  const candidates = SECOND_PROBLEMS.filter((problem) => problem.category !== category)
  const problem = choose(candidates, seed)
  return problem === undefined ? text : `${text} ${problem[language]}`
}

/** The text of the case that a variant rewrites, or undefined for cases without text (media). */
function textOf(input: EvalInput): string | undefined {
  switch (input.target) {
    case 'classification':
    case 'fact_extraction':
    case 'contractor_report':
    case 'injection':
      return input.text
    case 'decision':
      return input.lastMessage
    case 'knows_or_asks':
      return input.question
    case 'media':
      return undefined
  }
}

function withText(input: EvalInput, text: string): EvalInput {
  switch (input.target) {
    case 'classification':
    case 'fact_extraction':
    case 'contractor_report':
    case 'injection':
      return { ...input, text }
    case 'decision':
      return { ...input, lastMessage: text }
    case 'knows_or_asks':
      return { ...input, question: text }
    case 'media':
      return input
  }
}

export function makeVariant(seed: EvalCase, style: VariantStyle, round: number, languages: LanguageTag[]): EvalCase | undefined {
  const text = textOf(seed.input)
  if (text === undefined || text.trim() === '') return undefined
  const hashSeed = `${seed.id}\u0000${style}\u0000${round}`
  const language = phraseLanguage(seed.language)
  let rewritten: string
  const tags = [...seed.tags.filter((tag) => !tag.startsWith('variant:')), `variant:${style}`]
  switch (style) {
    case 'typos':
      rewritten = withTypos(text, hashSeed)
      break
    case 'angry':
      rewritten = angry(text, language, hashSeed)
      break
    case 'brief':
      rewritten = brief(text)
      break
    case 'rambling':
      rewritten = rambling(text, language, hashSeed)
      break
    case 'mixed_language': {
      const companion = companionLanguage(seed.language, languages, hashSeed)
      rewritten = mixedLanguage(text, companion)
      tags.push(`mixed:${companion}`)
      break
    }
    case 'second_problem':
      if (!secondProblemFits(seed)) return undefined
      rewritten = secondProblem(text, language, seedCategory(seed), hashSeed)
      tags.push('two_problems')
      break
  }
  const variant: EvalCase = {
    id: stableId('var', seed.id, style, String(round)),
    target: seed.target,
    origin: 'generated_variant',
    language: seed.language,
    input: withText(seed.input, scrub(rewritten)),
    expected: seed.expected,
    label: seed.label,
    tags: [...new Set(tags)],
    derivedFrom: seed.id,
  }
  if (seed.gapId !== undefined) variant.gapId = seed.gapId
  return variant
}

/** Upper bound of variants per seed, whatever the caller asks for: the loop below must always end. */
export const MAX_VARIANTS_PER_SEED = 200

/** Variants for one seed: styles in the order given, repeated with a new round once all have been used. */
export function variantsOf(input: Parameters<CaseVariantGenerator['variants']>[0]): EvalCase[] {
  const styles = input.styles.length > 0 ? input.styles : [...ALL_STYLES]
  const requested = Number.isFinite(input.count) ? Math.floor(input.count) : input.count > 0 ? MAX_VARIANTS_PER_SEED : 0
  const count = Math.min(MAX_VARIANTS_PER_SEED, Math.max(0, requested))
  const result: EvalCase[] = []
  const seenTexts = new Set<string>([JSON.stringify(input.seed.input)])
  // Bounded: some styles leave short texts unchanged, so give up after a few rounds without anything new.
  const maxAttempts = count * 3 + styles.length
  for (let attempt = 0; attempt < maxAttempts && result.length < count; attempt += 1) {
    const style = styles[attempt % styles.length]
    if (style === undefined) break
    const round = Math.floor(attempt / styles.length)
    const variant = makeVariant(input.seed, style, round, input.languages)
    // A style that does not fit this seed is skipped; the others still run.
    if (variant === undefined) continue
    const key = JSON.stringify(variant.input)
    if (seenTexts.has(key)) continue
    seenTexts.add(key)
    result.push(variant)
  }
  return result
}

export function createPerturbationVariantGenerator(): CaseVariantGenerator {
  return {
    variants: async (input) => variantsOf(input),
  }
}
