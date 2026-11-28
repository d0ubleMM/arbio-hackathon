import type { EvalCase, EvalReport, EvalResult } from '@core/contracts'

const INJECTION_TEXT_LIMIT = 40
const TEXT_LIMIT = 60
const WORST_SHOWN = 10

function cut(text: string, limit: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > limit ? `${oneLine.slice(0, limit - 1)}…` : oneLine
}

/** The text a case is about, shortened for a console line. Injection texts are cut harder: they are bait. */
export function caseText(evalCase: EvalCase): string {
  const { input } = evalCase
  switch (input.target) {
    case 'injection':
      return cut(input.text, INJECTION_TEXT_LIMIT)
    case 'classification':
    case 'fact_extraction':
    case 'contractor_report':
      return cut(input.text, TEXT_LIMIT)
    case 'decision':
      return cut(input.lastMessage, TEXT_LIMIT)
    case 'knows_or_asks':
      return cut(input.question, TEXT_LIMIT)
    case 'media':
      return input.purpose
  }
}

function pct(passed: number, cases: number): string {
  return cases === 0 ? '  -  ' : `${((passed / cases) * 100).toFixed(0).padStart(3)}%`
}

function row(label: string, passed: number, cases: number): string {
  return `  ${label.padEnd(22)} ${String(passed).padStart(4)}/${String(cases).padEnd(4)} ${pct(passed, cases)}`
}

function failureLine(result: EvalResult, evalCase: EvalCase | undefined): string {
  const head = `  ${result.target.padEnd(17)} ${result.caseId}  score ${result.score.toFixed(2)}`
  const reason = result.error !== undefined ? `  error: ${cut(result.error, TEXT_LIMIT)}` : ''
  const text = evalCase === undefined ? '' : `\n      "${caseText(evalCase)}"`
  return `${head}${reason}${text}`
}

/** A compact plain-text report for the console. */
export function formatReport(report: EvalReport, cases: readonly EvalCase[], skipped: number): string {
  const caseById = new Map(cases.map((evalCase) => [evalCase.id, evalCase]))
  const lines: string[] = []
  const { totals } = report
  lines.push(`Evals ${report.at}  model ${report.model.provider}/${report.model.model}`)
  lines.push(
    `Total ${totals.passed}/${totals.cases} passed (${pct(totals.passed, totals.cases).trim()}), mean score ${totals.meanScore.toFixed(3)}, median latency ${totals.medianLatencyMs.toFixed(1)} ms, skipped ${skipped}`,
  )
  lines.push('By target')
  for (const entry of report.byTarget) lines.push(row(entry.target, entry.passed, entry.cases))
  lines.push('By category')
  for (const entry of report.byCategory) lines.push(row(entry.category, entry.passed, entry.cases))
  lines.push('By language')
  for (const entry of report.byLanguage) lines.push(row(entry.language, entry.passed, entry.cases))
  if (report.byGap.length > 0) {
    const closed = report.byGap.filter((gap) => gap.cases > 0 && gap.passed === gap.cases).length
    lines.push(`Gaps covered ${report.byGap.length}, closed ${closed}`)
  }
  const worst = report.failures.slice(0, WORST_SHOWN)
  lines.push(worst.length === 0 ? 'No failures' : `Worst ${worst.length} of ${totals.cases - totals.passed} failures`)
  for (const result of worst) lines.push(failureLine(result, caseById.get(result.caseId)))
  return lines.join('\n')
}
