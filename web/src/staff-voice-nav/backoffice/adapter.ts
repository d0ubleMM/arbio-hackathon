import type { StaffInboxView } from '@core/contracts'
import { demoStaffLink } from '../../fixtures'
import type {
  ConfirmPendingResponse,
  InboxTab,
  NavItemKind,
  StaffUiContext,
  StaffVoiceState,
  TeamFilter,
  UiNavAction,
  VoiceNavResponse,
} from '../index'

const KIND_PREFIX: Record<NavItemKind, string> = {
  question: 'q',
  case: 'c',
  issue: 'i',
  ticket: 't',
  notice: 'n',
  rule: 'r',
}

const VALID_TEAM_FILTERS: ReadonlySet<string> = new Set<TeamFilter>([
  'all',
  'maintenance',
  'cleaning',
  'local_ops',
  'guest_comms',
  'guest_experience',
  'central_ops',
  'finance',
])

const MAX_VISIBLE_IDS = 60
const MAX_RECENT_KEYS = 20

export interface FocusedBackofficeItem {
  kind: NavItemKind
  id: string
}

export interface BackofficeRouteInfo {
  activeTab: InboxTab
  caseId?: string
  ticketId?: string
  questionId?: string
}

export interface BackofficeContextSnapshot {
  pathname: string
  demo: string | null
  inbox: StaffInboxView | undefined
  language: string
  teamFilter?: TeamFilter
  activeTab?: InboxTab
  focused?: FocusedBackofficeItem
  recentItemKeys?: readonly string[]
  pendingActionId?: string
}

export interface BackofficePlanContext {
  inbox: StaffInboxView | undefined
  demo: string | null
  hasPendingConfirmation?: boolean
}

export type BackofficeEffect =
  | {
      kind: 'navigate'
      to: string
      tab: InboxTab
      focus?: FocusedBackofficeItem
      clearFocus?: boolean
      teamFilter?: TeamFilter
      sectionId?: string
      history?: 'back'
    }
  | {
      kind: 'brief'
      text: string
      focus?: FocusedBackofficeItem
    }
  | {
      kind: 'staged'
      pendingActionId: string
      summary: string
      requiresTapOnly: boolean
      requiresSecondFactor: boolean
    }
  | {
      kind: 'committed'
      pendingActionId: string
      summary: string
      committedEventTypes: string[]
      refresh: true
    }
  | {
      kind: 'disambiguate'
      prompt: string
      candidateCount: number
    }
  | {
      kind: 'noop'
      reason:
        | 'pending_confirmation'
        | 'unknown_id'
        | 'unknown_tab'
        | 'unknown_team'
        | 'inbox_not_loaded'
        | 'response_noop'
      message?: string
    }

export interface BackofficeDispatchTarget {
  navigate: (to: string) => void
  onFocusChange?: (focus: FocusedBackofficeItem | undefined) => void
  onTeamFilterChange?: (team: TeamFilter) => void
  onSelectQuestion?: (questionId: string | null) => void
  onBrief?: (text: string) => void
  onRefresh?: () => void
}

export interface BackofficeAdapterState {
  readonly pendingActionId?: string
  readonly focused?: FocusedBackofficeItem
  readonly teamFilter: TeamFilter
  readonly recentItemKeys: readonly string[]
}

export interface BackofficeAdapterDeps {
  getInbox: () => StaffInboxView | undefined
  getDemo: () => string | null
  getCurrentPath?: () => string
  target: BackofficeDispatchTarget
  initialState?: Partial<BackofficeAdapterState>
}

export function toItemKey(kind: NavItemKind, id: string): string {
  return `${KIND_PREFIX[kind]}:${id}`
}

/** Matches StaffShell.staffHref for example links. */
export function staffBackofficePath(path: string, demo: string | null): string {
  return demo ? demoStaffLink(path) : path
}

function itemPath(path: string, demo: string | null, key: string, value: string): string {
  const [pathname, search] = staffBackofficePath(path, demo).split('?')
  const params = new URLSearchParams(search)
  params.set(key, value)
  return pathname + '?' + params
}

