import { MessageAttachment } from '../app/MessageAttachment'
import { useEffect, useId, useLayoutEffect, useRef, useState, type Dispatch, type FormEvent, type RefObject, type SetStateAction } from 'react'
import { Link, useLocation, useParams } from 'react-router'
import type { AgentAction, FactValue, StaffCaseView } from '@core/contracts'
import { api, type ApiError } from '../api/client'
import { NowProvider, useDemoName, useMediaUrl, useNow } from '../app/context'
import { categoryLabel, formatDateTime, formatPercent, formatTime, formatWhen, staffQuestionText, type Lang } from '../app/format'
import { errorText, useI18n, type Translate } from '../app/i18n'
import { IconArrowLeft, IconChevron, IconHome, IconPerson } from '../app/icons'
import { StaffPhone } from '../voice/PhoneHandoff'
import type { CallComposerSend } from '../voice/VoiceHandover'
import { CallTicketPanel } from './components/CallTicketPanel'
import { PolicyChip, ProvenanceChip } from './components/Chips'
import { caseHandler } from './components/TicketPresentation'
import { TicketItem, useOwnerLabel } from './components/Running'
import { waitingText } from './components/QuestionQueue'
import { StaffMedia, StaffPage } from './StaffPage'
import { staffHref } from './StaffShell'
import { useStaffCase } from './useStaff'
import { ticketNextStep } from './ticket-next-step'
import { ownerGroup, sortQuestions } from './logic'
import { compareTicketUrgency } from '../../../src/core/ticket-urgency'
import { FIXTURES } from '../fixtures'
import './case-workspace.css'

/** /staff/case/:caseId */
export function StaffCasePage() {
  const { caseId = '' } = useParams()
  const demo = useDemoName()
  return <StaffPage demo={demo}>{(signedIn, signedOut) => <CaseLoader caseId={caseId} demo={demo} enabled={signedIn} onSignedOut={signedOut} />}</StaffPage>
}

function CaseLoader({ caseId, demo, enabled, onSignedOut }: { caseId: string; demo: string | null; enabled: boolean; onSignedOut: () => void }) {
  const data = useStaffCase(caseId, demo, enabled, onSignedOut)
  const { t } = useI18n()
  const [error, setError] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(false)

  const act = async (call: () => Promise<{ ok: boolean; error?: ApiError }>) => {
    if (data.demo) return false
    setBusy(true)
    setError(null)
    const result = await call()
    setBusy(false)
    if (!result.ok && result.error) setError(result.error)
    if (result.ok || result.error?.status === 409) data.reload()
    return result.ok
  }

  if (!data.view) {
    return (
      <main className="staff-center" role={data.error ? 'alert' : undefined}>
        <p className="quiet">{data.error?.code === 'not_found' ? t('case.unavailable') : data.error ? errorText(t, data.error) : t('common.loading')}</p>
        {data.error && <Link to="/staff/tickets?view=cases" className="link">{t('case.chooseCurrent')}</Link>}
      </main>
    )
  }

  const id = data.view.caseId
  return (
    <NowProvider frozen={data.now}>
      <StaffMedia demo={!!data.demo}>
        <CaseScreen
          key={id}
          view={data.view}
          demo={data.demo}
          busy={busy}
          error={error}
          onCallChange={data.reload}
          onTakeover={() => void act(async () => toOk(await api.staffTakeover(id, { via: 'chat' })))}
          onReturnChat={() => act(async () => toOk(await api.staffReturn(id, { via: 'chat' })))}
          onMessage={(text, requestId) => act(async () => toOk(await api.staffMessage(id, { text, requestId })))}
        />
      </StaffMedia>
    </NowProvider>
  )
}

function toOk(result: Awaited<ReturnType<typeof api.staffTakeover>>): { ok: boolean; error?: ApiError } {
  if (!result.ok) return { ok: false, error: result.error }
  return result.data?.ok === true ? { ok: true } : { ok: false, error: { status: 0, code: 'unavailable', message: '' } }
}

export function factValueText(value: FactValue, t: Translate): string {
  if (value === null) return '–'
  if (typeof value === 'boolean') return value ? t('common.yes') : t('common.no')
  if (Array.isArray(value)) return value.join(', ')
  // Closed vocabulary values such as "did_not_work" read better with spaces.
  return typeof value === 'string' && /^[a-z]+(_[a-z]+)+$/.test(value) ? value.replace(/_/g, ' ') : String(value)
}

