import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import type { OkResponse, QuestionCard, StaffAnswerDraft, StaffAnswerRequest, StaffInterpretRequest, Team } from '@core/contracts'
import { api, contactCallRequest, type ApiResult } from '../api/client'
import { isSessionLost } from '../api/scope'
import { NowProvider, useNow } from '../app/context'
import { formatTime } from '../app/format'
import { IconArrowLeft, IconChevron, IconSpark } from '../app/icons'
import { errorText, useI18n } from '../app/i18n'
import { CallStrip } from './CallsPage'
import { QuestionDetail } from './components/QuestionDetail'
import { QuestionQueue } from './components/QuestionQueue'
import { RunningPanel } from './components/Running'
import { filterQuestions, QUEUE_TEAMS, sortQuestions } from './logic'
import { StaffMedia, useStaffWorkspace } from './StaffPage'
import { staffHref } from './StaffShell'
import './case-workspace.css'

function typingInField(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && !!target.closest('input, textarea, select, [contenteditable]')
}

/** /staff: question queue, the selected question, and what is running. */
export function InboxPage() {
  const { inbox } = useStaffWorkspace()
  return (
    <NowProvider frozen={inbox.now}>
      <StaffMedia demo={!!inbox.demo}>
        <InboxScreen />
      </StaffMedia>
    </NowProvider>
  )
}