/** Maps the workspace URL to the current tab and open record. */
export function parseBackofficeRoute(pathname: string): BackofficeRouteInfo {
  const [path, search] = pathname.split('?')
  const clean = path!.replace(/\/+$/, '') || '/'
  const caseMatch = /^\/staff\/case\/([^/]+)$/.exec(clean)
  if (caseMatch) {
    let decoded: string
    try {
      decoded = decodeURIComponent(caseMatch[1]!)
    } catch {
      decoded = caseMatch[1]!
    }
    if (decoded.trim().length > 0) {
      return { activeTab: 'cases', caseId: decoded }
    }
  }
  if (clean === '/staff/tickets') {
    const params = new URLSearchParams(search)
    const ticketId = params.get('ticket')
    if (ticketId) return { activeTab: 'tickets', ticketId }
    return { activeTab: params.get('view') === 'cases' ? 'cases' : 'tickets' }
  }
  if (clean === '/staff') {
    const questionId = new URLSearchParams(search).get('question')
    if (questionId) return { activeTab: 'questions', questionId }
  }
  if (clean === '/staff/knowledge') return { activeTab: 'rules' }
  return { activeTab: 'questions' }
}

/** Validates that a navigator target id refers to an active item in the loaded StaffInboxView. */
export function itemExistsInInbox(
  inbox: StaffInboxView | undefined,
  itemKind: NavItemKind,
  id: string,
): boolean {
  if (!inbox || id.trim().length === 0) return false
  switch (itemKind) {
    case 'case':
      return inbox.cases.some((c) => c.caseId === id && c.status !== 'resolved')
    case 'question':
      return inbox.questions.some((q) => q.questionId === id)
    case 'ticket':
      return inbox.tickets.some((t) => t.ticketId === id && t.status !== 'closed')
    case 'issue':
      return inbox.issues.some((i) => i.issueKey === id && i.status === 'open')
    case 'notice':
      return inbox.notices.some((n) => n.id === id)
    case 'rule':
      return inbox.ruleProposals.some((r) => r.ruleProposalId === id)
    default:
      return false
  }
}

/** Builds StaffUiContext for /api/staff/voice-nav/command from real back-office route + inbox state. */
export function buildBackofficeUiContext(snapshot: BackofficeContextSnapshot): StaffUiContext {
  const route = parseBackofficeRoute(snapshot.pathname)
  const tab = compatibleTab(snapshot.pathname, snapshot.activeTab) ? snapshot.activeTab! : route.activeTab

  let focused: FocusedBackofficeItem | undefined
  // Keep the routed record even when the inbox snapshot is missing it. The server can then reject stale focus.
  if (route.caseId !== undefined) {
    focused = { kind: 'case', id: route.caseId }
  } else if (route.ticketId) {
    focused = { kind: 'ticket', id: route.ticketId }
  } else if (route.questionId) {
    focused = { kind: 'question', id: route.questionId }
  } else if (snapshot.focused && compatibleFocus(snapshot.pathname, snapshot.focused) && itemExistsInInbox(snapshot.inbox, snapshot.focused.kind, snapshot.focused.id)) {
    focused = snapshot.focused
  }

  const visibleIds: StaffUiContext['visibleIds'] = snapshot.inbox
    ? {
        questions: snapshot.inbox.questions
          .filter((q) => !snapshot.teamFilter || snapshot.teamFilter === 'all' || q.team === snapshot.teamFilter)
          .slice(0, MAX_VISIBLE_IDS).map((q) => q.questionId),
        cases: snapshot.inbox.cases
          .filter((c) => c.status !== 'resolved')
          .slice(0, MAX_VISIBLE_IDS)
          .map((c) => c.caseId),
        issues: snapshot.inbox.issues
          .filter((i) => i.status === 'open')
          .slice(0, MAX_VISIBLE_IDS)
          .map((i) => i.issueKey),
        tickets: snapshot.inbox.tickets
          .filter((t) => t.status !== 'closed')
          .slice(0, MAX_VISIBLE_IDS)
          .map((t) => t.ticketId),
        notices: snapshot.inbox.notices.slice(0, MAX_VISIBLE_IDS).map((n) => n.id),
        rules: snapshot.inbox.ruleProposals.slice(0, MAX_VISIBLE_IDS).map((r) => r.ruleProposalId),
      }
    : undefined

  const recentItemKeys =
    snapshot.recentItemKeys && snapshot.recentItemKeys.length > 0
      ? snapshot.recentItemKeys.slice(-MAX_RECENT_KEYS)
      : undefined

  return {
    activeTab: tab,
    ...(snapshot.teamFilter ? { teamFilter: snapshot.teamFilter } : {}),
    ...(focused ? { focused } : {}),
    ...(recentItemKeys ? { recentItemKeys } : {}),
    ...(visibleIds ? { visibleIds } : {}),
    ...(snapshot.pendingActionId ? { pendingActionId: snapshot.pendingActionId } : {}),
    language: snapshot.language || 'de',
  }
}

