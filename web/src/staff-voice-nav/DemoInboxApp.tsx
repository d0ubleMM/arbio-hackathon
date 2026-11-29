import { useCallback, useEffect, useRef, useState } from 'react'
import { StaffVoiceBar } from './StaffVoiceBar'
import { pushRecentItemKey } from './backoffice/adapter'
import type { InboxTab, NavItemKind, StaffUiContext, TeamFilter, UiNavAction } from './client'
import './demoInbox.css'

interface RankedItem {
  key: string
  kind: NavItemKind
  id: string
  tier: number
  urgencyLabel: string
  team?: string
  caseIds: string[]
  title: string
  subtitle: string
  waitingGuests: number
}

interface QuestionItem {
  questionId: string
  kind: string
  team: string
  urgency: string
  text: string
  why: string
  context: string[]
  proposal?: { answer: string; basis: string }
  options?: string[]
  amount?: { amountMinor: number; currency: 'EUR' }
  waitingGuests: number
  caseIds: string[]
  scopeLabel: string
}

interface CaseDetail {
  caseId: string
  unitLabel: string
  buildingName: string
  category: string | null
  status: string
  handledBy: 'assistant' | 'team'
  signals: string[]
  summary: string[]
  transcript: { id: string; from: string; text: string; at: string }[]
  notes: { at: string; text: string }[]
}

interface DemoPayload {
  ranked: RankedItem[]
  snapshot: {
    inbox: {
      questions: QuestionItem[]
      cases: { caseId: string; unitLabel: string; buildingName: string; status: string; handledBy: string; headline: string; signals: string[] }[]
      issues: { issueKey: string; kind: string; priority: string; summary: string; unitLabel?: string; buildingName?: string }[]
      tickets: { ticketId: string; title: string; team: string; priority: string; status: string; nextStep: string; scopeLabel: string }[]
      notices: { id: string; kind: string; text: string }[]
      ruleProposals: { ruleProposalId: string; text: string; basedOnCount: number }[]
      counts: { openCases: number; waitingGuests: number; openTickets: number; questionsOpen: number }
    }
    caseDetails: Record<string, CaseDetail>
    recentEvents: { seq: number; at: string; type: string; summary: string }[]
  }
}

const TABS: InboxTab[] = ['questions', 'cases', 'issues', 'tickets', 'notices', 'rules']
const TEAMS: TeamFilter[] = [
  'all',
  'guest_experience',
  'local_ops',
  'finance',
  'maintenance',
  'cleaning',
  'guest_comms',
  'central_ops',
]

const KIND_TO_TAB: Record<NavItemKind, InboxTab> = {
  question: 'questions',
  case: 'cases',
  issue: 'issues',
  ticket: 'tickets',
  notice: 'notices',
  rule: 'rules',
}

export interface DemoInboxAppProps {
  language: string
  localSttAvailable: boolean
  decisionMode: string
}

