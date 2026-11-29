import { describe, expect, it, vi } from 'vitest'
import type { StaffInboxView } from '@core/contracts'
import { staffInbox } from '../../fixtures/staff'
import {
  StaffVoiceNavClient,
  type ConfirmPendingResponse,
  type DecisionTelemetry,
  type UiNavAction,
  type VoiceNavResponse,
} from '../index'
import {
  buildBackofficeUiContext,
  createBackofficeAdapter,
  itemExistsInInbox,
  parseBackofficeRoute,
  planNavigatorResponse,
  planUiNavAction,
  pushRecentItemKey,
  staffBackofficePath,
  type BackofficeDispatchTarget,
} from './index'

const TELEMETRY: DecisionTelemetry = {
  model: 'mock-decision-navigator',
  latencyMs: 12,
  outputTokens: 0,
  intent: 'focus_item',
  intentProb: 0.94,
  intentMargin: 0.88,
  target: 'c:cas-heat-31',
  targetProb: 0.92,
  targetMargin: 0.81,
  hasFreeformProb: 0.04,
  cascadedToModelFast: false,
}

function makeInbox(): StaffInboxView {
  const closedTicket = {
    ...staffInbox.tickets[0]!,
    ticketId: 'tkt-closed-99' as StaffInboxView['tickets'][number]['ticketId'],
    status: 'closed' as const,
  }
  const resolvedIssue = {
    ...staffInbox.issues[0]!,
    issueKey: 'iss-resolved-99',
    status: 'resolved' as const,
  }
  return {
    ...staffInbox,
    tickets: [...staffInbox.tickets, closedTicket],
    issues: [...staffInbox.issues, resolvedIssue],
  }
}

function makeTarget() {
  const target: BackofficeDispatchTarget = {
    navigate: vi.fn<(to: string) => void>(),
    onFocusChange: vi.fn(),
    onTeamFilterChange: vi.fn(),
    onSelectQuestion: vi.fn(),
    onBrief: vi.fn(),
    onRefresh: vi.fn(),
  }
  return target
}

describe('parseBackofficeRoute & staffBackofficePath', () => {
  it('maps each real back-office route to its active tab and caseId', () => {
    expect(parseBackofficeRoute('/staff')).toEqual({ activeTab: 'questions' })
    expect(parseBackofficeRoute('/staff/')).toEqual({ activeTab: 'questions' })
    expect(parseBackofficeRoute('/staff/tickets')).toEqual({ activeTab: 'tickets' })
    expect(parseBackofficeRoute('/staff/knowledge')).toEqual({ activeTab: 'rules' })
    expect(parseBackofficeRoute('/staff/analytics')).toEqual({ activeTab: 'questions' })
    expect(parseBackofficeRoute('/staff/case/cas-heat-31')).toEqual({
      activeTab: 'cases',
      caseId: 'cas-heat-31',
    })
    expect(parseBackofficeRoute('/staff/case/cas%20with%2Fslash')).toEqual({
      activeTab: 'cases',
      caseId: 'cas with/slash',
    })
  })

  it.each([
    ['/staff/case/c-resolved', { kind: 'case', id: 'c-resolved' }],
    ['/staff/tickets?ticket=t-closed', { kind: 'ticket', id: 't-closed' }],
    ['/staff?question=q-answered', { kind: 'question', id: 'q-answered' }],
  ])('keeps stale route focus in commands on %s', (pathname, focused) => {
    expect(buildBackofficeUiContext({ pathname, demo: null, inbox: makeInbox(), language: 'en' }).focused).toEqual(focused)
  })

  it('preserves fixture query links when demo mode is active and keeps clean paths in live mode', () => {
    expect(staffBackofficePath('/staff', null)).toBe('/staff')
    expect(staffBackofficePath('/staff/tickets', null)).toBe('/staff/tickets')
    expect(staffBackofficePath('/staff/case/cas-heat-31', null)).toBe('/staff/case/cas-heat-31')
    expect(staffBackofficePath('/staff', 'staff-inbox')).toBe('/demo/staff?demo=staff-inbox')
    expect(staffBackofficePath('/staff/tickets', 'staff-inbox')).toBe('/demo/staff/tickets?demo=staff-tickets')
    expect(staffBackofficePath('/staff/knowledge', 'staff-inbox')).toBe('/demo/staff/knowledge?demo=staff-knowledge')
    expect(staffBackofficePath('/staff/case/cas-heat-31', 'staff-inbox')).toBe(
      '/demo/staff/case/cas-heat-31?demo=staff-case-heating',
    )
  })
})