/**
 * Pure mapping from a read-only UiNavAction to a back-office navigation/state effect.
 * - Unknown IDs never navigate.
 * - While a staged confirmation is pending, route-changing actions never navigate away.
 * - read_brief stays on the current route so audio/brief feedback is never torn down by remounting StaffShell.
 */
export function planUiNavAction(action: UiNavAction, ctx: BackofficePlanContext): BackofficeEffect {
  if (action.type === 'read_brief') {
    const validFocus =
      action.itemKind && action.id && itemExistsInInbox(ctx.inbox, action.itemKind, action.id)
        ? { kind: action.itemKind, id: action.id }
        : undefined
    return {
      kind: 'brief',
      text: action.text,
      ...(validFocus ? { focus: validFocus } : {}),
    }
  }

  if (ctx.hasPendingConfirmation) {
    return { kind: 'noop', reason: 'pending_confirmation' }
  }

  switch (action.type) {
    case 'focus_item': {
      if (!ctx.inbox) {
        return { kind: 'noop', reason: 'inbox_not_loaded' }
      }
      if (!itemExistsInInbox(ctx.inbox, action.itemKind, action.id)) {
        return { kind: 'noop', reason: 'unknown_id' }
      }
      const focus: FocusedBackofficeItem = { kind: action.itemKind, id: action.id }
      switch (action.itemKind) {
        case 'case':
          return {
            kind: 'navigate',
            to: staffBackofficePath(`/staff/case/${encodeURIComponent(action.id)}`, ctx.demo),
            tab: 'cases',
            focus,
            history: action.history,
          }
        case 'question':
          return {
            kind: 'navigate',
            to: itemPath('/staff', ctx.demo, 'question', action.id),
            tab: 'questions',
            focus,
            history: action.history,
          }
        case 'ticket':
          return {
            kind: 'navigate',
            to: itemPath('/staff/tickets', ctx.demo, 'ticket', action.id),
            tab: 'tickets',
            focus,
            history: action.history,
          }
        case 'issue':
          return {
            kind: 'navigate',
            to: staffBackofficePath('/staff', ctx.demo),
            tab: 'issues',
            focus,
            history: action.history,
            sectionId: 'issues-title',
          }
        case 'notice':
          return {
            kind: 'navigate',
            to: staffBackofficePath('/staff', ctx.demo),
            tab: 'notices',
            focus,
            history: action.history,
            sectionId: 'notices-title',
          }
        case 'rule':
          return {
            kind: 'navigate',
            to: staffBackofficePath('/staff/knowledge', ctx.demo),
            tab: 'rules',
            focus,
            history: action.history,
            sectionId: 'rules-title',
          }
      }
    }

    case 'switch_tab': {
      switch (action.tab) {
        case 'questions':
          return { kind: 'navigate', to: staffBackofficePath('/staff', ctx.demo), tab: 'questions', clearFocus: true }
        case 'cases':
          return {
            kind: 'navigate',
            to: itemPath('/staff/tickets', ctx.demo, 'view', 'cases'),
            tab: 'cases',
            clearFocus: true,
            sectionId: 'tw-queue-title',
          }
        case 'tickets':
          return { kind: 'navigate', to: staffBackofficePath('/staff/tickets', ctx.demo), tab: 'tickets', clearFocus: true }
        case 'issues':
          return {
            kind: 'navigate',
            to: staffBackofficePath('/staff', ctx.demo),
            tab: 'issues',
            clearFocus: true,
            sectionId: 'issues-title',
          }
        case 'notices':
          return {
            kind: 'navigate',
            to: staffBackofficePath('/staff', ctx.demo),
            tab: 'notices',
            clearFocus: true,
            sectionId: 'notices-title',
          }
        case 'rules':
          return {
            kind: 'navigate',
            to: staffBackofficePath('/staff/knowledge', ctx.demo),
            tab: 'rules',
            clearFocus: true,
            sectionId: 'rules-title',
          }
        default:
          return { kind: 'noop', reason: 'unknown_tab' }
      }
    }

    case 'filter_team': {
      if (!VALID_TEAM_FILTERS.has(action.team)) {
        return { kind: 'noop', reason: 'unknown_team' }
      }
      return {
        kind: 'navigate',
        to: staffBackofficePath('/staff', ctx.demo),
        tab: 'questions',
        teamFilter: action.team,
        clearFocus: true,
      }
    }

    case 'close_detail':
      return {
        kind: 'navigate',
        to: staffBackofficePath('/staff', ctx.demo),
        tab: 'questions',
        clearFocus: true,
      }
  }
}

