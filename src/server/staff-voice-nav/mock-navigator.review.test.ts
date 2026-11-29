import { describe, expect, test } from 'vitest'
import type { RedactedText } from '../../core/contracts/security'
import { createMockStaffVoiceNavigator } from './mock-navigator'
import type { NavigatorInput } from './types'

const redacted = (s: string) => s as RedactedText

function makeInput(utterance: string, overrides: Partial<NavigatorInput> = {}): NavigatorInput {
  return {
    utterance: redacted(utterance),
    uiSummary: redacted('active_tab: questions\nfocused: q:Q_REFUND_BIG'),
    targetOptions: [
      { key: 'current', label: 'Currently focused [q:Q_REFUND_BIG]: Approve €250 refund for Unit 2A?' },
      { key: 'q:Q_BOILER', label: 'Approve €40 hot water credit for Building Mitte?' },
      { key: 'r:R_WIFI', label: 'Auto-approve €30 Wi-Fi outage credit?' },
    ],
    caseSteeringAvailable: false,
    ...overrides,
  }
}

describe('Correctness 7: mock-navigator contract parity', () => {
  const nav = createMockStaffVoiceNavigator()

  test('hasCurrentFocus recognizes "Currently focused [key]: ..." format so "Approve the refund" targets current instead of retargeting', async () => {
    const res = await nav.evaluate(makeInput('Approve the refund'))
    expect(res.intent.key).toBe('answer_question_approve')
    expect(res.target.key).toBe('current')
    expect(res.target.probability).toBeGreaterThanOrEqual(0.85)

    // Still disambiguates when nothing is focused
    const unfocused = await nav.evaluate(
      makeInput('Approve the refund', {
        targetOptions: [
          { key: 'current', label: 'No item currently focused; pick a specific item if applicable' },
          { key: 'q:Q_BOILER', label: 'Approve €40 hot water credit for Building Mitte?' },
          { key: 'q:Q_REFUND_BIG', label: 'Approve €250 refund for Unit 2A?' },
        ],
      }),
    )
    expect(unfocused.target.margin).toBeLessThan(0.15)
  })

  test('detects European suffix currency format "30€" as an amount modification with freeform payload', async () => {
    const res = await nav.evaluate(makeInput('Approve 30€ instead'))
    expect(res.modifiesAmount.probability).toBeGreaterThan(0.8)
    expect(res.hasFreeformPayload.probability).toBeGreaterThan(0.8)
    expect(res.intent.key).toBe('answer_question_freeform')

    const deRes = await nav.evaluate(makeInput('30€ stattdessen genehmigen'))
    expect(deRes.modifiesAmount.probability).toBeGreaterThan(0.8)
    expect(deRes.hasFreeformPayload.probability).toBeGreaterThan(0.8)
    expect(deRes.intent.key).toBe('answer_question_freeform')
  })

  test('matches inflected German mutation verbs, scope stems, and English compensation stem', async () => {
    const approveDe = await nav.evaluate(makeInput('Genehmigen'))
    expect(approveDe.intent.key).toBe('answer_question_approve')

    const releaseDe = await nav.evaluate(makeInput('Freigeben'))
    expect(releaseDe.intent.key).toBe('answer_question_approve')

    const rejectDe = await nav.evaluate(makeInput('Ablehnen'))
    expect(rejectDe.intent.key).toBe('answer_question_reject')

    const denyDe = await nav.evaluate(makeInput('Verweigern'))
    expect(denyDe.intent.key).toBe('answer_question_reject')

    const ruleEnableDe = await nav.evaluate(makeInput('Regel aktivieren'))
    expect(ruleEnableDe.intent.key).toBe('approve_rule')

    const ruleRejectDe = await nav.evaluate(makeInput('Regel ablehnen'))
    expect(ruleRejectDe.intent.key).toBe('reject_rule')

    const unitScopeDe = await nav.evaluate(makeInput('Für diese Wohnung speichern und genehmigen'))
    expect(unitScopeDe.intent.key).toBe('answer_question_approve')
    expect(unitScopeDe.rememberScope.key).toBe('unit')

    const compDirective = await nav.evaluate(
      makeInput('Compensate the guest for the outage', { caseSteeringAvailable: true }),
    )
    expect(compDirective.intent.key).toBe('guide_agent_action')
    expect(compDirective.agentDirective?.key).toBe('offer_compensation')
  })

  test('does not hijack guest messages containing "close" or "next", while keeping short nav commands working', async () => {
    const closeValve = await nav.evaluate(
      makeInput('Tell them to close the water shut-off valve', { caseSteeringAvailable: true }),
    )
    expect(closeValve.intent.key).toBe('send_staff_message')
    expect(closeValve.hasFreeformPayload.probability).toBeGreaterThan(0.8)

    const nextTuesday = await nav.evaluate(
      makeInput('Tell them the plumber arrives next Tuesday', { caseSteeringAvailable: true }),
    )
    expect(nextTuesday.intent.key).toBe('send_staff_message')
    expect(nextTuesday.hasFreeformPayload.probability).toBeGreaterThan(0.8)

    const combined = await nav.evaluate(
      makeInput('Tell them to close the water shut-off valve next Tuesday', { caseSteeringAvailable: true }),
    )
    expect(combined.intent.key).toBe('send_staff_message')

    // Explicit short navigation commands still work
    expect((await nav.evaluate(makeInput('Close'))).intent.key).toBe('close_detail')
    expect((await nav.evaluate(makeInput('Close detail'))).intent.key).toBe('close_detail')
    expect((await nav.evaluate(makeInput('Back to inbox'))).intent.key).toBe('close_detail')
    expect((await nav.evaluate(makeInput('Next'))).intent.key).toBe('next_urgent')
    expect((await nav.evaluate(makeInput('Next urgent'))).intent.key).toBe('next_urgent')
    expect((await nav.evaluate(makeInput('Weiter'))).intent.key).toBe('next_urgent')
  })
})