/** "heating.error_code" -> "heating · error code" (keys are internal; this keeps them readable). */
export function humanKey(key: string): string {
  return key.replace(/_/g, ' ').split('.').join(' · ')
}

function actionText(action: AgentAction, t: Translate): string {
  const label = t(`action.${action.type}`)
  switch (action.type) {
    case 'ask_guest':
      return `${label} · ${humanKey(action.factKey)}`
    case 'request_media':
      return `${label} · ${action.purpose}`
    case 'instruct_guest':
      return `${label} · ${humanKey(action.stepId)}`
    case 'run_system_action':
    case 'propose_compensation':
      return `${label} · ${action.ruleId}`
    case 'ask_backoffice':
      return `${label} · ${action.kind}`
    case 'handover':
      return `${label} · ${action.reason.replace(/_/g, ' ')}`
    default:
      return label
  }
}

const NEXT_BY_STATUS: Record<StaffCaseView['status'], Record<Lang, string>> = {
  open: { de: 'Noch kein nächster Schritt erfasst.', en: 'No next step recorded yet.' },
  waiting_guest: { de: 'Die Antwort des Gasts steht aus.', en: 'Waiting for the guest to reply.' },
  waiting_staff: { de: 'Die Rückmeldung des Teams steht aus.', en: 'Waiting for the team to respond.' },
  waiting_contractor: { de: 'Die Rückmeldung des Servicepartners steht aus.', en: 'Waiting for the service partner to respond.' },
  handed_over: { de: 'Der Fall wurde ans Team übergeben.', en: 'The case has been handed over to the team.' },
  resolved: { de: 'Fall abgeschlossen.', en: 'Case resolved.' },
}

interface ScreenProps {
  view: StaffCaseView
  demo: string | null
  busy: boolean
  error: ApiError | null
  onCallChange: () => void
  onTakeover: () => void
  onReturnChat: () => Promise<boolean>
  onMessage: (text: string, requestId: string) => Promise<boolean>
}