describe('each navigator result kind maps to the right back-office navigation or state change', () => {
  const inbox = makeInbox()
  const firstCase = inbox.cases[0]!
  const firstQuestion = inbox.questions[0]!
  const firstTicket = inbox.tickets.find((t) => t.status !== 'closed')!
  const firstIssue = inbox.issues.find((i) => i.status === 'open')!
  const firstNotice = inbox.notices[0]!
  const firstRule = inbox.ruleProposals[0]!

  it('maps focus_item for every item kind to the matching back-office route', () => {
    const cases: { action: UiNavAction; expectedPath: string; expectedTab: string; sectionId?: string }[] = [
      {
        action: { type: 'focus_item', itemKind: 'case', id: firstCase.caseId, key: `c:${firstCase.caseId}` },
        expectedPath: `/staff/case/${encodeURIComponent(firstCase.caseId)}`,
        expectedTab: 'cases',
      },
      {
        action: {
          type: 'focus_item',
          itemKind: 'question',
          id: firstQuestion.questionId,
          key: `q:${firstQuestion.questionId}`,
        },
        expectedPath: '/staff?' + new URLSearchParams({ question: firstQuestion.questionId }),
        expectedTab: 'questions',
      },
      {
        action: {
          type: 'focus_item',
          itemKind: 'ticket',
          id: firstTicket.ticketId,
          key: `t:${firstTicket.ticketId}`,
        },
        expectedPath: '/staff/tickets?' + new URLSearchParams({ ticket: firstTicket.ticketId }),
        expectedTab: 'tickets',
      },
      {
        action: {
          type: 'focus_item',
          itemKind: 'issue',
          id: firstIssue.issueKey,
          key: `i:${firstIssue.issueKey}`,
        },
        expectedPath: '/staff',
        expectedTab: 'issues',
        sectionId: 'issues-title',
      },
      {
        action: { type: 'focus_item', itemKind: 'notice', id: firstNotice.id, key: `n:${firstNotice.id}` },
        expectedPath: '/staff',
        expectedTab: 'notices',
        sectionId: 'notices-title',
      },
      {
        action: {
          type: 'focus_item',
          itemKind: 'rule',
          id: firstRule.ruleProposalId,
          key: `r:${firstRule.ruleProposalId}`,
        },
        expectedPath: '/staff/knowledge',
        expectedTab: 'rules',
        sectionId: 'rules-title',
      },
    ]

    for (const entry of cases) {
      const target = makeTarget()
      const adapter = createBackofficeAdapter({
        getInbox: () => inbox,
        getDemo: () => null,
        target,
      })
      const response: VoiceNavResponse = {
        kind: 'ui_action',
        transcript: 'open item',
        action: entry.action,
        telemetry: TELEMETRY,
      }
      const effect = adapter.handleResponse(response)
      expect(effect.kind).toBe('navigate')
      if (effect.kind === 'navigate') {
        expect(effect.to).toBe(entry.expectedPath)
        expect(effect.tab).toBe(entry.expectedTab)
        if (entry.sectionId) expect(effect.sectionId).toBe(entry.sectionId)
      }
      expect(target.navigate).toHaveBeenCalledTimes(1)
      expect(target.navigate).toHaveBeenCalledWith(entry.expectedPath)
    }
  })

  it('maps switch_tab for all six InboxTab values to the matching back-office routes', () => {
    const expected: Record<string, { to: string; sectionId?: string }> = {
      questions: { to: '/staff' },
      cases: { to: '/staff/tickets?view=cases', sectionId: 'tw-queue-title' },
      tickets: { to: '/staff/tickets' },
      issues: { to: '/staff', sectionId: 'issues-title' },
      notices: { to: '/staff', sectionId: 'notices-title' },
      rules: { to: '/staff/knowledge', sectionId: 'rules-title' },
    }

    for (const [tab, route] of Object.entries(expected)) {
      const target = makeTarget()
      const adapter = createBackofficeAdapter({
        getInbox: () => inbox,
        getDemo: () => null,
        target,
      })
      const effect = adapter.handleResponse({
        kind: 'ui_action',
        transcript: `show ${tab}`,
        action: { type: 'switch_tab', tab: tab as never },
        telemetry: TELEMETRY,
      })
      expect(effect).toMatchObject({ kind: 'navigate', to: route.to, tab })
      if (route.sectionId && effect.kind === 'navigate') {
        expect(effect.sectionId).toBe(route.sectionId)
      }
      expect(target.navigate).toHaveBeenCalledWith(route.to)
    }
  })

  it('maps filter_team to /staff and updates tracked teamFilter', () => {
    const target = makeTarget()
    const adapter = createBackofficeAdapter({
      getInbox: () => inbox,
      getDemo: () => null,
      target,
    })
    const effect = adapter.handleResponse({
      kind: 'ui_action',
      transcript: 'filter finance',
      action: { type: 'filter_team', team: 'finance' },
      telemetry: TELEMETRY,
    })
    expect(effect).toMatchObject({
      kind: 'navigate',
      to: '/staff',
      teamFilter: 'finance',
    })
    expect(target.navigate).toHaveBeenCalledWith('/staff')
    expect(target.onTeamFilterChange).toHaveBeenCalledWith('finance')
    expect(adapter.state().teamFilter).toBe('finance')
  })

  it('maps close_detail to /staff and clears active focus', () => {
    const target = makeTarget()
    const adapter = createBackofficeAdapter({
      getInbox: () => inbox,
      getDemo: () => null,
      initialState: { focused: { kind: 'case', id: firstCase.caseId } },
      target,
    })
    const effect = adapter.handleResponse({
      kind: 'ui_action',
      transcript: 'close',
      action: { type: 'close_detail' },
      telemetry: TELEMETRY,
    })
    expect(effect).toMatchObject({ kind: 'navigate', to: '/staff', clearFocus: true })
    expect(target.navigate).toHaveBeenCalledWith('/staff')
    expect(target.onFocusChange).toHaveBeenCalledWith(undefined)
    expect(target.onSelectQuestion).toHaveBeenCalledWith(null)
    expect(adapter.state().focused).toBeUndefined()
  })

  it('handles read_brief without navigating away (preserving brief audio & StaffShell mount)', () => {
    const target = makeTarget()
    const adapter = createBackofficeAdapter({
      getInbox: () => inbox,
      getDemo: () => null,
      target,
    })
    const effect = adapter.handleResponse({
      kind: 'ui_action',
      transcript: 'brief me',
      action: {
        type: 'read_brief',
        text: '3 guests waiting. Boiler fault in Loft 31.',
        itemKind: 'case',
        id: firstCase.caseId,
      },
      telemetry: TELEMETRY,
    })
    expect(effect).toEqual({
      kind: 'brief',
      text: '3 guests waiting. Boiler fault in Loft 31.',
      focus: { kind: 'case', id: firstCase.caseId },
    })
    expect(target.navigate).not.toHaveBeenCalled()
    expect(target.onBrief).toHaveBeenCalledWith('3 guests waiting. Boiler fault in Loft 31.')
    expect(target.onFocusChange).not.toHaveBeenCalled()
    expect(adapter.state().focused).toBeUndefined()
  })

  it('maps disambiguate, no_op, and committed without navigating away', () => {
    const target = makeTarget()
    const adapter = createBackofficeAdapter({
      getInbox: () => inbox,
      getDemo: () => null,
      target,
    })

    const disambig = adapter.handleResponse({
      kind: 'disambiguate',
      transcript: 'open loft',
      prompt: 'Which item did you mean?',
      candidates: [
        {
          key: `c:${firstCase.caseId}`,
          kind: 'case',
          id: firstCase.caseId,
          label: firstCase.unitLabel,
          probability: 0.55,
          suggestedCommand: `open ${firstCase.caseId}`,
        },
      ],
      telemetry: TELEMETRY,
    })
    expect(disambig).toEqual({ kind: 'disambiguate', prompt: 'Which item did you mean?', candidateCount: 1 })
    expect(target.navigate).not.toHaveBeenCalled()

    const noop = adapter.handleResponse({
      kind: 'no_op',
      transcript: 'hmm',
      reason: 'unclear',
      message: 'Not confident enough to act.',
      telemetry: TELEMETRY,
    })
    expect(noop).toEqual({
      kind: 'noop',
      reason: 'response_noop',
      message: 'Not confident enough to act.',
    })
    expect(target.navigate).not.toHaveBeenCalled()

    const committed = adapter.handleResponse({
      kind: 'committed',
      transcript: 'yes',
      pendingActionId: 'act-1',
      summary: 'Approved €40',
      committedEventTypes: ['question.answered'],
      telemetry: TELEMETRY,
    })
    expect(committed).toEqual({
      kind: 'committed',
      pendingActionId: 'act-1',
      summary: 'Approved €40',
      committedEventTypes: ['question.answered'],
      refresh: true,
    })
    expect(target.navigate).not.toHaveBeenCalled()
    expect(target.onRefresh).toHaveBeenCalledTimes(1)
  })
})

