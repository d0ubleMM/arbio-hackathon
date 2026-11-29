import { describe, expect, test, vi } from 'vitest'
import type { RedactedText } from '../../core/contracts/security'
import {
  buildDecisionsQuery,
  buildOrderedCriteria,
  createGeminiStaffVoiceNavigator,
  DecisionsNavError,
  DEFAULT_DECISION_MODEL,
  parseDecisionsResponse,
  type DecisionsTransport,
  type DecisionsWireRequest,
} from './decisions-client'
import type { NavigatorInput } from './types'

const redacted = (s: string) => s as RedactedText

function baseInput(overrides: Partial<NavigatorInput> = {}): NavigatorInput {
  return {
    utterance: redacted('Approve the proposal for Building Mitte'),
    uiSummary: redacted('active_tab: questions\nfocused: q:Q1'),
    targetOptions: [
      { key: 'current', label: 'Currently focused: Q1' },
      { key: 'q:Q1', label: 'Building Mitte · Approve €40 credit' },
      { key: 'c:C2', label: 'Unit 4B · Hot water cold' },
    ],
    caseSteeringAvailable: false,
    ...overrides,
  }
}

describe('Gemini Decisions API voice navigator client', () => {
  test('buildOrderedCriteria uses zero-padded alphabetical keys to preserve tie-break priority and enforces 2..255 bounds', () => {
    const map = buildOrderedCriteria([
      { key: 'z_first', description: 'Highest priority' },
      { key: 'a_second', description: 'Second priority' },
    ])
    const keys = Object.keys(map.criteria)
    expect(keys[0] < keys[1]).toBe(true)
    expect(keys[0].startsWith('k00_')).toBe(true)
    expect(keys[1].startsWith('k01_')).toBe(true)
    expect(map.wireToLogical.get(keys[0])).toBe('z_first')

    expect(() => buildOrderedCriteria([{ key: 'only_one', description: 'nope' }])).toThrow(DecisionsNavError)
  })

  test('buildDecisionsQuery dynamically prunes conditional questions when absent and includes them when present', () => {
    const minimal = buildDecisionsQuery(DEFAULT_DECISION_MODEL, baseInput())
    expect(Object.keys(minimal.request.questions)).not.toContain('refers_to_pending_confirm')
    expect(Object.keys(minimal.request.questions)).not.toContain('question_option')
    expect(Object.keys(minimal.request.questions)).not.toContain('agent_directive')
    expect(minimal.request.questions.has_freeform_payload.type).toBe('noul')
    expect(minimal.request.questions.intent.type).toBe('choice')

    const full = buildDecisionsQuery(
      DEFAULT_DECISION_MODEL,
      baseInput({
        pendingConfirmationSummary: redacted('Approve €40 credit?'),
        focusedQuestionOptions: [
          { key: 'opt_0', label: 'Send plumber today' },
          { key: 'opt_1', label: 'Relocate guest' },
        ],
        caseSteeringAvailable: true,
      }),
    )
    expect(Object.keys(full.request.questions)).toContain('refers_to_pending_confirm')
    expect(Object.keys(full.request.questions)).toContain('question_option')
    expect(Object.keys(full.request.questions)).toContain('agent_directive')
    expect(full.request.input).toContain('PENDING_CONFIRMATION')
    expect(full.request.input).toContain('SECURITY_BOUNDARY')
  })

  test('parseDecisionsResponse extracts calibrated probabilities, top-2 margin, and clamps noul values', () => {
    const built = buildDecisionsQuery(DEFAULT_DECISION_MODEL, baseInput({ pendingConfirmationSummary: redacted('Confirm?') }))
    const wIntentApprove = built.maps.intent.logicalToWire.get('answer_question_proposal')!
    const wIntentFallback = built.maps.intent.logicalToWire.get('answer_question_approve')!
    const wTarget1 = built.maps.target.logicalToWire.get('q:Q1')!
    const wTarget2 = built.maps.target.logicalToWire.get('c:C2')!
    const wTabNone = built.maps.tab.logicalToWire.get('none')!
    const wTeamNone = built.maps.teamFilter.logicalToWire.get('none')!
    const wScopeBuilding = built.maps.rememberScope.logicalToWire.get('building')!

    const parsed = parseDecisionsResponse(
      {
        intent: {
          type: 'choice',
          choice: wIntentApprove,
          confidence: 0.88,
          probabilities: { [wIntentApprove]: 0.88, [wIntentFallback]: 0.09 },
        },
        target: {
          type: 'choice',
          choice: wTarget1,
          confidence: 0.49,
          probabilities: { [wTarget1]: 0.49, [wTarget2]: 0.44 },
        },
        tab: { type: 'choice', choice: wTabNone, confidence: 0.97, probabilities: { [wTabNone]: 0.97 } },
        team_filter: { type: 'choice', choice: wTeamNone, confidence: 0.98, probabilities: { [wTeamNone]: 0.98 } },
        remember_scope: {
          type: 'choice',
          choice: wScopeBuilding,
          confidence: 0.93,
          probabilities: { [wScopeBuilding]: 0.93 },
        },
        has_freeform_payload: { type: 'noul', noul: 0.0, confidence: 0.99 },
        modifies_amount: { type: 'noul', noul: 1.2, confidence: 0.99 },
        refers_to_pending_confirm: { type: 'noul', noul: 0.12, confidence: 0.88 },
      },
      built,
      145,
    )

    expect(parsed.intent.key).toBe('answer_question_proposal')
    expect(parsed.intent.margin).toBeCloseTo(0.79, 2)
    expect(parsed.target.key).toBe('q:Q1')
    expect(parsed.target.runnerUp?.key).toBe('c:C2')
    expect(parsed.target.margin).toBeCloseTo(0.05, 2)
    expect(parsed.rememberScope.key).toBe('building')
    expect(parsed.hasFreeformPayload.probability).toBe(0.01)
    expect(parsed.modifiesAmount.probability).toBe(0.99)
    expect(parsed.refersToPendingConfirm?.probability).toBe(0.12)
    expect(parsed.latencyMs).toBe(145)
  })

  test('parseDecisionsResponse rejects hallucinated wire keys not in criteria', () => {
    const built = buildDecisionsQuery(DEFAULT_DECISION_MODEL, baseInput())
    expect(() =>
      parseDecisionsResponse(
        {
          intent: { type: 'choice', choice: 'k99_hallucinated', confidence: 0.99 },
        },
        built,
        10,
      ),
    ).toThrow(DecisionsNavError)
  })

  test('createGeminiStaffVoiceNavigator invokes transport once and respects AbortSignal timeout', async () => {
    const requests: DecisionsWireRequest[] = []
    const transport: DecisionsTransport = {
      async createDecision(request, { signal }) {
        requests.push(request)
        if (signal.aborted) throw new Error('aborted')
        const built = buildDecisionsQuery(request.model, baseInput())
        return {
          answers: {
            intent: { choice: built.maps.intent.logicalToWire.get('next_urgent')!, confidence: 0.95 },
            target: { choice: built.maps.target.logicalToWire.get('current')!, confidence: 0.92 },
            tab: { choice: built.maps.tab.logicalToWire.get('none')!, confidence: 0.96 },
            team_filter: { choice: built.maps.teamFilter.logicalToWire.get('none')!, confidence: 0.96 },
            remember_scope: { choice: built.maps.rememberScope.logicalToWire.get('unspecified')!, confidence: 0.94 },
            has_freeform_payload: { noul: 0.05, confidence: 0.95 },
            modifies_amount: { noul: 0.02, confidence: 0.98 },
          },
        }
      },
    }

    const nav = createGeminiStaffVoiceNavigator({ transport, model: DEFAULT_DECISION_MODEL })
    const res = await nav.evaluate(baseInput())
    expect(requests).toHaveLength(1)
    expect(requests[0].model).toBe('gemini-decision-1')
    expect(res.intent.key).toBe('next_urgent')

    // Timeout path
    const hangingTransport: DecisionsTransport = {
      createDecision: (_req, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    }
    const slowNav = createGeminiStaffVoiceNavigator({ transport: hangingTransport, timeoutMs: 25 })
    await expect(slowNav.evaluate(baseInput())).rejects.toMatchObject({ code: 'timeout' })
  })
})
