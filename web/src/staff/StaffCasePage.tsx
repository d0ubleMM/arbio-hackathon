import { MessageAttachment } from '../app/MessageAttachment'
import { useId, useRef, useState, type Dispatch, type FormEvent, type RefObject, type SetStateAction } from 'react'
import { Link, useParams } from 'react-router'
import type { AgentAction, FactValue, StaffCaseView } from '@core/contracts'
import { api, type ApiError } from '../api/client'
import { NowProvider, useDemoName, useMediaUrl, useNow } from '../app/context'
import { formatDateTime, formatPercent, formatTime, formatWhen, type Lang } from '../app/format'
import { errorText, useI18n, type Translate } from '../app/i18n'
import { IconArrowLeft } from '../app/icons'
import { StaffPhone } from '../voice/PhoneHandoff'
import type { CallComposerSend } from '../voice/VoiceHandover'
import { CallTicketPanel } from './components/CallTicketPanel'
import { PolicyChip, ProvenanceChip } from './components/Chips'
import { TicketItem } from './components/Running'
import { waitingText } from './components/QuestionQueue'
import { StaffMedia, StaffPage } from './StaffPage'
import { staffHref } from './StaffShell'
import { useStaffCase } from './useStaff'

/** /staff/case/:caseId */
export function StaffCasePage() {
  const { caseId = '' } = useParams()
  const demo = useDemoName()
  return <StaffPage demo={demo}>{(signedIn, signedOut) => <CaseLoader caseId={caseId} demo={demo} enabled={signedIn} onSignedOut={signedOut} />}</StaffPage>
}