export function DemoInboxApp({ language, localSttAvailable, decisionMode }: DemoInboxAppProps) {
  const [activeTab, setActiveTab] = useState<InboxTab>('questions')
  const [teamFilter, setTeamFilter] = useState<TeamFilter>('all')
  const [focused, setFocused] = useState<{ kind: NavItemKind; id: string } | undefined>({
    kind: 'question',
    id: 'Q-BOILER',
  })
  const [recentKeys, setRecentKeys] = useState<string[]>(['q:Q-BOILER'])
  const [data, setData] = useState<DemoPayload | null>(null)
  const [briefBanner, setBriefBanner] = useState<string>('')
  const [sessionLost, setSessionLost] = useState(false)
  const [resetVersion, setResetVersion] = useState(0)
  const pending = useRef(false)
  const activeLoad = useRef<AbortController | null>(null)

  const expireSession = useCallback(() => {
    activeLoad.current?.abort()
    setData(null)
    setFocused(undefined)
    setRecentKeys([])
    setBriefBanner('')
    setSessionLost(true)
  }, [])

  const refresh = useCallback(async (team: TeamFilter) => {
    activeLoad.current?.abort()
    const abort = new AbortController()
    activeLoad.current = abort
    try {
      const res = await fetch(`/api/staff/voice-nav/demo-state?team=${encodeURIComponent(team)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: abort.signal,
      })
      if (abort.signal.aborted) return
      if (res.status === 401 || res.status === 403) expireSession()
      else if (res.ok) {
        const snapshot = (await res.json()) as DemoPayload
        if (!abort.signal.aborted) setData(snapshot)
      }
    } catch {
      // Keep the last fixture view when an update fails.
    }
  }, [expireSession])

  useEffect(() => {
    void refresh(teamFilter)
    return () => activeLoad.current?.abort()
  }, [refresh, teamFilter])

  const focusItem = useCallback((kind: NavItemKind, id: string, back = false) => {
    setFocused({ kind, id })
    setActiveTab(KIND_TO_TAB[kind])
    const key = `${kind[0]}:${id}`
    setRecentKeys((prev) => pushRecentItemKey(prev, key, back))
  }, [])

  const handleUiAction = useCallback((action: UiNavAction) => {
    if (pending.current && action.type !== 'read_brief') return
    if (action.type === 'focus_item') {
      focusItem(action.itemKind, action.id, action.history === 'back')
      setBriefBanner('')
    } else if (action.type === 'switch_tab') {
      setActiveTab(action.tab)
    } else if (action.type === 'filter_team') {
      setTeamFilter(action.team)
    } else if (action.type === 'close_detail') {
      setFocused(undefined)
    } else if (action.type === 'read_brief') {
      setBriefBanner(action.text)
    }
  }, [focusItem])

  const handleReset = async () => {
    const response = await fetch('/api/staff/voice-nav/demo-reset', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-requested-with': 'backoffice' },
    })
    if (response.status === 401 || response.status === 403) expireSession()
    if (!response.ok) return
    pending.current = false
    setResetVersion((version) => version + 1)
    setFocused({ kind: 'question', id: 'Q-BOILER' })
    setRecentKeys(['q:Q-BOILER'])
    setActiveTab('questions')
    setTeamFilter('all')
    setBriefBanner('')
    await refresh('all')
  }

  const uiContext: StaffUiContext = {
    activeTab,
    teamFilter,
    focused,
    recentItemKeys: recentKeys,
    language,
  }

  const inbox = data?.snapshot.inbox
  const focusedQuestion = focused?.kind === 'question'
    ? inbox?.questions.find((q) => q.questionId === focused.id)
    : undefined
  const focusedCase = focused?.kind === 'case'
    ? data?.snapshot.caseDetails[focused.id]
    : focusedQuestion?.caseIds[0]
      ? data?.snapshot.caseDetails[focusedQuestion.caseIds[0]]
      : undefined
  const focusedRule = focused?.kind === 'rule'
    ? inbox?.ruleProposals.find((r) => r.ruleProposalId === focused.id)
    : undefined

  if (sessionLost) return <main role="status">The demo session has expired.</main>

  return (
    <div className="vn-demo-shell">
      <header className="vn-demo-header">
        <div>
          <h1>Arbio Back-Office · Jev-Style Voice Navigator</h1>
          <p className="vn-demo-sub">
            Engine: <code>{decisionMode}</code> · Zero-output-token parallel routing + deterministic priority tiers
          </p>
        </div>
        <div className="vn-demo-controls">
          {inbox && (
            <div className="vn-demo-kpis">
              <span><strong>{inbox.counts.waitingGuests}</strong> waiting guests</span>
              <span><strong>{inbox.counts.questionsOpen}</strong> decisions</span>
              <span><strong>{inbox.counts.openCases}</strong> open cases</span>
            </div>
          )}
          <select
            value={teamFilter}
            onChange={(e) => setTeamFilter(e.currentTarget.value as TeamFilter)}
            aria-label="Team filter"
          >
            {TEAMS.map((t) => (
              <option key={t} value={t}>Team: {t}</option>
            ))}
          </select>
          <button type="button" className="vn-demo-reset" onClick={() => void handleReset()}>
            Reset Demo
          </button>
        </div>
      </header>

      <div className="vn-demo-hints">
        <span>{localSttAvailable ? 'Try saying / typing:' : 'Try typing (or enable demo browser voice):'}</span>
        <code>Next urgent</code>
        <code>Accept proposal and remember for this building</code>
        <code>Yes</code>
        <code>Open Studio 02</code>
        <code>Pick option 1</code>
        <code>Open Unit 4B</code>
        <code>Tell them the plumber arrives at 4 PM and hand it back to the agent</code>
      </div>

      {briefBanner && <div className="vn-demo-brief">{briefBanner}</div>}

      <main className="vn-demo-grid">
        <section className="vn-demo-queue" aria-label="Sorted priority queue">
          <div className="vn-demo-tabs" role="tablist">
            {TABS.map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={activeTab === tab}
                className={activeTab === tab ? 'is-active' : ''}
                onClick={() => setActiveTab(tab)}
              >
                {tab}
              </button>
            ))}
          </div>

          <ul className="vn-demo-list">
            {(data?.ranked ?? []).map((item) => {
              const isSelected = focused?.kind === item.kind && focused.id === item.id
              return (
                <li key={item.key}>
                  <button
                    type="button"
                    className={`vn-demo-item ${isSelected ? 'is-focused' : ''}`}
                    onClick={() => focusItem(item.kind, item.id)}
                  >
                    <div className="vn-demo-item-top">
                      <span className={`vn-tier vn-tier-${item.tier}`}>P{item.tier} · {item.kind}</span>
                      <span className="vn-id">{item.id}</span>
                    </div>
                    <div className="vn-demo-item-title">{item.title}</div>
                    <div className="vn-demo-item-sub">{item.subtitle}</div>
                  </button>
                </li>
              )
            })}
          </ul>
        </section>

        <section className="vn-demo-detail" aria-label="Active item and agent conversation">
          {focusedQuestion && (
            <div className="vn-card">
              <div className="vn-card-head">
                <span className="vn-badge">{focusedQuestion.kind} · {focusedQuestion.team}</span>
                <span className="vn-badge vn-badge-urgent">{focusedQuestion.waitingGuests} waiting guest(s)</span>
              </div>
              <h2>{focusedQuestion.text}</h2>
              <p className="vn-muted">{focusedQuestion.why}</p>
              {focusedQuestion.proposal && (
                <div className="vn-proposal">
                  <strong>Agent Proposal:</strong> {focusedQuestion.proposal.answer}{' '}
                  <em>({focusedQuestion.proposal.basis})</em>
                </div>
              )}
              {focusedQuestion.options && (
                <ol className="vn-options">
                  {focusedQuestion.options.map((opt, idx) => (
                    <li key={opt}><strong>Option {idx + 1}:</strong> {opt}</li>
                  ))}
                </ol>
              )}
              <ul className="vn-context-list">
                {focusedQuestion.context.map((line) => <li key={line}>{line}</li>)}
              </ul>
            </div>
          )}

          {focusedRule && (
            <div className="vn-card">
              <span className="vn-badge">Rule Proposal ({focusedRule.basedOnCount} precedents)</span>
              <h2>{focusedRule.text}</h2>
              <p className="vn-muted">Say “Approve rule” to let the agent decide this autonomously from now on.</p>
            </div>
          )}

          {focusedCase && (
            <div className="vn-card">
              <div className="vn-card-head">
                <h2>{focusedCase.unitLabel} · {focusedCase.buildingName}</h2>
                <span className={`vn-owner vn-owner-${focusedCase.handledBy}`}>
                  Handled by: {focusedCase.handledBy} ({focusedCase.status})
                </span>
              </div>
              <ul className="vn-context-list">
                {focusedCase.summary.map((s) => <li key={s}>{s}</li>)}
              </ul>
              <div className="vn-transcript">
                {focusedCase.transcript.map((m) => (
                  <div key={m.id} className={`vn-msg vn-msg-${m.from}`}>
                    <small>{m.from}</small>
                    <p>{m.text}</p>
                  </div>
                ))}
              </div>
              {focusedCase.notes.length > 0 && (
                <div className="vn-notes">
                  <strong>Agent Steering Notes:</strong>
                  <ul>
                    {focusedCase.notes.map((n, i) => <li key={i}>{n.text}</li>)}
                  </ul>
                </div>
              )}
            </div>
          )}

          {!focusedQuestion && !focusedCase && !focusedRule && (
            <div className="vn-card">
              <p className="vn-muted">Select an item or say “Next urgent” to jump to the top priority call.</p>
            </div>
          )}

          <div className="vn-card vn-events">
            <h3>Live Engine Event Feed</h3>
            <ul>
              {(data?.snapshot.recentEvents ?? []).map((ev) => (
                <li key={ev.seq}>
                  <code>#{ev.seq} {ev.type}</code> — {ev.summary}
                </li>
              ))}
            </ul>
          </div>
        </section>
      </main>

      <StaffVoiceBar
        key={resetVersion}
        uiContext={uiContext}
        localSttAvailable={localSttAvailable}
        onUiAction={handleUiAction}
        onStateChange={(state) => { pending.current = state.pending !== undefined }}
        onSessionLost={expireSession}
        onMutated={() => void refresh(teamFilter)}
      />
    </div>
  )
}
