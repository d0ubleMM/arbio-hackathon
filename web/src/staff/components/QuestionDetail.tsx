import { chosenOption, declinesApproval } from '../../../../src/core/call-out-choice'
import { quoteWindowAvailable } from '../../../../src/core/quote-window'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import type { FactValue, Money, OkResponse, QuestionCard, StaffAnswerDraft, StaffAnswerRequest, StaffInterpretRequest } from '@core/contracts'
import { api, type ApiResult } from '../../api/client'
import { mediaOf } from '../../api/extensions'
import { isSessionLost } from '../../api/scope'
import { useMediaUrl } from '../../app/context'
import { formatMoney, formatSince, formatWindow, questionContextLine } from '../../app/format'
import { errorText, useI18n } from '../../app/i18n'
import { IconCheck } from '../../app/icons'
import type { CaptureResult } from '../../capture/devices'
import { PushToTalkButton, shortcutTargetVisible } from '../../capture/PushToTalkButton'
import { previewDictation } from '../../capture/previewDictation'
import type { OnRecordingStart } from '../../capture/usePushToTalk'
import { FindingImage } from '../../guest/components/FindingImage'
import { approvalAmount, scopeChoices, storeFor, suggestedScope, type ScopeChoice } from '../logic'
import { ContactCallPanel } from './ContactCallPanel'
import { TeamChip } from './Chips'
import { waitingText } from './QuestionQueue'

interface Props {
  question: QuestionCard
  now: Date
  quoteTime: number
  voicePending: boolean
  caseHref: (caseId: string) => string
  demo: boolean
  onCallAccept?: (call: string) => Promise<ApiResult<OkResponse>>
  onInterpret: (input: StaffInterpretRequest) => Promise<ApiResult<StaffAnswerDraft>>
  onAnswer: (request: StaffAnswerRequest) => Promise<ApiResult<OkResponse>>
  onRequestQuote: () => Promise<ApiResult<OkResponse>>
  onSignedOut: () => void
}

type QuoteOption = NonNullable<QuestionCard['quoteOptions']>[number]

interface Draft {
  via: StaffAnswerRequest['via']
  answerText: string
  understoodAs: string
  value?: FactValue
  decision?: 'approve' | 'reject'
  amount?: Money
  callOutChoice?: boolean
  quote?: QuoteOption
  quoteDecision?: 'decline' | 'manual'
  suggestedAs?: 'fact' | 'precedent' | 'none'
}

type Mode = 'idle' | 'typing' | 'transcribing' | 'transcript' | 'interpreting' | 'draft' | 'saving'
const MAX_DICTATION_CHARS = 2000

