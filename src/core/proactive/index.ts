/**
 * The proactive layer: problems the system sees in the company's data before anyone reports them.
 * scan finds them (state-based, idempotent), react turns each into a case with facts, or into one question.
 */
import type { ProactiveApi } from '@core/contracts'
import { react } from './react'
import { scan } from './scan'

export const proactiveApi: ProactiveApi = { scan, react }

export { PROACTIVE_THRESHOLDS } from './thresholds'
export { hasSecretSchedule } from './detect-access'
export type { SecretScheduleSource, SecretWindow } from './detect-access'
