import { declinesApproval } from '../../../../src/core/call-out-choice'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import type { FactValue, Money, OkResponse, QuestionCard, StaffAnswerDraft, StaffAnswerRequest, StaffInterpretRequest } from '@core/contracts'
import { api, type ApiResult } from '../../api/client'
import { mediaOf } from '../../api/extensions'
import { useMediaUrl } from '../../app/context'
import { formatMoney, formatSince, questionContextLine } from '../../app/format'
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
  caseHref: (caseId: string) => string
  demo: boolean
  onCallAccept?: (call: string) => Promise<ApiResult<OkResponse>>
  onInterpret: (input: StaffInterpretRequest) => Promise<ApiResult<StaffAnswerDraft>>
  onAnswer: (request: StaffAnswerRequest) => Promise<ApiResult<OkResponse>>
}

interface Draft {
  via: StaffAnswerRequest['via']
  answerText: string
  understoodAs: string
  value?: FactValue
  decision?: 'approve' | 'reject'
  amount?: Money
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

function StandardQuestionDetail({ question, now, caseHref, demo, onInterpret, onAnswer }: Props) {
  const { t, lang } = useI18n()
  const mediaUrl = useMediaUrl()
  const transcribe = api.staffDictation
  const [mode, setMode] = useState<Mode>('idle')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [text, setText] = useState('')
  const [listening, setListening] = useState(false)
  const [partial, setPartial] = useState('')
  const finalPass = useRef<AbortController | null>(null)
  const transcriptLabel = useRef<HTMLSpanElement>(null)
  const caption = useRef<HTMLParagraphElement>(null)
  const choices = scopeChoices(question.scopeHint)
  const [scope, setScope] = useState<ScopeChoice>(choices[0]!)
  const [error, setError] = useState<string | null>(null)
  const article = useRef<HTMLElement>(null)
  const proposalRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const submitting = useRef(false)
  const approval = question.kind === 'approval'
  const directProposal = question.kind === 'knowledge' && !question.amount && !question.afterHoursCallOut
  const directSaving = mode === 'saving' && !draft
  const media = mediaOf(question)
  const amount = draft ? approvalAmount(question,draft) : undefined
  const pickedCallOut = question.afterHoursCallOut && draft?.via === 'tap' && question.options?.includes(draft.answerText)

  const fromProposal = (answer: string): Draft => ({
    via: 'tap',
    answerText: answer,
    understoodAs: answer,
    value: question.kind === 'knowledge' ? answer : undefined,
    decision: approval ? (declinesApproval(answer) ? 'reject' : 'approve') : undefined,
    amount: question.amount,
  })

  const take = (answer: string) => {
    setDraft(fromProposal(answer))
    setError(null)
    setMode('draft')
  }

  const interpret = async (input: StaffInterpretRequest, via: Draft['via']) => {
    setMode('interpreting')
    setError(null)
    const result = await onInterpret(input)
    if (!result.ok) {
      setError(t('staff.interpretFailed'))
      setMode(via === 'voice' ? 'transcript' : 'typing')
      return
    }
    const d = result.data
    setDraft({ via, answerText: d.answerText, understoodAs: d.understoodAs, value: d.value, decision: d.decision ?? (approval && via !== 'voice' ? 'approve' : undefined), amount: d.amount ?? question.amount, suggestedAs: d.suggestedStore.as })
    setMode('draft')
  }

  const onRecordingStart: OnRecordingStart = (signal, source) => {
    setPartial('')
    setError(null)
    setListening(true)
    signal.addEventListener('abort', () => setListening(false), { once: true })
    if (source) void previewDictation(source, signal, async blob => {
      const result = await transcribe(blob, lang, true, signal)
      if (!signal.aborted && result.ok && result.data.text) {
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
      if (!result.ok || !result.data.text.trim()) {
        setError(t(result.ok ? 'staff.noSpeech' : 'staff.transcriptionFailed'))
        setMode('idle')
        return
      }
      setText(result.data.text.trim())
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
    if (submitting.current || (approval && !answer.decision)) return
    submitting.current = true
    setMode('saving')
    setError(null)
    const request: StaffAnswerRequest = {
      via: answer.via,
      answerText: answer.answerText,
      understoodAs: answer.understoodAs,
      value: answer.value,
      decision: answer.decision,
      amount: approvalAmount(question, answer),
      store: storeFor(question, scope, answer.suggestedAs),
    }
    const result = await onAnswer(request)
    submitting.current = false
    if (!result.ok || result.data?.ok !== true) {
      setError(result.ok ? (result.data?.reason ?? t('err.unavailable')) : errorText(t, result.error))
      setMode(draft ? 'draft' : 'idle')
    }
  }

  // Enter takes the proposal (or confirms the restatement), Escape steps back.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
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
    if (mode === 'draft') confirmRef.current?.focus({ preventScroll: false })
  }, [mode])

  return (
    <article ref={article} className="detail" aria-labelledby="detail-question">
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

      {question.amount && (!question.afterHoursCallOut || !draft || amount) && (
        <p className="detail__amount">
          <span className="detail__label">{t('staff.amount')}</span> <span className="num">{formatMoney(question.amount, lang)}</span>
        </p>
      )}

      {question.proposal && !(question.afterHoursCallOut && draft) && (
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
      {!demo && (mode === 'idle' || mode === 'transcribing' || mode === 'interpreting' || directSaving) && (
        <div className="answer">
          {question.options && question.options.length > 0 && (
            <div className="answer__options" role="group" aria-label={t('staff.options')}>
              {question.options.map((option) => (
                <button key={option} type="button" className="btn btn--secondary" onClick={() => take(option)} disabled={mode !== 'idle' || listening}>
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

      {(mode === 'typing' || mode === 'transcript') && (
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

      {(mode === 'draft' || mode === 'saving') && draft && (
        <section className="restate" aria-labelledby="restate-title">
          <p id="restate-title" className="restate__line">
            <span className="restate__label">{t('staff.understood')}</span> {draft.understoodAs}
          </p>
          {approval && !pickedCallOut && (
            <div className="segmented" role="radiogroup" aria-label={t('staff.approve')}>
              {(['approve', 'reject'] as const).map((value) => (
                <button key={value} type="button" role="radio" aria-checked={draft.decision === value} disabled={mode === 'saving'} className="segmented__item" onClick={() => setDraft({ ...draft, decision: value })}>
                  {value === 'approve' ? t('staff.approve') : t('staff.reject')}
                  {value === 'approve' && amount ? <span className="num"> · {formatMoney(amount, lang)}</span> : null}
                </button>
              ))}
            </div>
          )}
          <fieldset className="scope-choice" disabled={mode === 'saving'}>
            <legend className="detail__label">{t('staff.scope')}</legend>
            {choices.map((choice) => (
              <label key={choice} className={['scope-choice__item', scope === choice && 'is-selected'].filter(Boolean).join(' ')}>
                <input type="radio" name="scope" value={choice} checked={scope === choice} onChange={() => setScope(choice)} />
                <span>{t(`staff.scope.${choice}`)}</span>
                {choice !== 'case' && choice === suggestedScope(question.scopeHint) && (
                  <span className="scope-choice__hint">
                    {t('staff.scopeSuggested')}: {question.scopeLabel}
                  </span>
                )}
              </label>
            ))}
          </fieldset>
          <div className="answer__actions">
            <button ref={confirmRef} type="button" className="btn btn--primary btn--large" onClick={() => void confirm(draft)} disabled={mode === 'saving' || (approval && !draft.decision)}>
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
