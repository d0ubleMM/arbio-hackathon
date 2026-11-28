import { useState, type FormEvent } from 'react'
import type { GuestAnswerRequest, GuestAsk, GuestPlanCard, VerificationPurpose } from '@core/contracts'
import { formatMoney } from '../../app/format'
import { useI18n } from '../../app/i18n'
import { IconCamera, IconLive, IconVideo } from '../../app/icons'
import { PlanCard } from './PlanCard'

export type LiveState = 'idle' | 'starting' | 'unavailable'

export interface YourTurnHandlers {
  onAnswer: (request: GuestAnswerRequest) => void
  /** "Ist es das?" on a finding of the plan card; resolves to true once the server recorded it. */
  onFinding: (request: GuestAnswerRequest) => Promise<boolean>
  onCapture: (mode: 'photo' | 'video', maxVideoSeconds: number) => void
  onLive: () => void
  onPlanConfirm: (answers: Record<string, string>) => void
  onPlanCorrect: (text: string) => void
  /** Resolve to true when the code was sent / accepted. */
  onVerificationStart: (purpose: VerificationPurpose) => Promise<boolean>
  onVerificationCheck: (purpose: VerificationPurpose, code: string) => Promise<boolean>
}

interface Props extends YourTurnHandlers {
  ask: GuestAsk
  plan?: GuestPlanCard
  canStartLive: boolean
  liveState: LiveState
  busy: boolean
  error?: string | null
  now: Date
}

const DEFAULT_VIDEO_SECONDS = 45

/** The one thing we need from the guest right now, with large tap targets. */
export function YourTurn(props: Props) {
  const { t } = useI18n()
  const { ask, error } = props
  const title = ask.kind === 'plan' ? t('guest.planTitle') : t('guest.yourTurn')
  return (
    <section className="turn" aria-labelledby="turn-title">
      <p id="turn-title" className="turn__eyebrow">
        {title}
      </p>
      <AskBody {...props} />
      {error && (
        <p className="field-hint is-urgent" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}

function AskBody(props: Props) {
  const { t, lang } = useI18n()
  const { ask, busy } = props

  switch (ask.kind) {
    case 'answer':
      return <AnswerAsk ask={ask} busy={busy} onAnswer={props.onAnswer} />
    case 'media':
      return (
        <>
          <p className="turn__question">{ask.prompt}</p>
          <div className="actions actions--stack">
            <button type="button" className="btn btn--primary btn--wide" onClick={() => props.onCapture('photo', ask.maxVideoSeconds)} disabled={busy}>
              <IconCamera />
              {t('guest.takePhoto')}
            </button>
            <button type="button" className="btn btn--secondary btn--wide" onClick={() => props.onCapture('video', ask.maxVideoSeconds)} disabled={busy}>
              <IconVideo />
              {t('guest.shortVideo', { s: ask.maxVideoSeconds })}
            </button>
            {props.canStartLive && <LiveButton state={props.liveState} onLive={props.onLive} busy={busy} />}
          </div>
        </>
      )
    case 'live_session':
      return (
        <>
          <p className="turn__question">{ask.prompt}</p>
          {ask.openPoints.length > 0 && (
            <>
              <p className="turn__note">{t('guest.liveLooking')}</p>
              <ul className="turn__points">
                {ask.openPoints.map((point, index) => (
                  <li key={index}>{point}</li>
                ))}
              </ul>
            </>
          )}
          <div className="actions actions--stack">
            <LiveButton state={props.liveState} onLive={props.onLive} busy={busy} filled />
            <button type="button" className="btn btn--secondary btn--wide" onClick={() => props.onCapture('video', DEFAULT_VIDEO_SECONDS)} disabled={busy}>
              <IconVideo />
              {t('guest.shortVideo', { s: DEFAULT_VIDEO_SECONDS })}
            </button>
          </div>
        </>
      )
    case 'self_help_result':
      return (
        <>
          <p className="turn__question">{ask.question}</p>
          <div className="actions actions--pair">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => props.onAnswer({ kind: 'self_help_result', stepId: ask.stepId, worked: true })}>
              {t('guest.workedYes')}
            </button>
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => props.onAnswer({ kind: 'self_help_result', stepId: ask.stepId, worked: false })}>
              {t('guest.workedNo')}
            </button>
          </div>
        </>
      )
    case 'resolution':
      return <ResolutionAsk question={ask.question} busy={busy} onAnswer={props.onAnswer} />
    case 'plan':
      return props.plan ? (
        <PlanCard plan={props.plan} now={props.now} busy={busy} onConfirm={props.onPlanConfirm} onCorrect={props.onPlanCorrect} onFinding={props.onFinding} />
      ) : null
    case 'human_offer':
      return (
        <>
          <p className="turn__question">{ask.prompt}</p>
          <div className="actions actions--pair">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => props.onAnswer({ kind: 'human_offer', accepted: true })}>
              {t('guest.humanYes')}
            </button>
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => props.onAnswer({ kind: 'human_offer', accepted: false })}>
              {t('guest.humanNo')}
            </button>
          </div>
        </>
      )
    case 'compensation':
      return (
        <>
          <p className="turn__amount num">{formatMoney(ask.amount, lang)}</p>
          <p className="turn__question">{ask.prompt}</p>
          <div className="actions actions--pair">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => props.onAnswer({ kind: 'compensation', ruleId: ask.ruleId, accepted: true })}>
              {t('guest.compAccept')}
            </button>
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => props.onAnswer({ kind: 'compensation', ruleId: ask.ruleId, accepted: false })}>
              {t('guest.compDecline')}
            </button>
          </div>
        </>
      )
    case 'verification':
      return <VerificationAsk purpose={ask.purpose} prompt={ask.prompt} busy={busy} onStart={props.onVerificationStart} onCheck={props.onVerificationCheck} />
  }
}

