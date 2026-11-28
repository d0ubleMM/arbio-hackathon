import type { DecisionApi } from '@core/contracts'
import { buildContext } from './context'
import { execute } from './execute'
import { globalFactSpecs } from './facts'
import { allowedActions } from './menu'
import { absorbLiveResult, liveBrief, react } from './reactions'
import { step } from './step'

/**
 * The agent's turn: the menu of allowed moves, the context a model sees, the validated choice and the events
 * that carrying out a move produces. react, liveBrief and absorbLiveResult live in ./reactions.
 */
export const decisionApi: DecisionApi = {
  react,
  globalFactSpecs,
  allowedActions,
  buildContext: (world, caseId, deps, redactor) => buildContext(world, caseId, deps, redactor),
  step,
  execute,
  liveBrief,
  absorbLiveResult,
}
