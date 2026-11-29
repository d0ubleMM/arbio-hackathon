import { declinesApproval } from '../../../../src/core/call-out-choice'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import type { FactValue, Money, OkResponse, QuestionCard, StaffAnswerDraft, StaffAnswerRequest, StaffInterpretRequest } from '@core/contracts'
import type { ApiResult } from '../../api/client'
import { mediaOf } from '../../api/extensions'
import { useMediaUrl } from '../../app/context'
import { formatMoney, formatSince, questionContextLine } from '../../app/format'
import { errorText, useI18n } from '../../app/i18n'
import { IconCheck } from '../../app/icons'
import type { CaptureResult } from '../../capture/devices'
import { PushToTalkButton, shortcutTargetVisible } from '../../capture/PushToTalkButton'
import { FindingImage } from '../../guest/components/FindingImage'
import { approvalAmount, scopeChoices, storeFor, suggestedScope, type ScopeChoice } from '../logic'
import { TeamChip } from './Chips'
import { waitingText } from './QuestionQueue'

interface Props {
  question: QuestionCard
  now: Date
  caseHref: (caseId: string) => string
  onInterpret: (input: StaffInterpretRequest | Blob) => Promise<ApiResult<StaffAnswerDraft>>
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

type Mode = 'idle' | 'typing' | 'interpreting' | 'draft' | 'saving'

function typingInField(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null
  return !!element && (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA' || element.tagName === 'SELECT' || element.isContentEditable)
}

/** Centre column: the question in one sentence, why, context, the proposal, and the answer flow. */
export function QuestionDetail({ question, now, caseHref, onInterpret, onAnswer }: Props) {
  const { t, lang } = useI18n()
  const mediaUrl = useMediaUrl()
  const [mode, setMode] = useState<Mode>('idle')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [text, setText] = useState('')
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

  const interpret = async (input: StaffInterpretRequest | Blob, via: Draft['via']) => {
    setMode('interpreting')
    setError(null)
    const result = await onInterpret(input)
    if (!result.ok) {
      setError(t('staff.interpretFailed'))
      setMode(via === 'voice' ? 'idle' : 'typing')
      return
    }
    const d = result.data
    setDraft({ via, answerText: d.answerText, understoodAs: d.understoodAs, value: d.value, decision: d.decision ?? (approval ? 'approve' : undefined), amount: d.amount ?? question.amount, suggestedAs: d.suggestedStore.as })
    setMode('draft')
  }

  const onVoice = (capture: CaptureResult) => void interpret(capture.blob, 'voice')

  const submitTyping = (event: FormEvent) => {
    event.preventDefault()
    if (text.trim()) void interpret({ text: text.trim() }, 'text')
  }

  const confirm = async (answer: Draft) => {
    if (submitting.current) return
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
    if (!result.ok || !result.data.ok) {
      setError(result.ok ? (result.data.reason ?? t('err.invalid_request')) : errorText(t, result.error))
      setMode(draft ? 'draft' : 'idle')
    }
  }

  // Enter takes the proposal (or confirms the restatement), Escape steps back.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!article.current?.getClientRects().length) return
      if (event.metaKey || event.ctrlKey || event.altKey || typingInField(event.target)) return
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
      } else if (event.key === 'Escape' && (mode === 'draft' || mode === 'typing')) {
        event.preventDefault()
        setMode('idle')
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
          {directProposal && (mode === 'idle' || directSaving) && (
            <label className="proposal__scope">
              {t('staff.scope')}
              <select value={scope} disabled={directSaving} onChange={event => setScope(event.target.value as ScopeChoice)}>
                {choices.map(choice => <option key={choice} value={choice}>{t(`staff.scope.${choice}`)}</option>)}
              </select>
            </label>
          )}
        </section>
      )}

      {(mode === 'idle' || mode === 'interpreting' || directSaving) && (
        <div className="answer">
          {question.options && question.options.length > 0 && (
            <div className="answer__options" role="group" aria-label={t('staff.options')}>
              {question.options.map((option) => (
                <button key={option} type="button" className="btn btn--secondary" onClick={() => take(option)} disabled={mode !== 'idle'}>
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
              }} disabled={mode !== 'idle'}>
                {directProposal && <IconCheck />}
                {directSaving ? t('staff.handingOff') : directProposal ? t('staff.take') : t('staff.reviewProposal')}
                <kbd>Enter</kbd>
              </button>
            )}
            <PushToTalkButton variant="wide" holdKey="v" label={t('staff.dictate')} onRecorded={onVoice} disabled={mode !== 'idle'}>
              {t('staff.dictate')}
            </PushToTalkButton>
            <button type="button" className="btn btn--secondary" onClick={() => setMode('typing')} disabled={mode !== 'idle'}>
              {t('staff.type')}
            </button>
          </div>
          {mode === 'interpreting' && (
            <p className="quiet" role="status">
              {t('common.loading')}
            </p>
          )}
        </div>
      )}

      {mode === 'typing' && (
        <form className="answer answer--typing" onSubmit={submitTyping}>
          <label className="field">
            <span className="field__label">{t('staff.typeLabel')}</span>
            <textarea className="input input--area" rows={2} value={text} onChange={(event) => setText(event.target.value)} autoFocus maxLength={1000} />
          </label>
          <div className="answer__actions">
            <button type="submit" className="btn btn--primary" disabled={!text.trim()}>
              {t('staff.typeContinue')}
            </button>
            <button type="button" className="btn btn--secondary" onClick={() => setMode('idle')}>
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
            <button ref={confirmRef} type="button" className="btn btn--primary btn--large" onClick={() => void confirm(draft)} disabled={mode === 'saving'}>
              <IconCheck /> {t(mode === 'saving' ? 'staff.handingOff' : 'staff.confirm')}
              <kbd>Enter</kbd>
            </button>
            <button
              type="button"
              className="btn btn--secondary"
              onClick={() => {
                setMode('idle')
                setDraft(null)
              }}
              disabled={mode === 'saving'}
            >
              {t('common.back')} <kbd>Esc</kbd>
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
        <span className="quiet detail__keys">{t('staff.keys')}</span>
      </footer>
    </article>
  )
}