/**
 * Pure mapping from any VoiceNavResponse kind to a back-office effect.
 * Staged confirmations, disambiguations, commits, and no-ops never navigate away.
 */
export function planNavigatorResponse(
  response: VoiceNavResponse,
  ctx: BackofficePlanContext,
): BackofficeEffect {
  switch (response.kind) {
    case 'ui_action':
      return planUiNavAction(response.action, ctx)

    case 'stage_confirmation':
      return {
        kind: 'staged',
        pendingActionId: response.pendingActionId,
        summary: response.summary,
        requiresTapOnly: response.requiresTapOnly,
        requiresSecondFactor: response.requiresSecondFactor,
      }

    case 'committed':
      return {
        kind: 'committed',
        pendingActionId: response.pendingActionId,
        summary: response.summary,
        committedEventTypes: response.committedEventTypes,
        refresh: true,
      }

    case 'disambiguate':
      return {
        kind: 'disambiguate',
        prompt: response.prompt,
        candidateCount: response.candidates.length,
      }

    case 'no_op':
      return {
        kind: 'noop',
        reason: 'response_noop',
        message: response.message,
      }
  }
}

/** Applies a planned BackofficeEffect to the host back-office callbacks and router. */
export function applyBackofficeEffect(
  effect: BackofficeEffect,
  target: BackofficeDispatchTarget,
  options: { currentPath?: string } = {},
): void {
  switch (effect.kind) {
    case 'navigate': {
      if (effect.clearFocus) {
        target.onFocusChange?.(undefined)
        target.onSelectQuestion?.(null)
      } else if (effect.focus) {
        target.onFocusChange?.(effect.focus)
        if (effect.focus.kind === 'question') {
          target.onSelectQuestion?.(effect.focus.id)
        }
      }
      if (effect.teamFilter !== undefined) {
        target.onTeamFilterChange?.(effect.teamFilter)
      }
      if (options.currentPath === undefined || options.currentPath !== effect.to) {
        target.navigate(effect.to)
      }
      return
    }

    case 'brief': {
      target.onBrief?.(effect.text)
      return
    }

    case 'committed': {
      target.onRefresh?.()
      return
    }

    case 'staged':
    case 'disambiguate':
    case 'noop':
      return
  }
}

/** Records an explicit visit, or pops to the previous item chosen by the server. */
export function pushRecentItemKey(recent: readonly string[], key: string, back = false): string[] {
  const index = recent.lastIndexOf(key)
  if (back && index !== -1) return recent.slice(0, index + 1)
  if (index === recent.length - 1 && index !== -1) return [...recent]
  return [...recent.filter((entry) => entry !== key), key].slice(-MAX_RECENT_KEYS)
}

function compatibleFocus(pathname: string, focus: FocusedBackofficeItem): boolean {
  const path = pathname.split('?')[0]!.replace(/\/+$/, '')
  if (path === '/staff') return ['question', 'issue', 'notice'].includes(focus.kind)
  if (path === '/staff/knowledge') return focus.kind === 'rule'
  return false
}

function compatibleTab(pathname: string, tab?: InboxTab): boolean {
  const path = pathname.split('?')[0]!.replace(/\/+$/, '')
  if (path === '/staff') return tab === 'questions' || tab === 'issues' || tab === 'notices'
  return false
}

/**
 * Stateful binding between Staff Voice Navigator events and the real back office.
 * Keeps pending confirmation lock, focus, team filter, and recent item stack in sync.
 */
