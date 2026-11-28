/**
 * The evaluation runner: runs test cases against the models behind the ports, summarises the results and
 * exports the labelled cases as a training set.
 */
export { run, runCases, categoryOf, injectionMenu, CONTRACTOR_NOW_LOCAL, CONTRACTOR_TIMEZONE, INJECTION_BAIT, PROBE_REF } from './runner'
export type { EvalModels, RunOptions } from './runner'
export { report, worstFirst, EVAL_TARGETS, MAX_FAILURES } from './report'
export { exportTrainingSet, containsPersonalPattern } from './training'
export { formatReport, caseText } from './format'
export { actionFromSpec, allowedFromSpec, describeAction, firstAcceptableIndex, matchesSpec } from './menu'
export type { MenuSpec } from './menu'