describe('unknown ids do nothing', () => {
  const inbox = makeInbox()

  it('ignores unknown IDs for every NavItemKind', () => {
    const kinds = ['case', 'question', 'ticket', 'issue', 'notice', 'rule'] as const
    for (const itemKind of kinds) {
      const target = makeTarget()
      const adapter = createBackofficeAdapter({
        getInbox: () => inbox,
        getDemo: () => null,
        target,
      })
      const effect = adapter.handleResponse({
        kind: 'ui_action',
        transcript: 'open unknown',
        action: { type: 'focus_item', itemKind, id: `unknown-${itemKind}-999`, key: `${itemKind[0]}:unknown` },
        telemetry: TELEMETRY,
      })
      expect(effect).toEqual({ kind: 'noop', reason: 'unknown_id' })
      expect(target.navigate).not.toHaveBeenCalled()
      expect(target.onFocusChange).not.toHaveBeenCalled()
      expect(adapter.state().focused).toBeUndefined()
    }
  })

  it('ignores closed tickets, resolved issues, empty IDs, and unloaded inbox state', () => {
    expect(itemExistsInInbox(inbox, 'ticket', 'tkt-closed-99')).toBe(false)
    expect(itemExistsInInbox(inbox, 'issue', 'iss-resolved-99')).toBe(false)
    expect(itemExistsInInbox(inbox, 'case', '   ')).toBe(false)
    expect(itemExistsInInbox(undefined, 'case', inbox.cases[0]!.caseId)).toBe(false)

    const target = makeTarget()
    const unloaded = createBackofficeAdapter({
      getInbox: () => undefined,
      getDemo: () => null,
      target,
    })
    const effect = unloaded.handleUiAction({
      type: 'focus_item',
      itemKind: 'case',
      id: inbox.cases[0]!.caseId,
      key: `c:${inbox.cases[0]!.caseId}`,
    })
    expect(effect).toEqual({ kind: 'noop', reason: 'inbox_not_loaded' })
    expect(target.navigate).not.toHaveBeenCalled()
  })

  it('delivers read_brief text without attaching an unknown focus id', () => {
    const target = makeTarget()
    const adapter = createBackofficeAdapter({
      getInbox: () => inbox,
      getDemo: () => null,
      target,
    })
    const effect = adapter.handleUiAction({
      type: 'read_brief',
      text: 'Summary text',
      itemKind: 'case',
      id: 'cas-does-not-exist',
    })
    expect(effect).toEqual({ kind: 'brief', text: 'Summary text' })
    expect(target.navigate).not.toHaveBeenCalled()
    expect(target.onBrief).toHaveBeenCalledWith('Summary text')
    expect(target.onFocusChange).not.toHaveBeenCalled()
  })

  it('rejects unknown tabs and unknown team filters at runtime', () => {
    const badTab = planUiNavAction(
      { type: 'switch_tab', tab: 'nonexistent' as never },
      { inbox, demo: null },
    )
    expect(badTab).toEqual({ kind: 'noop', reason: 'unknown_tab' })

    const badTeam = planUiNavAction(
      { type: 'filter_team', team: 'unknown_team' as never },
      { inbox, demo: null },
    )
    expect(badTeam).toEqual({ kind: 'noop', reason: 'unknown_team' })
  })
})

