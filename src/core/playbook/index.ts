import type { PlaybookApi } from '@core/contracts'
import { evaluate } from './conditions'
import { parse } from './parse'
import { renderInstruction } from './render'
import {
  applicableCompensation,
  applicableSelfHelp,
  applicableSystemActions,
  applicableWork,
  classifierCandidates,
  missingFacts,
  shouldHandOver,
} from './selectors'

/**
 * The playbook engine: validation and deterministic evaluation of playbooks. No model is involved; the
 * same playbook and the same facts always give the same answer.
 */
export const playbookApi: PlaybookApi = {
  parse,
  evaluate,
  missingFacts,
  applicableSelfHelp,
  applicableWork,
  applicableCompensation,
  applicableSystemActions,
  shouldHandOver,
  classifierCandidates,
  renderInstruction,
}

export { PlaybookParseError } from './parse'