export function createBackofficeAdapter(deps: BackofficeAdapterDeps) {
  let pendingActionId: string | undefined = deps.initialState?.pendingActionId
  let focused: FocusedBackofficeItem | undefined = deps.initialState?.focused
  let activeSection: { path: string; tab: InboxTab } | undefined
  let teamFilter: TeamFilter = deps.initialState?.teamFilter ?? 'all'
  let recentItemKeys: string[] = deps.initialState?.recentItemKeys
    ? [...deps.initialState.recentItemKeys].slice(-MAX_RECENT_KEYS)
    : []

  function recordFocus(next: FocusedBackofficeItem | undefined, back = false): void {
    focused = next
    if (next) {
      recentItemKeys = pushRecentItemKey(recentItemKeys, toItemKey(next.kind, next.id), back)
    }
  }

  function applyPlanned(effect: BackofficeEffect): BackofficeEffect {
    if (effect.kind === 'navigate') {
      activeSection = { path: effect.to.split('?')[0]!, tab: effect.tab }
      if (effect.clearFocus) {
        focused = undefined
      } else if (effect.focus) {
        recordFocus(effect.focus, effect.history === 'back')
      }
      if (effect.teamFilter !== undefined) {
        teamFilter = effect.teamFilter
      }
    }

    applyBackofficeEffect(effect, deps.target, {
      currentPath: deps.getCurrentPath?.(),
    })
    return effect
  }

  return {
    state(): BackofficeAdapterState {
      return {
        pendingActionId,
        focused,
        teamFilter,
        recentItemKeys: [...recentItemKeys],
      }
    },

    recordRoute(pathname: string): void {
      const route = parseBackofficeRoute(pathname)
      if (activeSection?.path !== pathname.split('?')[0]!.replace(/\/+$/, '')) activeSection = undefined
      if (route.caseId !== undefined && itemExistsInInbox(deps.getInbox(), 'case', route.caseId)) {
        recordFocus({ kind: 'case', id: route.caseId })
      } else if (route.ticketId !== undefined && itemExistsInInbox(deps.getInbox(), 'ticket', route.ticketId)) {
        recordFocus({ kind: 'ticket', id: route.ticketId })
      } else if (focused && !compatibleFocus(pathname, focused)) {
        focused = undefined
      }
    },

    recordQueueSelection(id: string | null): void {
      activeSection = { path: '/staff', tab: 'questions' }
      recordFocus(id ? { kind: 'question', id } : undefined)
    },

    buildUiContext(pathname: string, language: string, displayedTeam?: TeamFilter, selectedQuestionId?: string | null): StaffUiContext {
      const selected = selectedQuestionId && deps.getInbox()?.questions.find((item) =>
        item.questionId === selectedQuestionId && (!displayedTeam || displayedTeam === 'all' || item.team === displayedTeam))
      const currentFocus = focused?.kind === 'question' && selectedQuestionId !== undefined && focused.id !== selectedQuestionId
        ? undefined
        : focused
      return buildBackofficeUiContext({
        pathname,
        demo: deps.getDemo(),
        inbox: deps.getInbox(),
        language,
        activeTab: activeSection?.path === pathname.split('?')[0]!.replace(/\/+$/, '') ? activeSection.tab : undefined,
        teamFilter: displayedTeam ?? teamFilter,
        focused: currentFocus ?? (selected ? { kind: 'question', id: selected.questionId } : undefined),
        recentItemKeys,
        pendingActionId,
      })
    },

    handleResponse(response: VoiceNavResponse): BackofficeEffect {
      if (response.kind === 'stage_confirmation') {
        pendingActionId = response.pendingActionId
      } else if (response.kind === 'committed') {
        pendingActionId = undefined
      } else if (
        response.kind === 'no_op' &&
        (response.reason === 'cancelled' || response.reason === 'stale_pending')
      ) {
        pendingActionId = undefined
      }

      const effect = planNavigatorResponse(response, {
        inbox: deps.getInbox(),
        demo: deps.getDemo(),
        hasPendingConfirmation: pendingActionId !== undefined,
      })
      return applyPlanned(effect)
    },

    handleUiAction(action: UiNavAction): BackofficeEffect {
      const effect = planUiNavAction(action, {
        inbox: deps.getInbox(),
        demo: deps.getDemo(),
        hasPendingConfirmation: pendingActionId !== undefined,
      })
      return applyPlanned(effect)
    },

    handleConfirmResult(result: ConfirmPendingResponse): void {
      if (result.ok) {
        pendingActionId = undefined
        if (result.status === 'committed') {
          deps.target.onRefresh?.()
        }
        return
      }
      if (result.reason !== 'invalid_passcode' && result.reason !== 'second_factor_required') {
        pendingActionId = undefined
      }
    },

    handleCancel(): void {
      pendingActionId = undefined
    },

    syncVoiceState(voiceState: StaffVoiceState): void {
      pendingActionId = voiceState.pending?.pendingActionId
    },

    reset(): void {
      pendingActionId = undefined
      focused = undefined
      activeSection = undefined
      teamFilter = 'all'
      recentItemKeys = []
    },
  }
}

export type BackofficeAdapter = ReturnType<typeof createBackofficeAdapter>