describe('a staged change never navigates away before it is confirmed or cancelled', () => {
  const inbox = makeInbox()
  const caseId = inbox.cases[0]!.caseId

  const stagedResponse: VoiceNavResponse = {
    kind: 'stage_confirmation',
    transcript: 'approve 240 euros',
    pendingActionId: 'pending-2fa-1',
    expiresAt: '2026-11-28T11:00:00Z',
    summary: 'Approve €240 compensation for Loft 31',
    effectPreview: {
      actionLabel: 'Answer back-office question',
      affectedCases: 1,
      amount: { amountMinor: 24000, currency: 'EUR' },
      storeScope: 'case',
    },
    requiresTapOnly: true,
    requiresSecondFactor: true,
    telemetry: TELEMETRY,
  }

  it('never navigates when stage_confirmation arrives and blocks subsequent route navigation until confirmed', () => {
    const target = makeTarget()
    const adapter = createBackofficeAdapter({
      getInbox: () => inbox,
      getDemo: () => null,
      target,
    })

    // 1. Stage confirmation — must NOT navigate
    const staged = adapter.handleResponse(stagedResponse)
    expect(staged).toMatchObject({ kind: 'staged', pendingActionId: 'pending-2fa-1' })
    expect(target.navigate).not.toHaveBeenCalled()
    expect(adapter.state().pendingActionId).toBe('pending-2fa-1')

    // 2. While pending, focus_item / switch_tab / filter_team / close_detail must NOT navigate away
    const blockedActions: UiNavAction[] = [
      { type: 'focus_item', itemKind: 'case', id: caseId, key: `c:${caseId}` },
      { type: 'switch_tab', tab: 'tickets' },
      { type: 'filter_team', team: 'finance' },
      { type: 'close_detail' },
    ]
    for (const action of blockedActions) {
      const blocked = adapter.handleResponse({
        kind: 'ui_action',
        transcript: 'navigate',
        action,
        telemetry: TELEMETRY,
      })
      expect(blocked).toEqual({ kind: 'noop', reason: 'pending_confirmation' })
    }
    expect(target.navigate).not.toHaveBeenCalled()

    // 3. A failed 2FA attempt keeps the pending lock active — still must NOT navigate
    adapter.handleConfirmResult({
      ok: false,
      reason: 'invalid_passcode',
      message: 'Invalid second-factor passcode.',
    })
    expect(
      adapter.handleUiAction({ type: 'switch_tab', tab: 'tickets' }),
    ).toEqual({ kind: 'noop', reason: 'pending_confirmation' })
    expect(target.navigate).not.toHaveBeenCalled()

    // 4. Confirming clears the pending lock and refreshes; subsequent navigation now works
    adapter.handleConfirmResult({
      ok: true,
      pendingActionId: 'pending-2fa-1',
      status: 'committed',
      summary: 'Approved €240',
      committedEventTypes: ['question.answered'],
    })
    expect(target.onRefresh).toHaveBeenCalledTimes(1)
    expect(adapter.state().pendingActionId).toBeUndefined()

    const afterConfirm = adapter.handleUiAction({
      type: 'focus_item',
      itemKind: 'case',
      id: caseId,
      key: `c:${caseId}`,
    })
    expect(afterConfirm).toMatchObject({ kind: 'navigate', to: `/staff/case/${caseId}` })
    expect(target.navigate).toHaveBeenCalledTimes(1)
    expect(target.navigate).toHaveBeenCalledWith(`/staff/case/${caseId}`)
  })

  it('unlocks navigation after voice cancel or explicit cancelPending', () => {
    const target = makeTarget()
    const adapter = createBackofficeAdapter({
      getInbox: () => inbox,
      getDemo: () => null,
      target,
    })

    adapter.handleResponse(stagedResponse)
    expect(adapter.handleUiAction({ type: 'switch_tab', tab: 'rules' })).toEqual({
      kind: 'noop',
      reason: 'pending_confirmation',
    })
    expect(target.navigate).not.toHaveBeenCalled()

    // Voice cancel clears pending without navigating
    const cancelled = adapter.handleResponse({
      kind: 'no_op',
      transcript: 'cancel',
      reason: 'cancelled',
      message: 'Cancelled.',
      telemetry: TELEMETRY,
    })
    expect(cancelled).toMatchObject({ kind: 'noop', reason: 'response_noop' })
    expect(target.navigate).not.toHaveBeenCalled()
    expect(adapter.state().pendingActionId).toBeUndefined()

    // Navigation works again once cancelled
    const afterCancel = adapter.handleUiAction({ type: 'switch_tab', tab: 'rules' })
    expect(afterCancel).toMatchObject({ kind: 'navigate', to: '/staff/knowledge' })
    expect(target.navigate).toHaveBeenCalledWith('/staff/knowledge')

    // Explicit handleCancel() also unlocks after another staged change
    adapter.handleResponse(stagedResponse)
    expect(adapter.handleUiAction({ type: 'close_detail' })).toEqual({
      kind: 'noop',
      reason: 'pending_confirmation',
    })
    adapter.handleCancel()
    const afterTapCancel = adapter.handleUiAction({ type: 'close_detail' })
    expect(afterTapCancel).toMatchObject({ kind: 'navigate', to: '/staff' })
    expect(target.navigate).toHaveBeenCalledWith('/staff')
  })

  it('allows read_brief without navigating even while a confirmation is pending', () => {
    const effect = planNavigatorResponse(
      {
        kind: 'ui_action',
        transcript: 'read brief',
        action: { type: 'read_brief', text: 'Pending €240 approval for Loft 31.' },
        telemetry: TELEMETRY,
      },
      { inbox, demo: null, hasPendingConfirmation: true },
    )
    expect(effect).toEqual({ kind: 'brief', text: 'Pending €240 approval for Loft 31.' })
  })
})

