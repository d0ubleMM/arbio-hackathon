import { CASE_CATEGORIES } from '@core/contracts'
import type { CaseCategory, EvalCase, EvalReport, EvalResult, EvalTarget, IsoTime, KnowledgeGap, LanguageTag, ModelRef } from '@core/contracts'
import { categoryOf } from './runner'
import { median } from './util'

export const EVAL_TARGETS: readonly EvalTarget[] = [
  'classification',
  'fact_extraction',
  'decision',
  'knows_or_asks',
  'contractor_report',
  'injection',
  'media',
]

export const MAX_FAILURES = 50
const UNKNOWN_LANGUAGE: LanguageTag = 'unknown'
const EPOCH = '1970-01-01T00:00:00.000Z' as IsoTime

interface Tally {
  cases: number
  passed: number
}

function bump<K>(map: Map<K, Tally>, key: K, passed: boolean): void {
  const tally = map.get(key) ?? { cases: 0, passed: 0 }
  tally.cases += 1
  if (passed) tally.passed += 1
  map.set(key, tally)
}

/** One model when all counted results agree, otherwise the distinct models joined with "+". */
function reportModel(results: readonly EvalResult[]): ModelRef {
  const seen: ModelRef[] = []
  for (const result of results) {
    if (!seen.some((ref) => ref.provider === result.model.provider && ref.model === result.model.model)) seen.push(result.model)
  }
  if (seen.length === 0) return { provider: 'none', model: 'none' }
  if (seen.length === 1 && seen[0] !== undefined) return seen[0]
  const unique = (values: string[]): string => [...new Set(values)].join('+')
  return { provider: unique(seen.map((ref) => ref.provider)), model: unique(seen.map((ref) => ref.model)) }
}

function latestAt(results: readonly EvalResult[]): IsoTime {
  let latest: IsoTime | undefined
  for (const result of results) if (latest === undefined || result.at > latest) latest = result.at
  return latest ?? EPOCH
}

/** Worst first: lowest score, then results with an error, then the slowest; ties keep the input order. */
export function worstFirst(failures: readonly EvalResult[]): EvalResult[] {
  return failures
    .map((result, index) => ({ result, index }))
    .sort((a, b) => {
      if (a.result.score !== b.result.score) return a.result.score - b.result.score
      const aError = a.result.error === undefined ? 1 : 0
      const bError = b.result.error === undefined ? 1 : 0
      if (aError !== bError) return aError - bError
      if (a.result.latencyMs !== b.result.latencyMs) return b.result.latencyMs - a.result.latencyMs
      return a.index - b.index
    })
    .map(({ result }) => result)
}

/**
 * Summarises a run. Skipped results are left out of every count. A result whose case is not in `cases`
 * still counts for its target, under category "none" and language "unknown".
 */
export function report(results: EvalResult[], cases: EvalCase[], gaps: KnowledgeGap[]): EvalReport {
  const caseById = new Map<string, EvalCase>()
  for (const evalCase of cases) if (!caseById.has(evalCase.id)) caseById.set(evalCase.id, evalCase)

  const counted = results.filter((result) => result.skipped !== true)
  const byTarget = new Map<EvalTarget, Tally>()
  const byCategory = new Map<CaseCategory | 'none', Tally>()
  const byLanguage = new Map<LanguageTag, Tally>()
  const byGap = new Map<string, Tally>()

  for (const result of counted) {
    const evalCase = caseById.get(result.caseId)
    bump(byTarget, result.target, result.passed)
    bump(byCategory, (evalCase === undefined ? null : categoryOf(evalCase)) ?? 'none', result.passed)
    bump(byLanguage, evalCase?.language ?? UNKNOWN_LANGUAGE, result.passed)
    if (evalCase?.gapId !== undefined) bump(byGap, evalCase.gapId, result.passed)
  }

  const gapsWithCases = new Set(cases.flatMap((evalCase) => (evalCase.gapId === undefined ? [] : [evalCase.gapId])))
  const listedGaps = new Set<string>()
  const gapRows: EvalReport['byGap'] = []
  for (const gap of gaps) {
    if (!gapsWithCases.has(gap.id) || listedGaps.has(gap.id)) continue
    listedGaps.add(gap.id)
    const tally = byGap.get(gap.id) ?? { cases: 0, passed: 0 }
    gapRows.push({ gapId: gap.id, kind: gap.kind, key: gap.key, cases: tally.cases, passed: tally.passed })
  }

  const categoryOrder: (CaseCategory | 'none')[] = [...CASE_CATEGORIES, 'none']
  const passed = counted.filter((result) => result.passed).length
  const meanScore = counted.length === 0 ? 0 : counted.reduce((sum, result) => sum + result.score, 0) / counted.length

  return {
    model: reportModel(counted),
    at: latestAt(results),
    totals: {
      cases: counted.length,
      passed,
      meanScore: Math.round(meanScore * 10000) / 10000,
      medianLatencyMs: median(counted.map((result) => result.latencyMs)),
    },
    byTarget: EVAL_TARGETS.flatMap((target) => {
      const tally = byTarget.get(target)
      return tally === undefined ? [] : [{ target, ...tally }]
    }),
    byCategory: categoryOrder.flatMap((category) => {
      const tally = byCategory.get(category)
      return tally === undefined ? [] : [{ category, ...tally }]
    }),
    byLanguage: [...byLanguage]
      .map(([language, tally]) => ({ language, ...tally }))
      .sort((a, b) => b.cases - a.cases || a.language.localeCompare(b.language)),
    byGap: gapRows,
    failures: worstFirst(counted.filter((result) => !result.passed)).slice(0, MAX_FAILURES),
  }
}