function LiveButton({ state, onLive, busy, filled }: { state: LiveState; onLive: () => void; busy: boolean; filled?: boolean }) {
  const { t } = useI18n()
  if (state === 'unavailable') return <p className="field-hint">{t('guest.liveUnavailable')}</p>
  return (
    <button type="button" className={['btn', 'btn--wide', filled ? 'btn--primary' : 'btn--live'].join(' ')} onClick={onLive} disabled={busy || state === 'starting'}>
      <span className="live-mark" aria-hidden="true">
        <IconLive />
      </span>
      {state === 'starting' ? t('guest.liveStarting') : t('guest.liveCall')}
    </button>
  )
}

function AnswerAsk({ ask, busy, onAnswer }: { ask: Extract<GuestAsk, { kind: 'answer' }>; busy: boolean; onAnswer: (request: GuestAnswerRequest) => void }) {
  const { t } = useI18n()
  const options = ask.options ?? []
  const [typing, setTyping] = useState(options.length === 0)
  const [text, setText] = useState('')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const value = text.trim()
    if (value) onAnswer({ kind: 'fact', factKey: ask.factKey, value, label: value })
  }
  return (
    <>
      <p className="turn__question">{ask.question}</p>
      {options.length > 0 && (
        <div className="chips chips--stack">
          {options.map((option) => (
            <button
              key={option.id}
              type="button"
              className="chip chip--large"
              disabled={busy}
              onClick={() => onAnswer({ kind: 'fact', factKey: ask.factKey, value: option.id, label: option.label })}
            >
              {option.label}
            </button>
          ))}
          {!typing && (
            <button type="button" className="chip chip--large chip--quiet" onClick={() => setTyping(true)}>
              {t('guest.otherAnswer')}
            </button>
          )}
        </div>
      )}
      {typing && (
        <form className="inline-form" onSubmit={submit}>
          <label className="visually-hidden" htmlFor="answer-text">
            {t('guest.answerPlaceholder')}
          </label>
          <input id="answer-text" className="input" value={text} onChange={(event) => setText(event.target.value)} placeholder={t('guest.answerPlaceholder')} maxLength={500} autoFocus={options.length > 0} />
          <button type="submit" className="btn btn--primary" disabled={busy || !text.trim()}>
            {t('common.send')}
          </button>
        </form>
      )}
    </>
  )
}