describe('buildBackofficeUiContext, history stack, and route/logout hygiene', () => {
  const inbox = makeInbox()

  it('builds StaffUiContext with route-derived activeTab, validated focus, and visibleIds', () => {
    const caseId = inbox.cases[0]!.caseId
    const ctxOnCase = buildBackofficeUiContext({
      pathname: `/staff/case/${caseId}`,
      demo: null,
      inbox,
      language: 'de',
      focused: { kind: 'question', id: inbox.questions[0]!.questionId },
    })
    expect(ctxOnCase.activeTab).toBe('cases')
    expect(ctxOnCase.focused).toEqual({ kind: 'case', id: caseId })
    expect(ctxOnCase.language).toBe('de')
    expect(ctxOnCase.visibleIds?.cases).toContain(caseId)
    expect(ctxOnCase.visibleIds?.tickets).not.toContain('tkt-closed-99')
    expect(ctxOnCase.visibleIds?.issues).not.toContain('iss-resolved-99')

    // Stale focus not present in inbox is dropped before hitting the server
    const ctxStale = buildBackofficeUiContext({
      pathname: '/staff',
      demo: null,
      inbox,
      language: 'en',
      focused: { kind: 'question', id: 'qst-already-answered' },
    })
    expect(ctxStale.focused).toBeUndefined()
  })

  it('pops recentItemKeys when stepping back instead of ping-ponging', () => {
    let recent: string[] = []
    recent = pushRecentItemKey(recent, 'q:Q1')
    recent = pushRecentItemKey(recent, 'c:C1')
    recent = pushRecentItemKey(recent, 'c:C2')
    expect(recent).toEqual(['q:Q1', 'c:C1', 'c:C2'])

    expect(pushRecentItemKey(recent, 'c:C1')).toEqual(['q:Q1', 'c:C2', 'c:C1'])

    // Step back to C1 -> pops C2
    recent = pushRecentItemKey(recent, 'c:C1', true)
    expect(recent).toEqual(['q:Q1', 'c:C1'])

    // Step back to Q1 -> pops C1
    recent = pushRecentItemKey(recent, 'q:Q1', true)
    expect(recent).toEqual(['q:Q1'])
  })

  it('uses the ticket default on manual entry and retains a section explicitly selected by voice', () => {
    const target = makeTarget()
    const adapter = createBackofficeAdapter({ getInbox: () => inbox, getDemo: () => null, target })
    adapter.recordRoute(`/staff/case/${inbox.cases[0]!.caseId}`)
    expect(adapter.buildUiContext('/staff/tickets', 'en').activeTab).toBe('tickets')
    adapter.recordRoute('/staff/tickets')
    expect(adapter.buildUiContext('/staff/tickets', 'en').activeTab).toBe('tickets')

    adapter.handleUiAction({ type: 'switch_tab', tab: 'cases' })
    adapter.recordRoute('/staff/tickets?view=cases')
    expect(adapter.buildUiContext('/staff/tickets?view=cases', 'en').activeTab).toBe('cases')
    adapter.recordRoute('/staff/knowledge')
    adapter.recordRoute('/staff/tickets')
    expect(adapter.buildUiContext('/staff/tickets', 'en').activeTab).toBe('tickets')
  })

  it('clears incompatible cross-page focus on manual route navigation and clears all state on reset', () => {
    const target = makeTarget()
    const adapter = createBackofficeAdapter({
      getInbox: () => inbox,
      getDemo: () => null,
      getCurrentPath: () => '/staff',
      target,
    })

    // Focus a case, then user clicks back to /staff manually -> case focus cleared
    adapter.recordRoute(`/staff/case/${inbox.cases[0]!.caseId}`)
    expect(adapter.state().focused).toEqual({ kind: 'case', id: inbox.cases[0]!.caseId })
    adapter.recordRoute('/staff')
    expect(adapter.state().focused).toBeUndefined()

    // Same-path navigation suppresses redundant router push
    adapter.handleUiAction({ type: 'switch_tab', tab: 'questions' })
    expect(target.navigate).not.toHaveBeenCalled()

    // Reset wipes pending, focus, filter, and history (sign-out hygiene)
    adapter.handleUiAction({ type: 'filter_team', team: 'finance' })
    adapter.reset()
    expect(adapter.state()).toEqual({
      pendingActionId: undefined,
      focused: undefined,
      teamFilter: 'all',
      recentItemKeys: [],
    })
  })
})