function CaseLoader({ caseId, demo, enabled, onSignedOut }: { caseId: string; demo: string | null; enabled: boolean; onSignedOut: () => void }) {
  const data = useStaffCase(caseId, demo, enabled, onSignedOut)
  const { t } = useI18n()
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(false)

  const act = async (call: () => Promise<{ ok: boolean; error?: ApiError }>) => {
    if (data.demo) {
      setNotice(t('common.demoNotSent'))
      setTimeout(() => setNotice(null), 2400)
      return true
    }
    setBusy(true)
    setError(null)
    const result = await call()
    setBusy(false)
    if (!result.ok && result.error) setError(result.error)
    if (result.ok) data.reload()
    return result.ok
  }

  if (!data.view) {
    return (
      <main className="staff-center" role={data.error ? 'alert' : undefined}>
        <p className="quiet">{data.error ? errorText(t, data.error) : t('common.loading')}</p>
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
          notice={notice}
          error={error}
          onCallChange={data.reload}
          onTakeover={() => void act(async () => toOk(await api.staffTakeover(id)))}
          onReturn={() => void act(async () => toOk(await api.staffReturn(id, {})))}
          onMessage={(text) => act(async () => toOk(await api.staffMessage(id, { text })))}
        />
      </StaffMedia>
    </NowProvider>
  )
}

function toOk(result: Awaited<ReturnType<typeof api.staffTakeover>>): { ok: boolean; error?: ApiError } {
  return result.ok ? { ok: result.data.ok } : { ok: false, error: result.error }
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

interface ScreenProps {
  view: StaffCaseView
  demo: string | null
  busy: boolean
  notice: string | null
  error: ApiError | null
  onCallChange: () => void
  onTakeover: () => void
  onReturn: () => void
  onMessage: (text: string) => Promise<boolean>
}

function CaseScreen({ view, demo, busy, notice, error, onCallChange, onTakeover, onReturn, onMessage }: ScreenProps) {
  const { t, lang } = useI18n()
  const now = useNow()
  const mediaUrl = useMediaUrl()
  const [draft, setDraft] = useState('')
  const composer = useRef<HTMLInputElement>(null)
  const composerSend = useRef<CallComposerSend | null>(null)
  const callTitle = useRef<HTMLHeadingElement>(null)
  const returnFormId = useId()
  const [returnForm, setReturnForm] = useState<HTMLFormElement | null>(null)
  const canInsert = !busy && !draft.trim()
  function insertSuggestion(text: string) {
    if (!canInsert) return
    setDraft(text)
    composer.current?.focus()
  }
  const caseHref = (caseId: string) => staffHref(`/staff/case/${encodeURIComponent(caseId)}`, demo)

  return (
    <main className="case-page">
      {notice && (
        <p className="toast toast--staff" role="status">
          {notice}
        </p>
      )}
      <header className="case-head">
        <Link to={staffHref('/staff', demo)} className="link case-head__back">
          <IconArrowLeft size={18} /> {t('case.backToInbox')}
        </Link>
        <div className="case-head__row">
          <div>
            <h1 className="page-title">{view.unitLabel}</h1>
            <p className="case-head__meta">
              <span>{view.buildingName}</span>
              <span>{view.guestName}</span>
              <span className="quiet">{view.language.toUpperCase()}</span>
              <span className={['tag', view.status === 'resolved' ? 'tag--done' : view.status.startsWith('waiting') || view.status === 'handed_over' ? 'tag--wait' : 'tag--neutral'].join(' ')}>{t(`case.${view.status}`)}</span>
              <span className="tag tag--outline tag--neutral">{view.handledBy === 'team' ? t('case.byTeam') : t('case.byAssistant')}</span>
            </p>
          </div>
          <div className="case-head__actions">
            {!demo && view.handledBy === 'team' && <a className="btn btn--secondary" href="#call-title">
              {t('case.call')}
            </a>}
            {view.handledBy === 'assistant' ? (
              <button type="button" className="btn btn--secondary" onClick={onTakeover} disabled={busy}>
                {t('case.takeover')}
              </button>
            ) : (demo || returnForm) && (
              <button type={demo ? 'button' : 'submit'} form={demo ? undefined : returnFormId} className="btn btn--secondary"
                onClick={demo ? onReturn : () => callTitle.current?.focus()} disabled={busy}>
                {t('case.return')}
              </button>
            )}
          </div>
        </div>
        {error && (
          <p className="field-hint is-urgent" role="alert">
            {errorText(t, error)}
          </p>
        )}
      </header>

      <div className="case-grid">
        <div className="case-main">
          <section className="panel" aria-labelledby="sum-title">
            <h2 id="sum-title" className="panel__title">
              {t('case.summary')}
            </h2>
            <ul className="summary">
              {view.summary.map((line, index) => (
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

          <section className="panel" aria-labelledby="facts-title">
            <h2 id="facts-title" className="panel__title">
              {t('case.facts')}
            </h2>
            <table className="table table--facts">
              <tbody>
                {view.facts.map((fact) => (
                  <tr key={fact.key}>
                    <th scope="row">{humanKey(fact.key)}</th>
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

          <section className="panel" aria-labelledby="timeline-title">
            <h2 id="timeline-title" className="panel__title">
              {t('case.timeline')}
            </h2>
            <ol className="timeline">
              {[...view.timeline].reverse().map((entry) => (
                <li key={entry.seq} className="timeline__item">
                  <time className="num quiet" dateTime={entry.at}>
                    {formatTime(entry.at, lang)}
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

          <CaseConversation view={view} lang={lang} busy={busy} onMessage={onMessage}
            draft={draft} setDraft={setDraft} composer={composer} composerSend={composerSend} />
        </div>

        <aside className="case-side">
          <section className="panel panel--call" aria-labelledby="call-title">
            <h2 id="call-title" className="panel__title" ref={callTitle} tabIndex={-1}>
              {t('case.call')}
            </h2>
            {demo ? <p className="quiet">{t('case.callDemo')}</p> : <StaffPhone caseId={view.caseId} language={lang} onInsert={insertSuggestion} canInsert={canInsert} composerSendRef={composerSend}
              returnFormId={returnFormId} returnFormRef={setReturnForm} onCallChange={onCallChange} />}
          </section>
          <CallTicketPanel view={view} demo={!!demo} onCreated={onCallChange} />

          {view.questions.length > 0 && (
            <section className="panel" aria-labelledby="q-title">
              <h2 id="q-title" className="panel__title">
                {t('case.questions')}
              </h2>
              <ul className="side-list">
                {view.questions.map((question) => (
                  <li key={question.questionId}>
                    <Link className="link" to={staffHref('/staff', demo)}>
                      {question.text}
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

function CaseConversation({ view, lang, busy, onMessage, draft, setDraft, composer, composerSend }: {
  view: StaffCaseView; lang: Lang; busy: boolean; onMessage: (text: string) => Promise<boolean>
  draft: string; setDraft: Dispatch<SetStateAction<string>>; composer: RefObject<HTMLInputElement | null>
  composerSend: RefObject<CallComposerSend | null>
}) {
  const { t } = useI18n()
  const now = useNow()
  const mediaUrl = useMediaUrl()
  const kinds = new Map(view.media.map(item => [item.mediaId, item.kind]))
  const pending = useRef<{ key: string; target: CallComposerSend } | null>(null)
  const submitting = useRef(false)
  const [sending, setSending] = useState(false)
  const [callError, setCallError] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const text = draft.trim()
    if (busy || submitting.current || !text) return
    submitting.current = true
    setSending(true)
    try {
      // A retry after a lost receipt belongs to the original call, even if the desk has since changed modes.
      if (!pending.current && composerSend.current) pending.current = { key: crypto.randomUUID(), target: composerSend.current }
      const turn = pending.current
      const sent = turn ? await turn.target.deliver(text, turn.key) : await onMessage(text)
      setCallError(!!turn && !sent)
      if (sent) {
        pending.current = null
        setDraft(current => current === draft ? '' : current)
      }
    } finally {
      submitting.current = false
      setSending(false)
    }
  }
  return (
    <section className="panel" aria-labelledby="conv-title">
      <h2 id="conv-title" className="panel__title">
        {t('case.conversation')}
      </h2>
      <ol className="transcript">
        {view.messages.map((message) => (
          <li key={message.id} className={['transcript__item', `from-${message.from}`, message.historical && 'is-earlier'].filter(Boolean).join(' ')}>
            <p className="transcript__meta">
              <span>{message.sentBy ?? t(`case.from.${message.from}`)}</span>
              {message.earlierWorkCheckFeedback && <span className="quiet">{t('case.earlierWorkCheck')}</span>}
              {message.historical && <span className="quiet">{t('case.earlier')}</span>}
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
      <form className="inline-form" onSubmit={(event) => void submit(event)}>
        <label className="visually-hidden" htmlFor="staff-message">
          {t('case.messagePlaceholder')}
        </label>
        <input id="staff-message" ref={composer} className="input" value={draft} readOnly={!!pending.current}
          onChange={(event) => setDraft(event.target.value)} placeholder={t('case.messagePlaceholder')} maxLength={2000} />
        <button type="submit" className="btn btn--secondary" disabled={busy || sending || !draft.trim()}>
          {t(callError ? 'common.retry' : 'common.send')}
        </button>
      </form>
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