function typingInField(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  return !!element && (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT' || element.isContentEditable)
}

/** Centre column: the question in one sentence, why, context, the proposal, and the answer flow. */
export function QuestionDetail(props: Props) {
  const {question, now, demo, caseHref, onCallAccept} = props
  if (question.contactCall && !demo && onCallAccept) return (
    <ContactCallPanel question={question} task={question.contactCall} now={now} caseHref={caseHref} onAccept={onCallAccept}/>
  )
  return <StandardQuestionDetail {...props}/>
}

function StandardQuestionDetail({ question, now, quoteTime, voicePending, caseHref, demo, onInterpret, onAnswer, onRequestQuote, onSignedOut }: Props) {
  const { t, lang } = useI18n()
  const mediaUrl = useMediaUrl()
  const transcribe = api.staffDictation
  const [mode, setMode] = useState<Mode>('idle')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [text, setText] = useState('')
  const [listening, setListening] = useState(false)
  const [partial, setPartial] = useState('')
  const finalPass = useRef<AbortController | null>(null)
  const quoteInFlight = useRef(false)
  const transcriptLabel = useRef<HTMLSpanElement>(null)
  const caption = useRef<HTMLParagraphElement>(null)
  const choices = scopeChoices(question.scopeHint)
  const [scope, setScope] = useState<ScopeChoice>(choices[0]!)
  const [error, setError] = useState<string | null>(null)
  const article = useRef<HTMLElement>(null)
  const proposalRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const submitting = useRef(false)
  const [requestingQuote, setRequestingQuote] = useState(false)
  const [requestedQuote, setRequestedQuote] = useState<QuestionCard | null>(null)
  const approvalRef = useRef<HTMLButtonElement>(null)
  const approval = question.kind === 'approval'
  const directProposal = question.kind === 'knowledge' && !question.amount && !question.afterHoursCallOut
  const directSaving = mode === 'saving' && !draft
  const media = mediaOf(question)
  const amount = draft?.quote ? draft.quote.cost : draft ? approvalAmount(question, draft) : undefined
  const pickedCallOut = draft?.callOutChoice === true
  const quoteOptions = question.quoteOptions
  const availableQuotes = quoteOptions?.filter((option) => quoteWindowAvailable(option.window, quoteTime))
  const expiredOffer = Boolean(quoteOptions?.length && !availableQuotes?.length)
  const waitingForQuote = question.awaitingOffer || requestedQuote === question
  const canRequestQuote = question.canRequestQuote && requestedQuote !== question
  const inQuoteFlow = waitingForQuote || quoteOptions !== undefined
  const plainAnswer = !waitingForQuote && !requestingQuote && quoteOptions === undefined
  const quoteStillOffered = (quote: QuoteOption) => !waitingForQuote && Boolean(availableQuotes?.some((option) =>
    option.label === quote.label && option.window.from === quote.window.from &&
    option.window.to === quote.window.to && option.cost?.currency === quote.cost?.currency &&
    option.cost?.amountMinor === quote.cost?.amountMinor
  ))
  const manualChoiceAvailable = (answerText: string) =>
    !waitingForQuote && quoteOptions?.length === 0 && Boolean(question.options?.includes(answerText))
  const quoteDraftCurrent = !draft?.quote && !draft?.quoteDecision ||
    (draft.quote ? quoteStillOffered(draft.quote) : draft.quoteDecision === 'decline'
      ? inQuoteFlow : manualChoiceAvailable(draft.answerText))
  const eligible = (answer: Draft) => {
    if (demo || quoteInFlight.current) return false
    if (answer.quote || answer.quoteDecision) return quoteDraftCurrent
    if (!plainAnswer || (approval && !answer.decision)) return false
    if (!answer.callOutChoice) return true
    const capturedCost = answer.amount
    return Boolean(question.afterHoursCallOut && question.options?.includes(answer.answerText) &&
      capturedCost?.currency === question.amount?.currency && capturedCost?.amountMinor === question.amount?.amountMinor)
  }
  const canConfirm = draft != null && eligible(draft)

  const requestQuote = async () => {
    if (quoteInFlight.current || submitting.current || listening || !canRequestQuote) return
    quoteInFlight.current = true
    setRequestingQuote(true)
    setError(null)
    const result = await onRequestQuote()
    quoteInFlight.current = false
    setRequestingQuote(false)
    if (result.ok && result.data?.ok === true) {
      setRequestedQuote(question)
      setDraft(null)
      setMode('idle')
    } else setError(result.ok ? (result.data?.reason ?? t('err.invalid_request')) : errorText(t, result.error))
  }

  const declineQuote = () => {
    const answer = t('staff.quoteDecline')
    setDraft({ via: 'tap', answerText: answer, understoodAs: answer, decision: 'reject', quoteDecision: 'decline' })
    setError(null)
    setMode('draft')
  }

  const takeManualQuoteAction = (answer: string) => {
    setDraft({ via: 'tap', answerText: answer, understoodAs: answer, quoteDecision: 'manual' })
    setError(null)
    setMode('draft')
  }

  const takeQuote = (quote: QuoteOption) => {
    setDraft({
      via: 'tap',
      answerText: quote.label,
      understoodAs: quote.label,
      decision: 'approve',
      amount: quote.cost,
      quote,
    })
    setError(null)
    setMode('draft')
  }

  const fromProposal = (answer: string, explicitOption = false): Draft => {
    const next: Draft = {
      via: 'tap',
      answerText: answer,
      understoodAs: answer,
      value: question.kind === 'knowledge' ? answer : undefined,
      amount: question.amount,
    }
    if (approval && explicitOption) {
      if (declinesApproval(answer)) next.decision = 'reject'
      else if (question.afterHoursCallOut && chosenOption(question, next)) next.decision = 'approve'
      if (question.afterHoursCallOut && next.decision) next.callOutChoice = true
    }
    return next
  }

  const take = (answer: string, explicitOption = false) => {
    setDraft(fromProposal(answer, explicitOption))
    setError(null)
    setMode('draft')
  }

  const interpret = async (input: StaffInterpretRequest, via: Draft['via']) => {
    setMode('interpreting')
    setError(null)
    const result = await onInterpret(input)
    const d = result.ok ? result.data : undefined
    if (!d || typeof d.answerText !== 'string' || typeof d.understoodAs !== 'string' || !d.suggestedStore) {
      setError(t('staff.interpretFailed'))
      setMode(via === 'voice' ? 'transcript' : 'typing')
      return
    }
    setDraft({ via, answerText: d.answerText, understoodAs: d.understoodAs, value: d.value, decision: d.decision, amount: d.amount ?? question.amount, suggestedAs: d.suggestedStore.as })
    setMode('draft')
  }

  const onRecordingStart: OnRecordingStart = (signal, source) => {
    setPartial('')
    setError(null)
    setListening(true)
    signal.addEventListener('abort', () => setListening(false), { once: true })
    if (source) void previewDictation(source, signal, async blob => {
      const result = await transcribe(blob, lang, true, signal)
      if (signal.aborted) return
      if (!result.ok && isSessionLost(result.error)) onSignedOut()
      else if (result.ok && typeof result.data?.text === 'string' && result.data.text) {
        setPartial(previous => [previous, result.data.text].filter(Boolean).join(' '))
      }
    }).catch(() => { /* The complete take is available on release. */ })
  }

  const onVoice = async ({ blob }: CaptureResult) => {
    const take = new AbortController()
    finalPass.current = take
    setMode('transcribing')
    try {
      const result = await transcribe(blob, lang, false, take.signal)
      if (take.signal.aborted) return
      if (!result.ok && isSessionLost(result.error)) {
        onSignedOut()
        return
      }
      const line = result.ok && typeof result.data?.text === 'string' ? result.data.text.trim() : undefined
      if (!line) {
        setError(t(line === '' ? 'staff.noSpeech' : 'staff.transcriptionFailed'))
        setMode('idle')
        return
      }
      setText(line)
      setMode('transcript')
    } catch {
      if (!take.signal.aborted) {
        setError(t('staff.transcriptionFailed'))
        setMode('idle')
      }
    } finally {
      if (finalPass.current === take) finalPass.current = null
    }
  }

  useEffect(() => () => finalPass.current?.abort(), [])
  useEffect(() => {
    if (!listening || !caption.current) return
    caption.current.parentElement?.scrollIntoView({ block: 'nearest' })
    caption.current.scrollTop = caption.current.scrollHeight
  }, [listening, partial])
  useEffect(() => {
    if (mode === 'transcript') transcriptLabel.current?.focus()
  }, [mode])

  const submitTyping = (event: FormEvent) => {
    event.preventDefault()
    if (text.trim() && (mode !== 'transcript' || text.length <= MAX_DICTATION_CHARS)) {
      void interpret({ text: text.trim() }, mode === 'transcript' ? 'voice' : 'text')
    }
  }

  const confirm = async (answer: Draft) => {
    if (submitting.current || !eligible(answer)) return
    submitting.current = true
    setMode('saving')
    setError(null)
    const request: StaffAnswerRequest = {
      via: answer.via,
      answerText: answer.answerText,
      understoodAs: answer.understoodAs,
      value: answer.value,
      decision: answer.decision,
      amount: answer.quote ? answer.quote.cost : answer.quoteDecision ? undefined : approvalAmount(question, answer),
      store: answer.quote || answer.quoteDecision
        ? { as: 'none', scope: { level: 'case' } }
        : storeFor(question, scope, answer.suggestedAs),
    }
    const result = await onAnswer(request)
    submitting.current = false
    if (!result.ok || result.data?.ok !== true) {
      setError(result.ok ? (result.data?.reason ?? t('err.unavailable')) :
        result.error.status === 409 && (answer.quote || answer.quoteDecision) ? t('staff.quoteChanged') : errorText(t, result.error))
      setMode(draft ? 'draft' : 'idle')
    }
  }

  // Enter takes the proposal (or confirms the restatement), Escape steps back.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (voicePending || event.defaultPrevented) return
      if (!article.current?.getClientRects().length) return
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.keyCode === 229) return
      if (typingInField(event.target) && event.key !== 'Escape') return
      const target = event.target as HTMLElement | null
      if (!target || (target !== document.body && !article.current.contains(target) && !target.closest('.qcard.is-selected'))) return
      if (event.key === 'Enter') {
        // Focus moves to Confirm after taking a proposal. A new press must authorize that next action.
        if (event.repeat || event.isComposing || event.keyCode === 229) {
          event.preventDefault()
          return
        }
        // Native controls keep their own Enter. On the list, a shortcut only acts on a visible choice.
        const native = target.closest<HTMLElement>('button, a')
        if (native && !native.classList.contains('qcard')) {
          if (!shortcutTargetVisible(native)) {
            event.preventDefault()
            native.scrollIntoView({ block: 'nearest' })
          }
          return
        }
        const control = mode === 'idle' ? proposalRef.current : mode === 'draft' ? confirmRef.current : null
        if (!control) return
        if (!shortcutTargetVisible(control)) return
        event.preventDefault()
        control.click()
      } else if (event.key === 'Escape' && (mode === 'draft' || mode === 'typing' || mode === 'transcript')) {
        event.preventDefault()
        setMode(mode === 'draft' && draft?.via === 'voice' ? 'transcript' : 'idle')
        setDraft(null)
        setError(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  useEffect(() => {
    const incompatible = mode === 'typing' || mode === 'transcribing' || mode === 'transcript' || mode === 'interpreting' ||
      (mode === 'draft' && !draft?.quote && !draft?.quoteDecision)
    const quoteUnavailable = mode === 'draft' && !quoteDraftCurrent
    if ((inQuoteFlow && incompatible) || quoteUnavailable) {
      finalPass.current?.abort()
      setText('')
      setMode('idle')
      setDraft(null)
      if (quoteUnavailable) setError(expiredOffer ? null : t(draft?.quote && !quoteWindowAvailable(draft.quote.window, quoteTime)
        ? 'staff.quoteSlotExpired' : 'staff.quoteChanged'))
    }
  }, [draft, expiredOffer, inQuoteFlow, mode, quoteDraftCurrent, quoteTime, t])

  useEffect(() => {
    if (mode === 'draft') {
      const target = canConfirm ? confirmRef : approvalRef
      target.current?.focus({ preventScroll: false })
    }
  }, [canConfirm, mode])

  return (
    <article ref={article}
      className="detail"
      aria-labelledby="detail-question"
      onKeyDown={(event) => { if (event.key === 'Enter' && event.repeat) event.preventDefault() }}
    >
      <div className="detail__meta">
        <TeamChip team={question.team} />
        {question.urgency === 'now' ? <span className="tag tag--urgent">{t('staff.urgentNow')}</span> : <span className="tag tag--quiet">{t('staff.nextShift')}</span>}
        <span className={['detail__waiting', question.waitingGuests > 0 && 'is-waiting'].filter(Boolean).join(' ')}>{waitingText(t, question.waitingGuests)}</span>
        <span className="quiet num">{formatSince(question.waitingSince, now, lang)}</span>
      </div>

      <h2 id="detail-question" tabIndex={-1} className="detail__question">
        {question.text}
      </h2>

      <section className="detail__block">
        <h3 className="detail__label">{t('staff.why')}</h3>
        <p>{question.why}</p>
      </section>

      {question.context.length > 0 && (
        <section className="detail__block">
          <h3 className="detail__label">{t('staff.context')}</h3>
          <ul className="detail__context">
            {question.context.slice(0, 4).map((line, index) => (
              <li key={index}>{questionContextLine(line, index, lang)}</li>
            ))}
          </ul>
        </section>
      )}

      {media && (media.referenceMediaId || media.guestMediaId) && (
        <section className="detail__block">
          <h3 className="detail__label">{t('staff.compare')}</h3>
          <div className="compare">
            {media.referenceMediaId && <FindingImage src={mediaUrl(media.referenceMediaId)} alt={t('staff.reference')} label={t('staff.reference')} pulse={false} />}
            {media.guestMediaId && <FindingImage src={mediaUrl(media.guestMediaId)} alt={media.label ?? t('staff.guestPhoto')} box={media.box} label={media.label ? `${t('staff.guestPhoto')}: ${media.label}` : t('staff.guestPhoto')} />}
          </div>
        </section>
      )}

      {plainAnswer && question.amount && (!question.afterHoursCallOut || !draft || amount) && (
        <p className="detail__amount">
          <span className="detail__label">{t('staff.amount')}</span> <span className="num">{formatMoney(question.amount, lang)}</span>
        </p>
      )}

      {plainAnswer && question.proposal && !(question.afterHoursCallOut && draft) && (
        <section className="proposal" aria-labelledby="proposal-title">
          <h3 id="proposal-title" className="detail__label">
            {t('staff.proposal')}
          </h3>
          <p className="proposal__answer">{question.proposal.answer}</p>
          <p className="proposal__basis">
            <span>{t('staff.basis')}:</span> {question.proposal.basis}
          </p>
          {!demo && directProposal && (mode === 'idle' || directSaving) && (
            <label className="proposal__scope">
              {t('staff.scope')}
              <select value={scope} disabled={directSaving} onChange={event => setScope(event.target.value as ScopeChoice)}>
                {choices.map(choice => <option key={choice} value={choice}>{t(`staff.scope.${choice}`)}</option>)}
              </select>
            </label>
          )}
        </section>
      )}

      {demo && <Link to="/staff" className="btn btn--primary">{lang === 'de' ? 'Aktuellen Posteingang öffnen' : 'Open current inbox'}</Link>}
      {!demo && waitingForQuote && (
        <p className="banner banner--wait" role="status">
          {t(canRequestQuote ? 'staff.quoteRetryHint' : 'staff.quoteWaiting')}
        </p>
      )}

      {!demo && canRequestQuote && mode === 'idle' && (
        <div className="answer">
          {!waitingForQuote && !expiredOffer && <p>{t('staff.quoteRequestHint')}</p>}
          <button type="button" className="btn btn--secondary" onClick={() => void requestQuote()} disabled={requestingQuote || listening}>
            {requestingQuote ? t('common.loading') : t('staff.quoteRequest')}
          </button>
        </div>
      )}

      {!demo && inQuoteFlow && mode === 'idle' && (
        <div className="answer">
          <button type="button" className="btn btn--secondary" onClick={declineQuote} disabled={requestingQuote}>
            {t('staff.quoteDecline')}
          </button>
        </div>
      )}

      {!demo && !waitingForQuote && quoteOptions && mode === 'idle' && (
        <div className="answer">
          <h3 className="detail__label">{t('staff.quoteOptions')}</h3>
          {expiredOffer && <p role="status">{t('staff.quoteExpired')}</p>}
          {quoteOptions.length === 0 && <p>{t('staff.quoteNoTerms')}</p>}
          <div className="answer__options">
            {quoteOptions.length === 0 && question.options?.map((option) => (
              <button key={option} type="button" className="btn btn--secondary" onClick={() => takeManualQuoteAction(option)}>
                {option}
              </button>
            ))}
            {availableQuotes?.map((quote) => (
              <button key={quote.label} type="button" className="btn btn--secondary" onClick={() => takeQuote(quote)}>
                <span>{quote.label}</span>
                <span>{formatWindow(quote.window, now, lang)} · {quote.cost ? formatMoney(quote.cost, lang) : t('staff.quoteNoCost')}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {!demo && plainAnswer && (mode === 'idle' || mode === 'transcribing' || mode === 'interpreting' || directSaving) && (
        <div className="answer">
          {question.options && question.options.length > 0 && (
            <div className="answer__options" role="group" aria-label={t('staff.options')}>
              {question.options.map((option) => (
                <button key={option} type="button" className="btn btn--secondary" onClick={() => take(option, true)} disabled={mode !== 'idle' || listening}>
                  {option}
                </button>
              ))}
            </div>
          )}
          <div className="answer__actions">
            {question.proposal && (
              <button ref={proposalRef} type="button" className="btn btn--primary btn--large" onClick={() => {
                const answer = question.proposal!.answer
                if (directProposal) void confirm(fromProposal(answer))
                else take(answer)
              }} disabled={mode !== 'idle' || listening}>
                {directProposal && <IconCheck />}
                {directSaving ? t('staff.handingOff') : directProposal ? t('staff.take') : t('staff.reviewProposal')}
                <kbd>Enter</kbd>
              </button>
            )}
            <PushToTalkButton variant="wide" holdKey="v" label={t('staff.dictate')} releaseLabel={t('staff.dictating')} onRecordingStart={onRecordingStart} onRecorded={onVoice} disabled={mode !== 'idle'}>
              {t('staff.dictate')}
            </PushToTalkButton>
            <button type="button" className="btn btn--secondary" onClick={() => { setText(''); setMode('typing') }} disabled={mode !== 'idle' || listening}>
              {t('staff.type')}
            </button>
          </div>
          {(listening || mode === 'transcribing') && (
            <section className="dictation-preview" aria-label={t('staff.transcript')}>
              <h3 className="detail__label"><span className="dictation-dot" aria-hidden="true" />{t('staff.transcript')}</h3>
              <p ref={caption} role="status">{partial || t(mode === 'transcribing' ? 'staff.finishingTranscript' : 'staff.listening')}</p>
              {partial && mode === 'transcribing' && <small className="quiet">{t('staff.finishingTranscript')}</small>}
            </section>
          )}
          {mode === 'interpreting' && (
            <p className="quiet" role="status">
              {t('common.loading')}
            </p>
          )}
        </div>
      )}

      {plainAnswer && (mode === 'typing' || mode === 'transcript') && (
        <form className="answer answer--typing" onSubmit={submitTyping}>
          <label className="field">
            <span className="field__label" ref={transcriptLabel} tabIndex={mode === 'transcript' ? -1 : undefined}>{t(mode === 'transcript' ? 'staff.transcript' : 'staff.typeLabel')}</span>
            <textarea className="input input--area" rows={mode === 'transcript' ? 3 : 2} value={text} onChange={(event) => setText(event.target.value)} autoFocus={mode === 'typing'} maxLength={mode === 'transcript' ? MAX_DICTATION_CHARS : 1000} aria-describedby={mode === 'transcript' ? 'transcript-hint' : undefined} />
          </label>
          {mode === 'transcript' && <p id="transcript-hint" className="field-hint">{t(text.length > MAX_DICTATION_CHARS ? 'staff.transcriptTooLong' : 'staff.checkTranscript')}</p>}
          <div className="answer__actions">
            <button type="submit" className="btn btn--primary" disabled={!text.trim() || (mode === 'transcript' && text.length > MAX_DICTATION_CHARS)}>
              {t(mode === 'transcript' ? 'staff.reviewAnswer' : 'staff.typeContinue')}
            </button>
            <button type="button" className="btn btn--secondary" onClick={() => { setMode('idle'); setError(null) }}>
              {t('common.cancel')} <kbd>Esc</kbd>
            </button>
          </div>
        </form>
      )}

      {(!waitingForQuote || draft?.quoteDecision === 'decline') && (mode === 'draft' || mode === 'saving') && draft && (
        <section className="restate" aria-labelledby="restate-title">
          <p id="restate-title" className="restate__line">
            <span className="restate__label">{t('staff.understood')}</span> {draft.understoodAs}
          </p>
          {draft.quote && (
            <p>
              {formatWindow(draft.quote.window, now, lang)} · {draft.amount ? formatMoney(draft.amount, lang) : t('staff.quoteNoCost')}
              {' · '}{t('staff.scope.case')}
            </p>
          )}
          {draft.quoteDecision && <p>{t('staff.scope.case')}</p>}
          {approval && !draft.quote && !draft.quoteDecision && !pickedCallOut && (
            <div className="segmented" role="radiogroup" aria-label={t('staff.approve')}>
              {(['approve', 'reject'] as const).map((value) => (
                <button key={value} type="button" role="radio" ref={value === 'approve' ? approvalRef : undefined} aria-checked={draft.decision === value} disabled={mode === 'saving'} className="segmented__item" onClick={() => setDraft({ ...draft, decision: value })}>
                  {value === 'approve' ? t('staff.approve') : t('staff.reject')}
                  {value === 'approve' && amount ? <span className="num"> · {formatMoney(amount, lang)}</span> : null}
                </button>
              ))}
            </div>
          )}
          {!draft.quote && !draft.quoteDecision && <fieldset className="scope-choice" disabled={mode === 'saving'}>
            <legend className="detail__label">{t('staff.scope')}</legend>
            {choices.map((choice) => (
              <label key={choice} className={['scope-choice__item', scope === choice && 'is-selected'].filter(Boolean).join(' ')}>
                <input type="radio" name="scope" value={choice} checked={scope === choice} onChange={() => setScope(choice)} />
                <span>
                  {t(`staff.scope.${choice}`)}
                  {choice !== 'case' && choice === question.scopeHint.level && <> · {question.scopeLabel}</>}
                </span>
                {choice !== 'case' && choice === suggestedScope(question.scopeHint) && (
                  <span className="scope-choice__hint">
                    {t('staff.scopeSuggested')}
                  </span>
                )}
              </label>
            ))}
          </fieldset>}
          <div className="answer__actions">
            <button ref={confirmRef} type="button" className="btn btn--primary btn--large" onClick={() => void confirm(draft)} disabled={mode === 'saving' || !canConfirm}>
              <IconCheck /> {t(mode === 'saving' ? 'staff.handingOff' : 'staff.confirm')}
              <kbd>Enter</kbd>
            </button>
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() => {
                setMode(draft.via === 'voice' ? 'transcript' : 'idle')
                setDraft(null)
              }}
              disabled={mode === 'saving'}
            >
              {t(draft.via === 'voice' ? 'staff.editTranscript' : 'common.back')} <kbd>Esc</kbd>
            </button>
          </div>
        </section>
      )}

      {error && (
        <p className="field-hint is-urgent" role="alert">
          {error}
        </p>
      )}

      <footer className="detail__foot">
        <span className="detail__cases">
          {question.caseIds.map((caseId, index) => (
            <Link key={caseId} to={caseHref(caseId)} className="link">
              {question.caseIds.length > 1 ? `${t('staff.openCase')} ${index + 1}` : t('staff.openCase')}
            </Link>
          ))}
        </span>
        {!demo && <span className="quiet detail__keys">{t('staff.keys')}</span>}
      </footer>
    </article>
  )
}