describe('StaffVoiceNavClient wired to createBackofficeAdapter (fake fetch, no network)', () => {
  const inbox = makeInbox()
  const caseId = inbox.cases[0]!.caseId
  const FIXED_NOW = Date.parse('2026-11-28T11:00:00Z')
  const EXPIRES_AT = '2026-11-28T11:00:45Z'

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }

  it('keeps staged changes on the current route until confirmed or cancelled, then allows navigation', async () => {
    const queue: Response[] = [
      // 1. stage_confirmation
      jsonResponse({
        kind: 'stage_confirmation',
        transcript: 'take over loft 31',
        pendingActionId: 'act-live-1',
        expiresAt: EXPIRES_AT,
        summary: 'Take over case Loft 31',
        effectPreview: { actionLabel: 'Take over case', affectedCases: 1 },
        requiresTapOnly: false,
        requiresSecondFactor: false,
        telemetry: TELEMETRY,
      } satisfies VoiceNavResponse),
      // 2. stray ui_action while pending confirmation is still open
      jsonResponse({
        kind: 'ui_action',
        transcript: 'open tickets',
        action: { type: 'switch_tab', tab: 'tickets' },
        telemetry: TELEMETRY,
      } satisfies VoiceNavResponse),
      // 3. confirm pending
      jsonResponse({
        ok: true,
        pendingActionId: 'act-live-1',
        status: 'committed',
        summary: 'Taken over Loft 31',
        committedEventTypes: ['case.taken_over'],
      } satisfies ConfirmPendingResponse),
      // 4. navigation after confirm
      jsonResponse({
        kind: 'ui_action',
        transcript: 'open loft 31',
        action: { type: 'focus_item', itemKind: 'case', id: caseId, key: `c:${caseId}` },
        telemetry: TELEMETRY,
      } satisfies VoiceNavResponse),
    ]

    const fakeFetch: typeof fetch = vi.fn(async () => {
      const next = queue.shift()
      if (!next) throw new Error('Unexpected fetch call')
      return next
    })

    const target = makeTarget()
    const adapter = createBackofficeAdapter({
      getInbox: () => inbox,
      getDemo: () => null,
      target,
    })

    const client = new StaffVoiceNavClient(
      {
        onStateChange: (s) => adapter.syncVoiceState(s),
        onUiAction: (action) => {
          adapter.handleUiAction(action)
        },
        onMutated: () => {
          target.onRefresh?.()
        },
      },
      { fetch: fakeFetch, now: () => FIXED_NOW },
    )

    try {
      await client.submitText('take over loft 31', adapter.buildUiContext('/staff', 'en'))
      expect(target.navigate).not.toHaveBeenCalled()
      expect(adapter.state().pendingActionId).toBe('act-live-1')

      // While pending, ui_action must NOT navigate away
      await client.submitText('open tickets', adapter.buildUiContext('/staff', 'en'))
      expect(target.navigate).not.toHaveBeenCalled()

      // Confirm unlocks navigation and refreshes
      await client.confirmPending()
      expect(target.onRefresh).toHaveBeenCalledTimes(1)
      expect(adapter.state().pendingActionId).toBeUndefined()

      // Now focusing a case navigates cleanly
      await client.submitText('open loft 31', adapter.buildUiContext('/staff', 'en'))
      expect(target.navigate).toHaveBeenCalledTimes(1)
      expect(target.navigate).toHaveBeenCalledWith(`/staff/case/${caseId}`)
    } finally {
      client.dispose()
    }
  })

  it('unlocks navigation via StaffVoiceNavClient.cancelPending without navigating on cancel', async () => {
    const queue: Response[] = [
      jsonResponse({
        kind: 'stage_confirmation',
        transcript: 'approve 40',
        pendingActionId: 'act-cancel-1',
        expiresAt: EXPIRES_AT,
        summary: 'Approve €40',
        effectPreview: { actionLabel: 'Answer back-office question', affectedCases: 1 },
        requiresTapOnly: false,
        requiresSecondFactor: false,
        telemetry: TELEMETRY,
      } satisfies VoiceNavResponse),
      // cancel POST /confirm
      jsonResponse({
        ok: true,
        pendingActionId: 'act-cancel-1',
        status: 'cancelled',
        summary: 'Approve €40',
        committedEventTypes: [],
      } satisfies ConfirmPendingResponse),
      // post-cancel navigation
      jsonResponse({
        kind: 'ui_action',
        transcript: 'show tickets',
        action: { type: 'switch_tab', tab: 'tickets' },
        telemetry: TELEMETRY,
      } satisfies VoiceNavResponse),
    ]

    const fakeFetch: typeof fetch = vi.fn(async () => queue.shift()!)
    const target = makeTarget()
    const adapter = createBackofficeAdapter({
      getInbox: () => inbox,
      getDemo: () => null,
      target,
    })

    const client = new StaffVoiceNavClient(
      {
        onStateChange: (s) => adapter.syncVoiceState(s),
        onUiAction: (action) => {
          adapter.handleUiAction(action)
        },
      },
      { fetch: fakeFetch, now: () => FIXED_NOW },
    )

    try {
      await client.submitText('approve 40', adapter.buildUiContext('/staff', 'en'))
      expect(adapter.state().pendingActionId).toBe('act-cancel-1')
      expect(target.navigate).not.toHaveBeenCalled()

      await client.cancelPending()
      expect(adapter.state().pendingActionId).toBeUndefined()
      expect(target.navigate).not.toHaveBeenCalled()

      await client.submitText('show tickets', adapter.buildUiContext('/staff', 'en'))
      expect(target.navigate).toHaveBeenCalledWith('/staff/tickets')
    } finally {
      client.dispose()
    }
  })
})