function ResolutionAsk({ question, busy, onAnswer }: { question: string; busy: boolean; onAnswer: (request: GuestAnswerRequest) => void }) {
  const { t } = useI18n()
  const [notFixed, setNotFixed] = useState(false)
  const [note, setNote] = useState('')
  return (
    <>
      <p className="turn__question">{question}</p>
      {notFixed ? (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault()
            onAnswer({ kind: 'resolution', worked: false, note: note.trim() || undefined })
          }}
        >
          <label className="field">
            <span className="field__label">{t('guest.fixedNoNote')}</span>
            <textarea rows={3} value={note} onChange={(event) => setNote(event.target.value)} maxLength={1000} autoFocus />
          </label>
          <div className="actions actions--pair">
            <button type="submit" className="btn btn--primary" disabled={busy}>
              {t('common.send')}
            </button>
            <button type="button" className="btn btn--secondary" onClick={() => setNotFixed(false)}>
              {t('common.back')}
            </button>
          </div>
        </form>
      ) : (
        <div className="actions actions--pair">
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => onAnswer({ kind: 'resolution', worked: true })}>
            {t('guest.fixedYes')}
          </button>
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => setNotFixed(true)}>
            {t('guest.fixedNo')}
          </button>
        </div>
      )}
    </>
  )
}

export function VerificationAsk({
  purpose,
  prompt,
  busy,
  onStart,
  onCheck,
}: {
  purpose: VerificationPurpose
  prompt: string
  busy: boolean
  onStart: (purpose: VerificationPurpose) => Promise<boolean>
  onCheck: (purpose: VerificationPurpose, code: string) => Promise<boolean>
}) {
  const { t } = useI18n()
  const [sent, setSent] = useState(false)
  const [code, setCode] = useState('')
  const [result, setResult] = useState<'wrong' | 'ok' | null>(null)
  const [sendFailed, setSendFailed] = useState(false)
  const send = async () => {
    const started = await onStart(purpose)
    setSendFailed(!started)
    if (started) setSent(true)
  }
  const check = async (event: FormEvent) => {
    event.preventDefault()
    const ok = await onCheck(purpose, code)
    setResult(ok ? 'ok' : 'wrong')
    if (!ok) setCode('')
  }
  return (
    <>
      <p className="turn__question">{prompt}</p>
      {sendFailed && <p className="field-hint is-urgent" role="alert">{t('guest.codeUnavailable')}</p>}
      {!sent ? (
        <>
          {!prompt.trim() && <p className="turn__note">{t('guest.codeIntro')}</p>}
          <button type="button" className="btn btn--primary btn--wide" onClick={() => void send()} disabled={busy}>
            {t('guest.codeSend')}
          </button>
        </>
      ) : result === 'ok' ? (
        <p className="field-hint is-done" role="status">
          {t('guest.codeOk')}
        </p>
      ) : (
        <form className="stack" onSubmit={(event) => void check(event)}>
          <p className="turn__note" role="status">
            {t('guest.codeSent')}
          </p>
          <label className="field">
            <span className="field__label">{t('guest.codeLabel')}</span>
            <input
              className="input input--code num"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={8}
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, ''))}
              autoFocus
              aria-invalid={result === 'wrong'}
            />
          </label>
          {result === 'wrong' && (
            <p className="field-hint is-urgent" role="alert">
              {t('guest.codeWrong')}
            </p>
          )}
          <button type="submit" className="btn btn--primary btn--wide" disabled={busy || code.length < 4}>
            {t('guest.codeCheck')}
          </button>
          <button type="button" className="link-button" onClick={() => void send()} disabled={busy}>
            {t('guest.codeResend')}
          </button>
        </form>
      )}
    </>
  )
}
