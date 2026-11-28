import { guestRequestedCompensation } from '@core/compensation-request'
import type { EffectId, EventEnvelope, VerificationRequestStore, WorldState } from '@core/contracts'

/**
 * Which requested side effects in a replayed log were never carried out (the server stopped in between).
 *
 * - outbound.requested: the outbox entry in the world is still pending.
 * - system_action.requested: no delivery report for its effect and no later system_action.completed for the
 *   same case, rule and action.
 * - verification.requested: no delivery report, no later completion or newer request for the same case and
 *   purpose, and no provider request on record (the request store lives in memory, so after a restart the
 *   code has to be sent again anyway).
 *
 * One pass from the newest event back, so that "later" is known when an older request is looked at.
 */
export function pendingEffects(log: readonly EventEnvelope[], world: WorldState, verificationRequests: VerificationRequestStore): EventEnvelope[] {
  const reported = new Set<EffectId>()
  const laterActions = new Set<string>()
  const laterVerifications = new Set<string>()
  const pending: EventEnvelope[] = []

  for (let index = log.length - 1; index >= 0; index -= 1) {
    const event = log[index]
    if (event === undefined) continue
    const payload = event.payload
    switch (payload.type) {
      case 'outbound.delivered':
      case 'outbound.failed':
        reported.add(payload.effectId)
        break
      case 'system_action.completed':
        laterActions.add(`${payload.caseId}|${payload.ruleId}|${payload.action}`)
        break
      case 'verification.completed':
        laterVerifications.add(`${payload.caseId}|${payload.purpose}`)
        break
      case 'outbound.requested':
        if (!reported.has(payload.effectId) && world.effects[payload.effectId]?.status === 'pending') pending.push(event)
        break
      case 'system_action.requested':
        if (!reported.has(payload.effectId) && !laterActions.has(`${payload.caseId}|${payload.ruleId}|${payload.action}`)) pending.push(event)
        break
      case 'verification.requested': {
        const key = `${payload.caseId}|${payload.purpose}`
        const open = !reported.has(payload.effectId) && !laterVerifications.has(key) && verificationRequests.find(payload.caseId, payload.purpose) === undefined
        const c = world.cases[payload.caseId]
        if (open && (payload.purpose !== 'accept_compensation' || (c && guestRequestedCompensation(c)))) pending.push(event)
        // An older request for the same purpose is superseded by this one.
        laterVerifications.add(key)
        break
      }
      default:
        break
    }
  }
  return pending.reverse()
}
