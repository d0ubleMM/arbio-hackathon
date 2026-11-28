import type { KnowledgeScope, QuestionKind, QuestionState, WorldState } from '@core/contracts'
import { scopeTarget } from './scope'

/**
 * Words that carry no topic: articles, auxiliaries, pronouns, prepositions, question words and courtesy, in
 * English and German. Negations stay, because "works" and "does not work" are different topics.
 */
const FILLER_WORDS = new Set([
  // English
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'do', 'does', 'did', 'has', 'have', 'had',
  'of', 'in', 'on', 'at', 'to', 'for', 'with', 'by', 'from', 'about', 'into', 'and', 'or', 'as',
  'please', 'pls', 'can', 'could', 'would', 'should', 'may', 'might', 'will', 'shall', 'must',
  'i', 'we', 'you', 'he', 'she', 'it', 'they', 'me', 'us', 'our', 'my', 'your', 'its', 'their', 's',
  'this', 'that', 'these', 'those', 'there', 'here', 'any', 'some', 'which', 'what', 'where', 'how',
  'who', 'when', 'whether', 'if', 'one', 'still', 'yet', 'also', 'just', 'exactly', 'actually',
  'hi', 'hello', 'quick', 'question', 'know', 'tell', 'let',
  // What is left of "I'm", "we're", "they've", "it'll", "I'd" once the apostrophe is gone.
  'm', 're', 've', 'll', 'd',
  // German
  'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'einem', 'einer', 'eines',
  'ist', 'sind', 'war', 'waren', 'wird', 'werden', 'hat', 'haben', 'gibt', 'es',
  'im', 'in', 'am', 'an', 'auf', 'für', 'mit', 'von', 'vom', 'zu', 'zum', 'zur', 'bei', 'beim', 'aus',
  'und', 'oder', 'bitte', 'kann', 'können', 'könnt', 'darf', 'dürfen', 'soll', 'sollen', 'muss', 'müssen',
  'ich', 'wir', 'du', 'ihr', 'sie', 'er', 'man', 'uns', 'unser', 'unsere', 'dein', 'deine', 'mir',
  'dieser', 'diese', 'dieses', 'da', 'dort', 'hier', 'welche', 'welcher', 'welches', 'welchen',
  'was', 'wo', 'wie', 'wer', 'wann', 'ob', 'noch', 'schon', 'auch', 'denn', 'eigentlich', 'genau', 'mal',
  'hallo', 'kurz', 'kurze', 'frage', 'wissen', 'sagen',
])

/** "doesn't" and "does not" are one topic: English negative contractions become "<verb> not". */
function expandNegations(text: string): string {
  return text
    .replace(/\bcan['’]t\b/g, 'can not')
    .replace(/\bwon['’]t\b/g, 'will not')
    .replace(/\bshan['’]t\b/g, 'shall not')
    .replace(/(\p{L})n['’]t\b/gu, '$1 not')
}

/** Lower case, punctuation removed, filler words removed, each word once, sorted. */
export function normaliseTopic(topic: string): string {
  const words = expandNegations(topic.normalize('NFKC').toLowerCase())
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    .filter((word) => word !== '' && !FILLER_WORDS.has(word))
  return [...new Set(words)].sort().join(' ')
}

export function bundleKey(input: { kind: QuestionKind; knowledgeKey?: string; topic: string; scope: KnowledgeScope }): string {
  const key = input.knowledgeKey?.trim().toLowerCase() ?? ''
  // A topic of filler words only must not fall together with every other such topic ("Darf ich das?").
  const topic = normaliseTopic(input.topic) || input.topic.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
  const subject = key !== '' ? `key:${key}` : `topic:${topic}`
  return `${input.kind}|${subject}|${scopeTarget(input.scope)}`
}

/** The oldest open question with this bundle key. */
export function findOpenQuestion(world: WorldState, key: string): QuestionState | undefined {
  let found: QuestionState | undefined
  for (const question of Object.values(world.questions)) {
    if (question.status !== 'open' || question.bundleKey !== key) continue
    if (found === undefined || question.askedAt < found.askedAt) found = question
  }
  return found
}
