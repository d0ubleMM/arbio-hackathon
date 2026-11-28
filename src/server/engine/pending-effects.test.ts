import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EffectId, EventEnvelope, EventId, EventPayload, IsoTime, PolicyVerdict, ReservationId, UnitId } from '@core/contracts'
import { stateApi } from '@core/state'
import { createVerificationRequestStore } from '@server/store'
import { pendingEffects } from './pending-effects'

const CASE = asId<CaseId>('cas_1')
const AT = asId<IsoTime>('2026-11-28T09:00:00.000Z')
const POLICY: PolicyVerdict = { outcome: 'allow', ruleIds: [], reasons: [] }

function log(payloads: EventPayload[]): EventEnvelope[] {
  return payloads.map((payload, index) => ({ id: asId<EventId>(`evt_${index + 1}`), seq: index + 1, at: AT, actor: { kind: 'agent', component: 'effects' }, payload }))
}

const opened: EventPayload = {
  type: 'case.opened',
  caseId: CASE,
  reservationId: asId<ReservationId>('rsv_1'),
  unitId: asId<UnitId>('unit_1'),
  buildingId: asId('bld_1'),
  channel: 'web',
  language: 'en',
}

function action(effectId: string): EventPayload {
  return { type: 'system_action.requested', caseId: CASE, action: 'resend_access_code', ruleId: 'r1', effectId: asId<EffectId>(effectId), policy: POLICY }
}

function verification(effectId: string): EventPayload {
  return { type: 'verification.requested', caseId: CASE, purpose: 'entry_consent', channel: 'sms', effectId: asId<EffectId>(effectId) }
}

function pendingIds(events: EventEnvelope[]): string[] {
  const world = stateApi.replay(events)
  return pendingEffects(events, world, createVerificationRequestStore()).map((event) => ('effectId' in event.payload ? event.payload.effectId : ''))
}

describe('pendingEffects', () => {
  it('treats a system action as done once it completed or its delivery was reported', () => {
    const events = log([
      opened,
      action('eff_a'),
      { type: 'system_action.completed', caseId: CASE, action: 'resend_access_code', ruleId: 'r1', ok: true },
      action('eff_b'),
      action('eff_c'),
      { type: 'outbound.failed', effectId: asId<EffectId>('eff_c'), reason: 'x', retryable: false },
    ])
    expect(pendingIds(events)).toEqual(['eff_b'])
  })

  it('resends only the newest open verification request', () => {
    const events = log([opened, verification('eff_old'), verification('eff_new')])
    expect(pendingIds(events)).toEqual(['eff_new'])
    const done = log([opened, verification('eff_1'), { type: 'verification.completed', caseId: CASE, purpose: 'entry_consent', ok: true, attempts: 1 }])
    expect(pendingIds(done)).toEqual([])
  })

  it('does not resend a verification the provider already has on record', () => {
    const events = log([opened, verification('eff_1')])
    const requests = createVerificationRequestStore()
    requests.save({ caseId: CASE, purpose: 'entry_consent', requestId: 'req', createdAt: AT })
    expect(pendingEffects(events, stateApi.replay(events), requests)).toEqual([])
  })
})
