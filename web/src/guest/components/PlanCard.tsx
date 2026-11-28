import { useState } from 'react'
import type { GuestAnswerRequest, GuestPlanCard } from '@core/contracts'
import { formatWindow } from '../../app/format'
import { useMediaUrl } from '../../app/context'
import { useI18n } from '../../app/i18n'
import { IconCheck } from '../../app/icons'
import { findingAnswer, findingKey, findingVerdict, type FindingVerdict } from '../logic'
import { FindingImage } from './FindingImage'

interface Props {
  plan: GuestPlanCard
  now: Date
  busy: boolean
  onConfirm: (answers: Record<string, string>) => void
  onCorrect: (text: string) => void
  /** Records one "Ist es das?" answer on the server (GuestAnswerRequest kind 'finding'). */
  onFinding: (request: GuestAnswerRequest) => Promise<boolean>
}

/** "So habe ich es verstanden / Das passiert jetzt / Das brauche ich von dir", then confirm or change. */
export function PlanCard({ plan, now, busy, onConfirm, onCorrect, onFinding }: Props) {
  const { t, lang } = useI18n()
  const mediaUrl = useMediaUrl()
  const [answers, setAnswers] = useState<Record<string, string>>({})
  // The guest's answers on this page, by finding; the server's recorded answer (finding.confirmed) shows otherwise.
  const [verdicts, setVerdicts] = useState<Record<string, FindingVerdict | null>>({})
  const [changing, setChanging] = useState(false)
  const [text, setText] = useState('')
  const [hint, setHint] = useState(false)

  const unanswered = plan.asks.filter((ask) => ask.options?.length && !answers[ask.id])
  const rejected = plan.findings.filter((finding) => findingVerdict(finding, verdicts) === 'no')

  const answerFinding = (finding: GuestPlanCard['findings'][number], verdict: FindingVerdict) => {
    const key = findingKey(finding)
    setVerdicts((v) => ({ ...v, [key]: verdict }))
    // Not recorded (the error shows on the card): ask again instead of showing an answer the server does not have.
    void onFinding(findingAnswer(finding, verdict === 'yes')).then((recorded) => {
      if (!recorded) setVerdicts(({ [key]: _, ...rest }) => rest)
    })
  }

  const confirm = () => {
    if (rejected.length) {
      onCorrect(rejected.map((finding) => t('guest.findingCorrection', { label: finding.label })).join(' '))
      return
    }
    if (unanswered.length) {
      setHint(true)
      return
    }
    onConfirm(answers)
  }

  return (
    <div className="plan">
      <section className="plan__section">
        <h3 className="plan__heading">{t('guest.planUnderstood')}</h3>
        <ul className="plan__list">
          {plan.understanding.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      </section>

      {plan.findings.length > 0 && (
        <section className="plan__section">
          <h3 className="plan__heading">{t('guest.findings')}</h3>
          <ul className="findings">
            {plan.findings.map((finding) => {
              const verdict = findingVerdict(finding, verdicts)
              return (
                <li key={findingKey(finding)} className={['finding', verdict && `is-${verdict}`].filter(Boolean).join(' ')}>
                  <FindingImage src={mediaUrl(finding.mediaId)} alt={finding.label} box={finding.box} />
                  <div className="finding__body">
                    <p className="finding__label">
                      {finding.label}
                      {finding.room && <span className="quiet"> · {finding.room}</span>}
                    </p>
                    {verdict ? (
                      <p className={['finding__verdict', verdict === 'yes' ? 'is-done' : 'is-wait'].join(' ')}>
                        {verdict === 'yes' ? t('guest.findingConfirmed') : t('guest.findingRejected')}
                        <button type="button" className="link-button link-button--small" onClick={() => setVerdicts((v) => ({ ...v, [findingKey(finding)]: null }))}>
                          {t('guest.planChange')}
                        </button>
                      </p>
                    ) : (
                      <div className="finding__ask" role="group" aria-label={`${t('guest.isItThis')} ${finding.label}`}>
                        <span>{t('guest.isItThis')}</span>
                        <button type="button" className="chip" onClick={() => answerFinding(finding, 'yes')} disabled={busy}>
                          {t('guest.findingYes')}
                        </button>
                        <button type="button" className="chip" onClick={() => answerFinding(finding, 'no')} disabled={busy}>
                          {t('guest.findingNo')}
                        </button>
                      </div>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      <section className="plan__section">
        <h3 className="plan__heading">{t('guest.planNext')}</h3>
        <ol className="plan__steps">
          {plan.steps.map((step, index) => (
            <li key={index}>
              <span>{step.label}</span>
              {step.window && <span className="plan__window num">{formatWindow(step.window, now, lang)}</span>}
            </li>
          ))}
        </ol>
      </section>

      {plan.asks.length > 0 && (
        <section className="plan__section">
          <h3 className="plan__heading">{t('guest.planNeed')}</h3>
          {plan.asks.map((ask) => (
            <fieldset key={ask.id} className="plan__ask">
              <legend>{ask.question}</legend>
              <div className="chips">
                {(ask.options ?? []).map((option) => {
                  const selected = answers[ask.id] === option.id
                  return (
                    <button
                      key={option.id}
                      type="button"
                      className={['chip', 'chip--large', selected && 'is-selected'].filter(Boolean).join(' ')}
                      aria-pressed={selected}
                      onClick={() => {
                        setAnswers((a) => ({ ...a, [ask.id]: option.id }))
                        setHint(false)
                      }}
                    >
                      {selected && <IconCheck size={18} />}
                      {option.label}
                    </button>
                  )
                })}
              </div>
            </fieldset>
          ))}
          {hint && unanswered.length > 0 && (
            <p className="field-hint is-wait" role="alert">
              {t('guest.planChooseFirst')}
            </p>
          )}
        </section>
      )}

      {changing ? (
        <form
          className="plan__change"
          onSubmit={(event) => {
            event.preventDefault()
            if (text.trim()) onCorrect(text.trim())
          }}
        >
          <label className="field">
            <span className="field__label">{t('guest.planChangeLabel')}</span>
            <textarea rows={3} value={text} onChange={(event) => setText(event.target.value)} maxLength={1000} autoFocus />
          </label>
          <div className="actions">
            <button type="submit" className="btn btn--primary" disabled={busy || !text.trim()}>
              {t('guest.planChangeSend')}
            </button>
            <button type="button" className="btn btn--secondary" onClick={() => setChanging(false)}>
              {t('common.back')}
            </button>
          </div>
        </form>
      ) : (
        <div className="actions actions--stack">
          <button type="button" className="btn btn--primary btn--wide" onClick={confirm} disabled={busy}>
            {rejected.length ? t('guest.planChangeSend') : t('guest.planConfirm')}
          </button>
          <button type="button" className="btn btn--secondary btn--wide" onClick={() => setChanging(true)} disabled={busy}>
            {t('guest.planChange')}
          </button>
        </div>
      )}
    </div>
  )
}
