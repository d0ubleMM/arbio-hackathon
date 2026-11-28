import type { ClassifierCandidate } from '@core/contracts'
import { analyze, keysOf, sameKey, type MentionKind } from './analysis'
import { topicWeight } from './lexicon'
import { clamp, round } from './text'

/**
 * Classification by keyword overlap: every content word of the text that also occurs in a candidate's
 * title, examples or description counts for that candidate, the more fields mention it the more. A word
 * shared by several candidates is split between them by that strength. The confidence follows from the
 * margin between the best and the second-best candidate.
 */

const TITLE_WEIGHT = 1.2
const EXAMPLE_WEIGHT = 1
const DESCRIPTION_WEIGHT = 0.6
const UNKNOWN_WORD_WEIGHT = 0.6
/** A score of this size or more counts as solid evidence. */
const FULL_EVIDENCE = 2
/** Caps how much one word can count for one candidate, however often its playbook repeats it. */
const MAX_STRENGTH = 3

interface CandidateField {
  weight: number
  keys: string[]
}

function fieldKeys(text: string): string[] {
  return keysOf(analyze(text)).map(entry => entry.key)
}

function candidateFields(candidate: ClassifierCandidate): CandidateField[] {
  const idWords = candidate.id.replace(/[^\p{L}\p{N}]+/gu, ' ')
  return [
    { weight: TITLE_WEIGHT, keys: fieldKeys(`${candidate.title} ${idWords}`) },
    { weight: DESCRIPTION_WEIGHT, keys: fieldKeys(candidate.description) },
    ...candidate.examples.map(example => ({ weight: EXAMPLE_WEIGHT, keys: fieldKeys(example) })),
  ]
}

/** Summed weights of the fields that mention the key: a word in the title and in three examples is the topic. */
function fieldStrengthFor(fields: CandidateField[], key: string): number {
  let strength = 0
  for (const field of fields) {
    if (field.keys.some(candidateKey => sameKey(candidateKey, key))) strength += field.weight
  }
  return Math.min(MAX_STRENGTH, strength)
}

function keyWeight(key: string, kind: MentionKind): number {
  return kind === 'word' ? UNKNOWN_WORD_WEIGHT : topicWeight(key.slice(2))
}

interface Scored {
  id: string
  score: number
  /** At least one match on a word that names a topic, not only on filler such as "problem". */
  specific: boolean
}

function scoreCandidates(text: string, language: string | undefined, candidates: ClassifierCandidate[]): Scored[] {
  const scored: Scored[] = candidates.map(candidate => ({ id: candidate.id, score: 0, specific: false }))
  const fields = candidates.map(candidateFields)
  for (const { key, kind } of keysOf(analyze(text, language))) {
    const weight = keyWeight(key, kind)
    if (weight === 0) continue
    const matches = fields.map(candidate => fieldStrengthFor(candidate, key))
    const total = matches.reduce((sum, match) => sum + match, 0)
    if (total === 0) continue
    // A word shared by several candidates is split between them by how strongly each one is about it.
    matches.forEach((match, index) => {
      if (match === 0) return
      scored[index].score += (weight * match * match) / total
      if (weight >= UNKNOWN_WORD_WEIGHT) scored[index].specific = true
    })
  }
  return scored
}

export interface KeywordClassification {
  playbookId: string | null
  confidence: number
}

/** The candidate with the largest keyword overlap, or null when no topic word matches any candidate. */
export function classifyByKeywords(text: string, language: string | undefined, candidates: ClassifierCandidate[]): KeywordClassification {
  const scored = scoreCandidates(text, language, candidates)
  let best: Scored | undefined
  let runnerUp = 0
  for (const entry of scored) {
    if (entry.specific && (best === undefined || entry.score > best.score)) best = entry
  }
  if (best === undefined) return { playbookId: null, confidence: 0 }
  for (const entry of scored) {
    if (entry !== best && entry.score > runnerUp) runnerUp = entry.score
  }
  const margin = Math.max(0, best.score - runnerUp) / best.score
  const evidence = Math.min(1, best.score / FULL_EVIDENCE)
  return { playbookId: best.id, confidence: round(clamp(0.3 + 0.7 * margin * evidence, 0.05, 0.99), 2) }
}
