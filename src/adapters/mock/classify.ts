import type { ClassifierCandidate } from '@core/contracts'
import { analyze, keysOf, sameKey, type MentionKind } from './analysis'
import { topicWeight } from './lexicon'
import { clamp, round } from './text'

/**
 * Classification by keyword overlap: every content word of the text that also occurs in a candidate's
 * title, examples or description counts for that candidate. A word counts less the more candidates share
 * it, and the confidence follows from the margin between the best and the second-best candidate.
 */

const TITLE_WEIGHT = 1.2
const EXAMPLE_WEIGHT = 1
const DESCRIPTION_WEIGHT = 0.6
const UNKNOWN_WORD_WEIGHT = 0.6
/** A score of this size or more counts as solid evidence. */
const FULL_EVIDENCE = 1.5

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

function fieldWeightFor(fields: CandidateField[], key: string): number {
  let best = 0
  for (const field of fields) {
    if (field.weight > best && field.keys.some(candidateKey => sameKey(candidateKey, key))) best = field.weight
  }
  return best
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
    const matches = fields.map(candidate => fieldWeightFor(candidate, key))
    const shared = matches.filter(match => match > 0).length
    if (shared === 0) continue
    matches.forEach((match, index) => {
      if (match === 0) return
      scored[index].score += (weight * match) / shared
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
