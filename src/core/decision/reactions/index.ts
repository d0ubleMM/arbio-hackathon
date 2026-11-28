/**
 * Reactions: the deterministic consequences of events for a case, and the hand-off to and from live sessions.
 * The decision module puts these three on decisionApi (DecisionApi.react, liveBrief, absorbLiveResult).
 */
export { react } from './react'
export { absorbLiveResult, liveBrief } from './live'
export { MESSAGES } from './messages'
export { PLAN_ANSWERS, parseWindow } from './plan'