function InboxScreen() {
  const { inbox, team, setTeam, signedOut, voicePending, reportQueueSelection, recordManualSelection } = useStaffWorkspace()
  const { t, lang } = useI18n()
  const now = useNow()
  const [params, setParams] = useSearchParams()
  const urlId = params.get('question')
  // URL replaces may commit after the optimistic answer removes its card.
  const [pendingSelection, setPendingSelection] = useState<{ from: string | null; id: string | null } | null>(null)
  const selectedId = pendingSelection?.from === urlId ? pendingSelection.id : urlId
  const [answering, setAnswering] = useState<QuestionCard | null>(null)
  const [answeredIds, setAnsweredIds] = useState<ReadonlySet<string>>(() => new Set())
  const [handoff, setHandoff] = useState<{ scope: string; call: boolean } | null>(null)
  const selectionRevision = useRef(0)
  const detailPanel = useRef<HTMLDivElement>(null)
  const focusAfterSelection = useRef<'card' | 'detail' | 'list' | 'handoff' | null>(null)
  const mounted = useRef(false)
  const view = inbox.view
  // A delayed inbox snapshot may still contain a question that the server has already accepted.
  const sorted = useMemo(() => sortQuestions((view?.questions ?? []).filter(q => !answeredIds.has(q.questionId))), [view?.questions, answeredIds])
  const counts = useMemo(() => {
    if (!view) return undefined
    const awaitingUpdate = view.questions.length - sorted.length
    return awaitingUpdate ? { ...view.counts, questionsOpen: Math.max(0, view.counts.questionsOpen - awaitingUpdate) } : view.counts
  }, [view, sorted])
  const visible = useMemo(() => filterQuestions(sorted, team), [sorted, team])
  const teamCounts = useMemo(() => Object.fromEntries(QUEUE_TEAMS.map((value) => [value, sorted.filter((q) => q.team === value).length])) as Partial<Record<Team, number>>, [sorted])
  // A stream can remove the submitted card before its HTTP acknowledgement arrives.
  const submittingCard = answering && (team === 'all' || team === answering.team) ? answering : null
  const selected = selectedId
    ? visible.find(q => q.questionId === selectedId) ?? (submittingCard?.questionId === selectedId ? submittingCard : undefined)
    : handoff === null ? submittingCard ?? visible[0] : undefined
  // An explicit selection (including a voice navigation) opens the mobile detail.
  const showHandoff = handoff !== null && !selectedId
  const selectionClosed = !!selectedId && !selected && !sorted.some(question => question.questionId === selectedId)
  const caseHref = (caseId: string) => staffHref(`/staff/case/${encodeURIComponent(caseId)}`, inbox.demo)

  const ticketHref = (id: string) => {
    const [path, search] = staffHref('/staff/tickets', inbox.demo).split('?')
    const params = new URLSearchParams(search)
    params.set('ticket', id)
    return path + '?' + params
  }

  const selectQuestion = (id: string | null) => {
    selectionRevision.current += 1
    recordManualSelection(id)
    setHandoff(null)
    setPendingSelection(urlId === id ? null : { from: urlId, id })
    setParams((current) => {
      const next = new URLSearchParams(current)
      if (id) next.set('question', id)
      else next.delete('question')
      return next
    }, { replace: true, preventScrollReset: true })
  }

  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useLayoutEffect(() => {
    if (pendingSelection && pendingSelection.from !== urlId) setPendingSelection(null)
  }, [urlId, pendingSelection])

  useLayoutEffect(() => {
    reportQueueSelection(selected?.questionId ?? null, counts)
  }, [selected?.questionId, counts, reportQueueSelection])
  useLayoutEffect(() => () => reportQueueSelection(null), [reportQueueSelection])

  useLayoutEffect(() => {
    if (detailPanel.current) detailPanel.current.scrollTop = 0
  }, [selected?.questionId])

  useLayoutEffect(() => {
    if (!view) return
    const intent = focusAfterSelection.current
    if (!intent) return
    focusAfterSelection.current = null
    if (intent === 'handoff') {
      const heading = document.getElementById('inbox-handoff-title')
      heading?.focus({ preventScroll: true })
      heading?.closest('section')?.scrollIntoView({ block: 'nearest' })
    } else if (intent === 'detail' && selected && detailPanel.current?.getClientRects().length) {
      document.getElementById('detail-question')?.focus()
    } else {
      const card = document.querySelector<HTMLElement>('.qcard.is-selected')
      const target = card?.getClientRects().length ? card : document.getElementById('queue-title')
      target?.focus()
    }
  })

  // J and K move through the queue.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (voicePending || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || typingInField(event.target)) return
      const key = event.key.toLowerCase()
      if (key !== 'j' && key !== 'k') return
      if (!visible.length) return
      event.preventDefault()
      const index = visible.findIndex((q) => q.questionId === selected?.questionId)
      const nextIndex = index === -1 && key === 'k' ? visible.length - 1 : index + (key === 'j' ? 1 : -1)
      const next = visible[Math.min(visible.length - 1, Math.max(0, nextIndex))]!
      if (next.questionId === selected?.questionId) return
      const inDetail = detailPanel.current?.contains(event.target as Node)
      focusAfterSelection.current = inDetail ? 'detail' : 'card'
      selectQuestion(next.questionId)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible, selected?.questionId, urlId, voicePending])

  const onInterpret = async (input: StaffInterpretRequest): Promise<ApiResult<StaffAnswerDraft>> => {
    if (!selected || inbox.demo) return { ok: false, error: { status: 0, code: 'invalid_request', message: '' } }
    const result = await api.staffQuestionInterpret(selected.questionId, input)
    if (!result.ok && isSessionLost(result.error)) signedOut()
    return result
  }

  const onRequestQuote = async (): Promise<ApiResult<OkResponse>> => {
    if (!selected || inbox.demo) return { ok: false, error: { status: 0, code: 'invalid_request', message: '' } }
    const result = await api.staffQuestionRequestQuote(selected.questionId)
    if (!result.ok && isSessionLost(result.error)) signedOut()
    if ((result.ok && result.data?.ok === true) || (!result.ok && result.error.status === 409)) inbox.reload()
    return result
  }

  const complete = async (send: (id: string) => Promise<ApiResult<OkResponse>>): Promise<ApiResult<OkResponse>> => {
    if (!selected || inbox.demo) return { ok: false, error: { status: 0, code: 'invalid_request', message: '' } }
    const id = selected.questionId
    const revision = selectionRevision.current
    const locationAtSubmit = new URL(window.location.href)
    setAnswering(selected)
    const result = await send(id)
    if (!result.ok && isSessionLost(result.error)) signedOut()
    if (result.ok ? result.data?.ok === true : result.error.status === 409) inbox.reload()
    // The browser can already be on another route while React commits the navigation.
    if (!mounted.current || window.location.pathname !== locationAtSubmit.pathname ||
        new URLSearchParams(window.location.search).get('demo') !== locationAtSubmit.searchParams.get('demo')) return result
    setAnswering(current => current?.questionId === id ? null : current)
    if (result.ok && result.data?.ok === true) {
      setAnsweredIds(current => new Set(current).add(id))
      if (selectionRevision.current === revision && window.location.href === locationAtSubmit.href) {
        selectQuestion(null)
        setHandoff({ scope: selected.scopeLabel || selected.text, call: !!selected.contactCall })
        focusAfterSelection.current = 'handoff'
      }
    }
    return result
  }

  if (!view) {
    return (
      <main className="staff-center" role={inbox.error ? 'alert' : undefined}>
        <p className="quiet">{inbox.error ? errorText(t, inbox.error) : t('common.loading')}</p>
        {inbox.error && (
          <button type="button" className="btn btn--secondary" onClick={inbox.reload}>
            {t('common.retry')}
          </button>
        )}
      </main>
    )
  }

  return (
    <main className="inbox-workspace">
      <CallStrip calls={view.calls} demo={inbox.demo} />
      <header className="workspace-heading">
        <h1>{lang === 'de' ? 'Posteingang' : 'Inbox'}</h1>
        <time dateTime={view.updatedAt}>{lang === 'de' ? 'Aktualisiert' : 'Updated'} {formatTime(view.updatedAt, lang)}</time>
      </header>
      {inbox.error && (
        <p className="banner banner--wait" role="alert">
          {errorText(t, inbox.error)}{' '}
          <button type="button" className="link-button link-button--small" onClick={inbox.reload}>
            {t('common.retry')}
          </button>
        </p>
      )}
      {inbox.stream === 'reconnecting' && (
        <p className="banner banner--wait" role="status">
          {t('common.reconnecting')}
        </p>
      )}
      {selectionClosed && <p className="banner" role="status">{lang === 'de' ? 'Diese Frage ist im aktuellen Posteingang nicht verfügbar. Wähle eine offene Frage aus der Liste.' : 'This question is unavailable in the current inbox. Choose an open question from the list.'}</p>}
      <div className="inbox-layout" data-detail={!!selectedId && !!selected} data-handoff={showHandoff}>
        <QuestionQueue questions={visible} allCount={sorted.length} teamCounts={teamCounts} selectedId={selected?.questionId ?? null}
          team={team} now={now} onSelect={id => {
            focusAfterSelection.current = 'detail'
            selectQuestion(id)
          }} onTeam={value => {
            setTeam(value)
            selectQuestion(null)
          }} />
        <div className="inbox__detail" ref={detailPanel}>
          {selected && <button type="button" className="workspace-back inbox-list-back" onClick={() => {
            focusAfterSelection.current = 'list'
            selectQuestion(null)
          }}>
            <IconArrowLeft size={16} /> {lang === 'de' ? 'Zur Fragenliste' : 'Back to questions'}
          </button>}
          {selected ? (
            <QuestionDetail key={selected.questionId} question={selected} now={now} quoteTime={Date.parse(view.updatedAt)}
              caseHref={caseHref} demo={!!inbox.demo} onInterpret={onInterpret} onAnswer={(request: StaffAnswerRequest) => complete(id => api.staffQuestionAnswer(id, request))}
              onCallAccept={call => complete(id => contactCallRequest<OkResponse>(id, '/' + call + '/accept', {}))}
              onRequestQuote={onRequestQuote} onSignedOut={signedOut} voicePending={voicePending} />
          ) : showHandoff && handoff ? (
            <section className="inbox-handoff" aria-labelledby="inbox-handoff-title">
              <span className="inbox-handoff__icon"><IconSpark size={22} /></span>
              <div role="status">
                <h2 id="inbox-handoff-title" tabIndex={-1}>{handoff.call ? (lang === 'de' ? 'Der Agent übernimmt den nächsten Schritt' : 'The agent takes the next step') : t('staff.answerHandoff')}</h2>
                <p>{t('staff.taskClosed')} · {handoff.scope}</p>
              </div>
              {visible[0] && <button type="button" className="btn btn--secondary" onClick={() => {
                focusAfterSelection.current = 'detail'
                selectQuestion(visible[0].questionId)
              }}>{t('staff.nextQuestion')} <IconChevron size={16} /></button>}
            </section>
          ) : (
            <div className="detail detail--empty">
              <p className="quiet">{visible.length ? (lang === 'de' ? 'Wähle eine offene Frage.' : 'Select an open question.') : t('staff.empty')}</p>
            </div>
          )}
        </div>
        <RunningPanel tickets={team === 'all' ? view.tickets : view.tickets.filter(ticket => ticket.team === team)} issues={view.issues} notices={view.notices} now={now} caseHref={caseHref} ticketHref={ticketHref} />
      </div>
    </main>
  )
}
