import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import type { OkResponse, StaffAnswerDraft, StaffAnswerRequest, StaffInterpretRequest, Team } from '@core/contracts'
import { api, type ApiResult } from '../api/client'
import { NowProvider, useDemoName, useNow } from '../app/context'
import { formatTime } from '../app/format'
import { IconArrowLeft } from '../app/icons'
import { errorText, useI18n } from '../app/i18n'
import { QuestionDetail } from './components/QuestionDetail'
import { QuestionQueue } from './components/QuestionQueue'
import { RunningPanel } from './components/Running'
import { filterQuestions, QUEUE_TEAMS, sortQuestions } from './logic'
import { StaffMedia, StaffPage, usePublishCounts } from './StaffPage'
import { staffHref } from './StaffShell'
import { useInbox } from './useStaff'
import './case-workspace.css'

/** /staff: question queue, the selected question, and what is running. */
export function InboxPage() {
  const demo = useDemoName()
  return (
    <StaffPage demo={demo}>
      {(signedIn, signedOut) => <Inbox demo={demo} enabled={signedIn} onSignedOut={signedOut} />}
    </StaffPage>
  )
}

function typingInField(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  return !!element && (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT' || element.isContentEditable)
}

function Inbox({ demo, enabled, onSignedOut }: { demo: string | null; enabled: boolean; onSignedOut: () => void }) {
  const inbox = useInbox(demo, enabled, 'staffInbox', onSignedOut)
  usePublishCounts(inbox.view?.counts)
  return (
    <NowProvider frozen={inbox.now}>
      <StaffMedia demo={!!inbox.demo}>
        <InboxScreen inbox={inbox} />
      </StaffMedia>
    </NowProvider>
  )
}

function InboxScreen({ inbox }: { inbox: ReturnType<typeof useInbox> }) {
  const { t, lang } = useI18n()
  const now = useNow()
  const [team, setTeam] = useState<Team | 'all'>('all')
  const [params, setParams] = useSearchParams()
  const selectedId = params.get('question')
  const [mobileDetail, setMobileDetail] = useState(Boolean(selectedId))
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const view = inbox.view
  const sorted = useMemo(() => sortQuestions(view?.questions ?? []), [view?.questions])
  const visible = useMemo(() => filterQuestions(sorted, team), [sorted, team])
  const teamCounts = useMemo(() => Object.fromEntries(QUEUE_TEAMS.map((value) => [value, sorted.filter((q) => q.team === value).length])) as Partial<Record<Team, number>>, [sorted])
  const selected = selectedId ? visible.find((q) => q.questionId === selectedId) : visible[0]
  const selectionClosed = !!selectedId && !sorted.some(question => question.questionId === selectedId)
  const caseHref = (caseId: string) => staffHref(`/staff/case/${encodeURIComponent(caseId)}`, inbox.demo)

  const ticketHref = (id: string) => {
    const url = new URL(staffHref('/staff/tickets', inbox.demo), window.location.origin)
    url.searchParams.set('ticket', id)
    return url.pathname + url.search
  }

  const selectQuestion = (id: string | null) => {
    setParams((current) => {
      const next = new URLSearchParams(current)
      if (id) next.set('question', id)
      else next.delete('question')
      return next
    }, { replace: true, preventScrollReset: true })
  }

  useEffect(() => () => clearTimeout(toastTimer.current), [])

  // J and K move through the queue.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || typingInField(event.target)) return
      const key = event.key.toLowerCase()
      if (key !== 'j' && key !== 'k') return
      if (!visible.length) return
      event.preventDefault()
      const index = Math.max(0, visible.findIndex((q) => q.questionId === selected?.questionId))
      const next = visible[Math.min(visible.length - 1, Math.max(0, index + (key === 'j' ? 1 : -1)))]!
      selectQuestion(next.questionId)
      document.querySelector<HTMLElement>(`[data-question="${CSS.escape(next.questionId)}"]`)?.scrollIntoView({ block: 'nearest' })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible, selected?.questionId])

  const flash = (text: string) => {
    setToast(text)
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 2600)
  }

  const onInterpret = async (input: StaffInterpretRequest | Blob): Promise<ApiResult<StaffAnswerDraft>> => {
    if (!selected) return { ok: false, error: { status: 0, code: 'invalid_request', message: '' } }
    if (inbox.demo) {
      const text = input instanceof Blob ? selected.proposal?.answer ?? '…' : input.text
      return { ok: true, data: { answerText: text, understoodAs: text, suggestedStore: { as: selected.kind === 'knowledge' ? 'fact' : 'precedent', scopeLevel: selected.scopeHint.level } } }
    }
    return api.staffQuestionInterpret(selected.questionId, input)
  }

  const onAnswer = async (request: StaffAnswerRequest): Promise<ApiResult<OkResponse>> => {
    if (!selected) return { ok: false, error: { status: 0, code: 'invalid_request', message: '' } }
    const id = selected.questionId
    const result: ApiResult<OkResponse> = inbox.demo ? { ok: true, data: { ok: true } } : await api.staffQuestionAnswer(id, request)
    if (result.ok && result.data.ok) {
      // Move on to the next card right away; the stream confirms shortly after.
      const index = visible.findIndex((q) => q.questionId === id)
      const next = visible[index + 1] ?? visible[index - 1]
      selectQuestion(next?.questionId ?? null)
      inbox.setView((current) => (current ? { ...current, questions: current.questions.filter((q) => q.questionId !== id), counts: { ...current.counts, questionsOpen: Math.max(0, current.counts.questionsOpen - 1) } } : current))
      flash(inbox.demo ? `${t('staff.answered')} (${t('common.demoNotSent')})` : t('staff.answered'))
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
      <header className="workspace-heading">
        <h1>{lang === 'de' ? 'Posteingang' : 'Inbox'}</h1>
        <time dateTime={view.updatedAt}>{lang === 'de' ? 'Aktualisiert' : 'Updated'} {formatTime(view.updatedAt, lang)}</time>
      </header>
      {toast && (
        <p className="toast toast--staff" role="status">
          {toast}
        </p>
      )}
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
      {selectionClosed && <p className="banner" role="status">{lang === 'de' ? 'Diese Frage ist nicht mehr offen.' : 'This question is no longer open.'}</p>}
      <div className="inbox-layout" data-detail={mobileDetail && !!selected}>
        <QuestionQueue questions={visible} allCount={sorted.length} teamCounts={teamCounts} selectedId={selected?.questionId ?? null}
          team={team} now={now} onSelect={id => {
            selectQuestion(id)
            setMobileDetail(true)
            requestAnimationFrame(() => {
              const back = document.querySelector<HTMLElement>('.inbox-list-back')
              if (back?.getClientRects().length) document.getElementById('detail-question')?.focus()
            })
          }} onTeam={value => {
            setTeam(value)
            selectQuestion(null)
            setMobileDetail(false)
          }} />
        <div className="inbox__detail">
          <button type="button" className="workspace-back inbox-list-back" onClick={() => {
            setMobileDetail(false)
            requestAnimationFrame(() => document.querySelector<HTMLElement>('.qcard.is-selected')?.focus())
          }}>
            <IconArrowLeft size={16} /> {lang === 'de' ? 'Zur Fragenliste' : 'Back to questions'}
          </button>
          {selected ? (
            <QuestionDetail key={selected.questionId} question={selected} now={now} caseHref={caseHref} onInterpret={onInterpret} onAnswer={onAnswer} />
          ) : (
            <div className="detail detail--empty">
              <p className="quiet">{visible.length ? (lang === 'de' ? 'Wähle eine offene Frage.' : 'Select an open question.') : t('staff.empty')}</p>
            </div>
          )}
        </div>
        <RunningPanel tickets={view.tickets} issues={view.issues} notices={view.notices} now={now} caseHref={caseHref} ticketHref={ticketHref} />
      </div>
    </main>
  )
}