function CaseScreen({ view, demo, busy, error, onCallChange, onTakeover, onReturnChat, onMessage }: ScreenProps) {
  const { t, lang } = useI18n()
  const now = useNow()
  const mediaUrl = useMediaUrl()
  const [draft, setDraft] = useState('')
  const composer = useRef<HTMLInputElement>(null)
  const composerSend = useRef<CallComposerSend | null>(null)
  const callTitle = useRef<HTMLHeadingElement>(null)
  // "Jetzt beitreten" from the calls folder opens the case at #call: the call box comes into view with focus, once.
  const jumpedToCall = useRef(false)
  useEffect(() => {
    if (jumpedToCall.current || typeof window === 'undefined' || window.location.hash !== '#call' || !callTitle.current) return
    jumpedToCall.current = true
    callTitle.current.scrollIntoView({ block: 'start', behavior: 'smooth' })
    callTitle.current.focus({ preventScroll: true })
  })
  const returnFormId = useId()
  const [returnForm, setReturnForm] = useState<HTMLFormElement | null>(null)
  const [chatReturned, setChatReturned] = useState(false)
  const { hash } = useLocation()
  const [fromChats] = useState(() => hash === '#conv-title')
  const canInsert = !busy && !draft.trim()
  const canTake = view.staffControl === 'available' || (!view.staffControl && view.handledBy === 'assistant')
  function insertSuggestion(text: string) {
    if (!canInsert) return
    setDraft(text)
    composer.current?.focus()
  }
  const caseHref = (caseId: string) => staffHref(`/staff/case/${encodeURIComponent(caseId)}`, demo)

  const ownerLabel = useOwnerLabel()
  const questions = sortQuestions(view.questions)
  const nextQuestion = questions[0]
  const nextTicket = view.tickets.filter(ticket => ticket.status !== 'closed').sort(compareTicketUrgency)[0]
  const status = t(`case.${view.status}`)
  const guestIssue = view.messages.find(message => message.from === 'guest' && !message.historical && message.text.trim())?.text
  const relatedIssue = guestIssue ?? questions.find(q => q.caseIds.includes(view.caseId) && q.contactCall?.kind === 'building_management')?.contactCall?.work
  const summary = view.summary.length ? view.summary : relatedIssue ? [relatedIssue] : []
  const questionHref = (id: string) => {
    const params = new URLSearchParams({ question: id })
    if (demo) {
      const fixture = FIXTURES.find(item => item.kind === 'staffInbox' && item.view.questions.some(question => question.questionId === id))
      params.set('demo', fixture?.name ?? 'staff-inbox')
    }
    return `${demo ? '/demo/staff' : '/staff'}?${params}`
  }

  return (
    <main className="case-page case-workspace">
      <header className="case-head">
        <Link to={staffHref(fromChats ? '/staff/chats' : '/staff', demo)} className="workspace-back">
          <IconArrowLeft size={15} /> {t(fromChats ? 'staff.nav.chats' : 'staff.nav.inbox')}
        </Link>
        <div className="case-head__row">
          <div>
            <div className="case-heading-line">
              <h1 className="page-title">{view.category ? categoryLabel(view.category, lang) : (lang === 'de' ? 'Gastanliegen' : 'Guest case')}</h1>
              <span className={['tag', view.status === 'resolved' ? 'tag--done' : view.status.startsWith('waiting') || view.status === 'handed_over' ? 'tag--wait' : 'tag--neutral'].join(' ')}>{status}</span>
            </div>
            <p className="case-head__meta">
              <span><IconHome size={16} />{view.unitLabel}</span>
              {view.buildingName && <span>{view.buildingName}</span>}
              <span>
                {view.guestName && <><IconPerson size={16} />{view.guestName}</>}
                <span className="case-head__language">{view.language.toUpperCase()}</span>
              </span>
            </p>
          </div>
          <div className="case-head__actions">
            {!demo && view.handledBy === 'team' && <a className="btn btn--secondary" href="#call-title">
              {t('case.call')}
            </a>}
            {!demo && (canTake ? (
              <button type="button" className="btn btn--secondary" onClick={onTakeover} disabled={busy}>
                {t('case.takeover')}
              </button>
            ) : returnForm ? (
              <button type="submit" form={returnFormId} className="btn btn--secondary"
                onClick={() => callTitle.current?.focus()} disabled={busy}>
                {t('case.endCall')}
              </button>
            ) : view.canReturnChat && (
              <button type="button" className="btn btn--secondary" disabled={busy}
                onClick={async () => setChatReturned(await onReturnChat())}>
                {t('case.return')}
              </button>
            ))}
          </div>
        </div>
        {chatReturned && view.handledBy === 'assistant' && <p role="status">{t('case.returned')}</p>}
        {error && (
          <p className="field-hint is-urgent" role="alert">
            {errorText(t, error)}
          </p>
        )}
      </header>

      <div className="case-grid">
        <div className="case-overview">
          <section className="panel case-problem" aria-labelledby="sum-title">
            <h2 id="sum-title" className="panel__title">
              {lang === 'de' ? 'Anliegen' : 'Guest issue'}
            </h2>
            {summary.length === 0 && <p className="quiet">{lang === 'de' ? 'Noch keine Beschreibung.' : 'No description yet.'}</p>}
            <ul className="summary">
              {summary.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
            {view.signals.length > 0 && (
              <p className="signals">
                {view.signals.map((signal, index) => (
                  <span key={index} className={['tag', signal.level === 2 ? 'tag--urgent' : 'tag--wait'].join(' ')} title={signal.evidence}>
                    {t(`signal.${signal.kind}`)}
                  </span>
                ))}
              </p>
            )}
          </section>

          <section className="panel case-next" aria-labelledby="next-title">
            <h2 id="next-title" className="panel__title">{lang === 'de' ? 'Nächster Schritt' : 'Next step'}</h2>
            {nextQuestion ? (
              <>
                <p className="case-next__text">{staffQuestionText(nextQuestion, lang)}</p>
                <p className="case-next__owner"><IconPerson size={15} /> {t(`team.${nextQuestion.team}`)}</p>
                <Link className="case-next__link" to={questionHref(nextQuestion.questionId)}>
                  {nextQuestion.contactCall ? (lang === 'de' ? 'Zum Telefonat' : 'Open call') : (lang === 'de' ? 'Frage beantworten' : 'Answer question')} <IconChevron size={15} />
                </Link>
              </>
            ) : nextTicket ? (
              <>
                <p className="case-next__text">{ticketNextStep(nextTicket, lang) || nextTicket.title}</p>
                <p className="case-next__owner"><IconPerson size={15} /> {nextTicket.owner === 'contractor' && nextTicket.contractorName ? nextTicket.contractorName : ownerLabel(ownerGroup(nextTicket))}</p>
                <a href="#t-title" className="case-next__link">{t('case.tickets')} <IconChevron size={15} /></a>
              </>
            ) : (
              <p className="case-next__text">{NEXT_BY_STATUS[view.status][lang]}</p>
            )}
          </section>
        </div>

        <div className="case-main">
          <CaseConversation view={view} lang={lang} busy={busy} example={!!demo} fromChats={fromChats} onTakeover={canTake ? onTakeover : undefined} onMessage={onMessage}
            draft={draft} setDraft={setDraft} composer={composer} composerSend={composerSend} />
          <section className="panel" aria-labelledby="timeline-title">
            <h2 id="timeline-title" className="panel__title">
              {t('case.timeline')}
            </h2>
            <ol className="timeline" tabIndex={0} aria-labelledby="timeline-title">
              {[...view.timeline].reverse().map((entry) => (
                <li key={entry.seq} className="timeline__item">
                  <time className="num quiet" dateTime={entry.at}>
                    {formatWhen(entry.at, now, lang)}
                  </time>
                  <div>
                    <p className="timeline__text">{entry.text}</p>
                    {entry.reason && (
                      <p className="timeline__reason">
                        {t('case.why')} {entry.reason}
                      </p>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          </section>

          <section className="panel" aria-labelledby="facts-title">
            <h2 id="facts-title" className="panel__title">
              {t('case.facts')}
            </h2>
            <table className="table table--facts">
              <tbody>
                {view.facts.map((fact) => (
                  <tr key={fact.key}>
                    <th scope="row">{fact.label ?? humanKey(fact.key)}</th>
                    <td>{factValueText(fact.value, t)}</td>
                    <td>
                      <ProvenanceChip provenance={fact.provenance} />
                    </td>
                    <td className="num quiet">{formatWhen(fact.at, now, lang)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="panel" aria-labelledby="decisions-title">
            <h2 id="decisions-title" className="panel__title">
              {t('case.decisions')}
            </h2>
            <ol className="decisions">
              {[...view.decisions].reverse().map((decision, index) => (
                <li key={index} className={['decision', !decision.executed && 'is-blocked'].filter(Boolean).join(' ')}>
                  <p className="decision__head">
                    <time className="num quiet">{formatTime(decision.at, lang)}</time>
                    <span className="decision__action">{actionText(decision.chosen, t)}</span>
                    <PolicyChip verdict={decision.policy} />
                    <span className="quiet num">{t('case.confidence', { p: formatPercent(decision.confidence, lang) })}</span>
                    <span className="quiet">{decision.executed ? t('case.executed') : t('case.notExecuted')}</span>
                  </p>
                  <p className="decision__why">{decision.rationale}</p>
                  {decision.policy.reasons.length > 0 && <p className="decision__policy quiet">{decision.policy.reasons.join(' · ')}</p>}
                  <p className="decision__model quiet">
                    {decision.model} · {t('case.options', { n: decision.allowedCount })}
                  </p>
                </li>
              ))}
            </ol>
          </section>
        </div>

        <aside className="case-side">
          <section className="panel case-ownership">
            <h2 className="panel__title">{lang === 'de' ? 'Fallführung' : 'Case owner'}</h2>
            <p><IconPerson size={17} /> {caseHandler(view, false, t)}</p>
          </section>
          <section className="panel panel--call" aria-labelledby="call-title">
            <h2 id="call-title" className="panel__title" ref={callTitle} tabIndex={-1}>
              {t('case.call')}
            </h2>
            {demo ? <p className="quiet">{t('case.callDemo')}</p> : <StaffPhone caseId={view.caseId} language={lang} onInsert={insertSuggestion} canInsert={canInsert} composerSendRef={composerSend}
              returnFormId={returnFormId} returnFormRef={setReturnForm} onCallChange={onCallChange} />}
          </section>
          <CallTicketPanel view={view} demo={!!demo} onCreated={onCallChange} />

          {questions.length > 1 && (
            <section className="panel" aria-labelledby="q-title">
              <h2 id="q-title" className="panel__title">
                {lang === 'de' ? 'Weitere offene Fragen' : 'Other open questions'}
              </h2>
              <ul className="side-list">
                {questions.slice(1).map((question) => (
                  <li key={question.questionId}>
                    <Link className="link" to={questionHref(question.questionId)}>
                      {staffQuestionText(question, lang)}
                    </Link>
                    <p className="quiet">{waitingText(t, question.waitingGuests)}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {view.tickets.length > 0 && (
            <section className="panel" aria-labelledby="t-title">
              <h2 id="t-title" className="panel__title">
                {t('case.tickets')}
              </h2>
              <ul className="side-list">
                {view.tickets.map((ticket) => (
                  <li key={ticket.ticketId}>
                    <TicketItem ticket={ticket} now={now} caseHref={caseHref} />
                  </li>
                ))}
              </ul>
            </section>
          )}

          {view.media.length > 0 && (
            <section className="panel" aria-labelledby="m-title">
              <h2 id="m-title" className="panel__title">
                {t('case.media')}
              </h2>
              <ul className="media-grid">
                {view.media.map((item) => (
                  <li key={item.mediaId} className="media-item">
                    {item.kind === 'photo' ? (
                      <img src={mediaUrl(item.mediaId)} alt="" loading="lazy" />
                    ) : item.kind === 'video' ? (
                      <video src={mediaUrl(item.mediaId)} controls playsInline preload="metadata" />
                    ) : (
                      <audio src={mediaUrl(item.mediaId)} controls preload="none" />
                    )}
                    <p className="media-item__meta">
                      {item.verdict && <span className={['tag', item.verdict === 'significant' || item.verdict === 'suspicious' ? 'tag--urgent' : item.verdict === 'normal' ? 'tag--done' : 'tag--wait'].join(' ')}>{t(`verdict.${item.verdict}`)}</span>}
                      <span className="quiet">{item.capturedLive ? t('case.captured') : t('case.uploaded')}</span>
                      <span className="quiet num">{formatDateTime(item.at, lang)}</span>
                    </p>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {view.notes.length > 0 && (
            <section className="panel" aria-labelledby="n-title">
              <h2 id="n-title" className="panel__title">
                {t('case.notes')}
              </h2>
              <ul className="side-list">
                {view.notes.map((note, index) => (
                  <li key={index} className="note">
                    <p className="note__meta">
                      <span className="tag tag--outline tag--neutral">{t(`note.${note.kind}`)}</span>
                      {note.partyName && <span>{note.partyName}</span>}
                      <span className="quiet num">{formatTime(note.at, lang)}</span>
                    </p>
                    <p>{note.text}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </aside>
      </div>
    </main>
  )
}

function CaseConversation({ view, lang, busy, example, fromChats, onTakeover, onMessage, draft, setDraft, composer, composerSend }: {
  view: StaffCaseView; lang: Lang; busy: boolean; example: boolean; fromChats: boolean; onTakeover?: () => void
  onMessage: (text: string, requestId: string) => Promise<boolean>
  draft: string; setDraft: Dispatch<SetStateAction<string>>; composer: RefObject<HTMLInputElement | null>
  composerSend: RefObject<CallComposerSend | null>
}) {
  const { t } = useI18n()
  const now = useNow()
  const mediaUrl = useMediaUrl()
  const kinds = new Map(view.media.map(item => [item.mediaId, item.kind]))
  const transcript = useRef<HTMLOListElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const { hash } = useLocation()
  useLayoutEffect(() => {
    if (hash === '#conv-title') {
      heading.current?.focus({ preventScroll: true })
      heading.current?.scrollIntoView({ block: 'start' })
    }
  }, [hash, view.caseId])
  const followingLatest = useRef(true)
  const lastId = view.messages.at(-1)?.id
  useLayoutEffect(() => {
    const list = transcript.current
    if (list && followingLatest.current) list.scrollTop = list.scrollHeight
  }, [lastId])

  const pending = useRef<{ key: string; target: CallComposerSend } | null>(null)
  const chatRequest = useRef<{ key: string; text: string } | null>(null)
  const submitting = useRef(false)
  const [sending, setSending] = useState(false)
  const [callError, setCallError] = useState(false)
  const [chatStatus, setChatStatus] = useState<'idle' | 'saved' | 'unconfirmed'>('idle')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const text = draft.trim()
    if (example || busy || submitting.current || !text) return
    if (!pending.current && !composerSend.current && (onTakeover || view.staffControl === 'other')) return
    submitting.current = true
    setSending(true)
    setChatStatus('idle')
    try {
      // A retry after a lost receipt belongs to the original call, even if the desk has since changed modes.
      if (!pending.current && !chatRequest.current && composerSend.current) pending.current = { key: crypto.randomUUID(), target: composerSend.current }
      const turn = pending.current
      let sent: boolean
      if (turn) {
        sent = await turn.target.deliver(text, turn.key)
      } else {
        if (chatRequest.current?.text !== text) chatRequest.current = { key: crypto.randomUUID(), text }
        sent = await onMessage(text, chatRequest.current.key)
        setChatStatus(sent ? 'saved' : 'unconfirmed')
      }
      setCallError(!!turn && !sent)
      if (sent) {
        pending.current = null
        chatRequest.current = null
        setDraft(current => current === draft ? '' : current)
      }
    } finally {
      submitting.current = false
      setSending(false)
    }
  }
  return (
    <section className="panel" aria-labelledby="conv-title">
      <h2 id="conv-title" className="panel__title" ref={heading} tabIndex={-1}>
        {fromChats && view.guestName ? t('chats.withResident', { name: view.guestName }) : t('case.conversation')}
      </h2>
      <ol className="transcript" tabIndex={0} aria-labelledby="conv-title" ref={transcript} onScroll={event => {
        const list = event.currentTarget
        followingLatest.current = list.scrollHeight - list.scrollTop - list.clientHeight < 32
      }}>
        {view.messages.map((message) => (
          <li key={message.id} className={['transcript__item', `from-${message.from}`, message.historical && 'is-earlier'].filter(Boolean).join(' ')}>
            <p className="transcript__meta">
              <span>{message.sentBy ?? t(`case.from.${message.from}`)}</span>
              {message.earlierWorkCheckFeedback && <span className="quiet">{t('case.earlierWorkCheck')}</span>}
              {message.historical && <span className="transcript__earlier">{lang === 'de' ? 'Früherer Kontakt' : 'Earlier contact'}</span>}
              <time className="num quiet">{formatWhen(message.at, now, lang)}</time>
            </p>
            {message.text && <p>{message.text}</p>}
            {message.mediaIds.length > 0 && (
              <ul className="message__media">
                {message.mediaIds.map((mediaId) => (
                  <li key={mediaId}>
                    <MessageAttachment src={mediaUrl(mediaId)} kind={kinds.get(mediaId)} />
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ol>
      {example ? <Link to="/staff/tickets?view=cases" className="link">{t('case.chooseCurrent')}</Link> :
      <form className="inline-form" onSubmit={(event) => void submit(event)}>
        <label className="visually-hidden" htmlFor="staff-message">
          {t('case.messagePlaceholder')}
        </label>
        <input id="staff-message" ref={composer} className="input" value={draft} readOnly={!!pending.current}
          onChange={(event) => { setDraft(event.target.value); setChatStatus('idle') }} placeholder={t('case.messagePlaceholder')} maxLength={2000} />
        {onTakeover && !pending.current ? <button type="button" className="btn btn--secondary" disabled={busy || sending} onClick={onTakeover}>
          {t('case.takeToReply')}
        </button> : <button type="submit" className="btn btn--secondary" disabled={busy || sending || !draft.trim() || (view.staffControl === 'other' && !pending.current)}>
          {t(callError ? 'common.retry' : chatStatus === 'unconfirmed' ? 'case.retrySend' : 'common.send')}
        </button>}
      </form>}
      {chatStatus !== 'idle' && <p role={chatStatus === 'saved' ? 'status' : 'alert'} className="quiet">
        {t(chatStatus === 'saved' ? 'case.messageSaved' : 'case.messageUnconfirmed')}
      </p>}
      {!example && view.staffControl === 'other' && <p className="quiet" role="status">{t('case.handledElsewhere')}</p>}
      {callError && <div>
        <p role="alert">{lang === 'de' ? 'Die Nachricht kann bereits angekommen sein. Prüfe den Verlauf. Du kannst den Versand erneut versuchen oder den lokalen Entwurf verwerfen.' : 'The message may already have arrived. Check the conversation, then retry or discard the local draft.'}</p>
        <button type="button" className="btn btn--secondary" disabled={sending} onClick={async () => {
          const turn = pending.current
          if (turn && !await turn.target.discard(turn.key)) return
          if (pending.current !== turn) return
          pending.current = null
          setCallError(false)
          setDraft('')
          composer.current?.focus()
        }}>{lang === 'de' ? 'Entwurf verwerfen' : 'Discard draft'}</button>
      </div>}
    </section>
  )
}
