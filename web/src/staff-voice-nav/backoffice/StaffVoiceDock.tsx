import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import type { StaffInboxView } from '@core/contracts'
import { useI18n } from '../../app/i18n'
import { StaffVoiceBar } from '../StaffVoiceBar'
import type { StaffVoiceState, TeamFilter, UiNavAction } from '../client'
import { createBackofficeAdapter, type BackofficeEffect } from './adapter'
import './staffVoiceDock.css'

export interface StaffVoiceDockProps {
  inbox: StaffInboxView | undefined
  selectedQuestionId: string | null
  team: TeamFilter
  manualSelection?: { questionId: string | null }
  onSelectQuestion: (questionId: string | null) => void
  onFilterTeam: (team: TeamFilter) => void
  onMutated: (eventTypes: string[]) => void
  onPendingChange: (pending: boolean) => void
  onSessionLost: (status: 401 | 403) => void
}

type Anchor = Extract<BackofficeEffect, { kind: 'navigate' }>

export function StaffVoiceDock(props: StaffVoiceDockProps) {
  const { pathname, search, key } = useLocation()
  const navigate = useNavigate()
  const { lang } = useI18n()
  const [capabilities, setCapabilities] = useState<{ localSttAvailable: boolean; commandsAvailable: boolean }>()
  const [anchor, setAnchor] = useState<{ effect: Anchor; origin: string } | null>(null)
  const [, setVersion] = useState(0)
  const current = useRef({ props, pathname, search, key, navigate })
  current.current = { props, pathname, search, key, navigate }
  const [adapter] = useState(() => createBackofficeAdapter({
    getInbox: () => current.current.props.inbox,
    getDemo: () => null,
    getCurrentPath: () => current.current.pathname + current.current.search,
    target: {
      navigate: (to) => { void current.current.navigate(to) },
      onSelectQuestion: (id) => current.current.props.onSelectQuestion(id),
      onTeamFilterChange: (team) => current.current.props.onFilterTeam(team),
    },
  }))

  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch('/api/staff/voice-nav/capabilities', {
          credentials: 'same-origin',
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (response.status === 401 || response.status === 403) {
          current.current.props.onSessionLost(response.status)
        } else if (response.ok) {
          const body: { localSttAvailable?: boolean; commandsAvailable?: boolean } = await response.json()
          if (!controller.signal.aborted) {
            setCapabilities({
              localSttAvailable: body.localSttAvailable === true,
              commandsAvailable: body.commandsAvailable !== false,
            })
          }
        }
      } catch {
        // Keep the dock hidden when the feature cannot be checked.
      }
    })()
    return () => controller.abort()
  }, [])

  useLayoutEffect(() => {
    adapter.recordRoute(pathname + search)
    setVersion((version) => version + 1)
  }, [adapter, pathname, search, props.inbox])

  useLayoutEffect(() => {
    if (!props.manualSelection) return
    adapter.recordQueueSelection(props.manualSelection.questionId)
    setAnchor(null)
    setVersion((version) => version + 1)
  }, [adapter, props.manualSelection])

  useEffect(() => {
    if (!anchor) return
    if (anchor.effect.to !== pathname + search) {
      if (key !== anchor.origin) setAnchor(null)
      return
    }
    const { focus, sectionId } = anchor.effect
    const selector = focus && focus.kind !== 'case' ? `[data-${focus.kind}="${CSS.escape(focus.id)}"]` : undefined
    if (!selector && !sectionId) return
    let target: HTMLElement | null = null
    const find = () => {
      target = selector ? document.querySelector<HTMLElement>(selector) : document.getElementById(sectionId!)
      if (!target) return false
      const group = target.closest('details')
      if (group) group.open = true
      if (selector) target.dataset.voiceFocus = 'true'
      target.scrollIntoView({ block: 'nearest' })
      return true
    }
    const observer = new MutationObserver(() => {
      if (find()) observer.disconnect()
    })
    if (!find()) observer.observe(document.querySelector('.staff') ?? document.body, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      if (target) delete target.dataset.voiceFocus
    }
  }, [anchor, pathname, search, key])

  const onUiAction = useCallback((action: UiNavAction) => {
    const effect = adapter.handleUiAction(action)
    if (effect.kind !== 'navigate') return
    setAnchor({ effect, origin: current.current.key })
    setVersion((version) => version + 1)
  }, [adapter])

  const onStateChange = useCallback((state: StaffVoiceState) => {
    const previous = adapter.state().pendingActionId
    adapter.syncVoiceState(state)
    const pending = state.pending !== undefined
    if (Boolean(previous) !== pending) current.current.props.onPendingChange(pending)
    if (previous !== state.pending?.pendingActionId) setVersion((version) => version + 1)
  }, [adapter])

  if (!capabilities?.commandsAvailable) return null

  return (
    <div className="staff-voice-dock" data-testid="staff-voice-dock">
      <StaffVoiceBar
        uiContext={adapter.buildUiContext(pathname + search, lang, props.team, props.selectedQuestionId)}
        localSttAvailable={capabilities.localSttAvailable}
        onStateChange={onStateChange}
        onUiAction={onUiAction}
        onMutated={props.onMutated}
        onSessionLost={props.onSessionLost}
      />
    </div>
  )
}
