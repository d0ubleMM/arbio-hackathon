import { useEffect, useMemo, useRef, useState } from 'react'
import type { OkResponse, StaffAnswerDraft, StaffAnswerRequest, StaffInterpretRequest, Team } from '@core/contracts'
import { api, type ApiResult } from '../api/client'
import { NowProvider, useDemoName, useNow } from '../app/context'
import { errorText, useI18n } from '../app/i18n'
import { QuestionDetail } from './components/QuestionDetail'
import { QuestionQueue } from './components/QuestionQueue'
import { RunningPanel } from './components/Running'
import { filterQuestions, QUEUE_TEAMS, sortQuestions } from './logic'
import { StaffMedia, StaffPage, usePublishCounts } from './StaffPage'
import { staffHref } from './StaffShell'
import { useInbox } from './useStaff'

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
  const { t } = useI18n()
  const now = useNow()
  const [team, setTeam] = useState<Team | 'all'>('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const view = inbox.view
  const sorted = useMemo(() => sortQuestions(view?.questions ?? []), [view?.questions])
  const visible = useMemo(() => filterQuestions(sorted, team), [sorted, team])
  const teamCounts = useMemo(() => Object.fromEntries(QUEUE_TEAMS.map((value) => [value, sorted.filter((q) => q.team === value).length])) as Partial<Record<Team, number>>, [sorted])
  const selected = visible.find((q) => q.questionId === selectedId) ?? visible[0]
  const caseHref = (caseId: string) => staffHref(`/staff/case/${encodeURIComponent(caseId)}`, inbox.demo)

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
      setSelectedId(next.questionId)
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
      setSelectedId(next?.questionId ?? null)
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
    <main className="inbox">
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
      <QuestionQueue questions={visible} allCount={sorted.length} teamCounts={teamCounts} selectedId={selected?.questionId ?? null} team={team} now={now} onSelect={setSelectedId} onTeam={setTeam} />
      <div className="inbox__detail">
        {selected ? (
          <QuestionDetail key={selected.questionId} question={selected} now={now} caseHref={caseHref} onInterpret={onInterpret} onAnswer={onAnswer} />
        ) : (
          <div className="detail detail--empty">
            <p className="quiet">{t('staff.empty')}</p>
          </div>
        )}
      </div>
      <RunningPanel tickets={view.tickets} issues={view.issues} notices={view.notices} now={now} caseHref={caseHref} />
    </main>
  )
}
