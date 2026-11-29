import { useEffect, useState } from 'react'
import { formatMoney } from '../app/format'
import { Feedback } from './Common'
import { HttpError, post, useAction, type Language, type PilotQuestion, type ServiceAction, type ServiceVoucher, type Text } from './api'

type CaseActions = { api: string; language: Language; t: Text; refresh: () => Promise<void> }

const actions: Record<ServiceAction, [string, string]> = {
  approve: ['Freigeben', 'Approve'],
  reject: ['Ablehnen', 'Reject'],
  offer: ['Gutschein anbieten', 'Offer voucher'],
  done: ['Als erledigt markieren', 'Mark as done'],
}

export function StaffServiceQuestions({ questions, api, language, t, refresh }: CaseActions & { questions: PilotQuestion[] }) {
  const action = useAction()
  const pending = questions.filter(question => question.service)
  if (!pending.length) return null
  async function answer(question: PilotQuestion, choice: ServiceAction) {
    try {
      await post(api + '/service/questions/' + encodeURIComponent(question.id), { action: choice }, true)
    } finally {
      await refresh()
    }
  }
  return <section className="pl-panel">
    <h2>{t('Offene Serviceaufgaben', 'Open service tasks')}</h2>
    <ul className="pl-tasklist">{pending.map(question => <li key={question.id}>
      <div>
        <p>{question.text}</p>
        {question.service?.amount && <p>{formatMoney(question.service.amount, language)}</p>}
        <div className="pl-actions">{question.service?.actions.map(choice =>
          <button key={choice} type="button" className="pl-button" disabled={action.busy}
            onClick={() => void action.run(() => answer(question, choice))}>{t(...actions[choice])}</button>)}</div>
      </div>
    </li>)}</ul>
    <Feedback t={t} error={action.error}/>
  </section>
}

export function GuestServiceVoucher({ voucher, api, language, t, refresh }: CaseActions & { voucher: ServiceVoucher }) {
  const action = useAction()
  const [challenge, setChallenge] = useState<{ challengeId: string; expiresAt: string }>()
  const [expired, setExpired] = useState(false)
  const [code, setCode] = useState('')
  const base = api + '/service/voucher'
  useEffect(() => {
    if (!challenge || voucher.status !== 'offered') return
    const timer = window.setTimeout(() => {
      setChallenge(undefined)
      setCode('')
      setExpired(true)
    }, Math.max(0, Date.parse(challenge.expiresAt) - Date.now()))
    return () => window.clearTimeout(timer)
  }, [challenge, voucher.status])
  async function decide(accepted: boolean) {
    try {
      await post(base, { accepted })
    } finally {
      await refresh()
    }
  }
  async function requestCode() {
    try {
      const result = await post<{ challengeId: string; expiresAt: string }>(base + '/verification/start', {})
      setCode('')
      setExpired(false)
      setChallenge(result)
    } finally {
      await refresh()
    }
  }
  async function verify() {
    if (!challenge) return
    try {
      await post(base + '/verification/check', { challengeId: challenge.challengeId, code })
      setChallenge(undefined)
      setCode('')
    } catch (error) {
      if (error instanceof HttpError && (['invalid_challenge', 'challenge_expired', 'attempts_exhausted', 'offer_changed']
        .includes(error.code ?? '') || (error.code === 'wrong_code' && error.status === 429))) {
        setChallenge(undefined)
        setCode('')
      }
      throw error
    } finally {
      await refresh()
    }
  }
  const amount = formatMoney(voucher.amount, language)
  return <section className="pl-panel callout">
    <h2>{t('Dein Gutschein', 'Your voucher')} · {amount}</h2>
    {voucher.status === 'offered' ? <>
      {expired && !voucher.canAccept && voucher.verificationAvailable &&
        <p role="status">{t('Der Code ist abgelaufen. Du kannst jetzt einen neuen anfordern.',
          'The code has expired. You can request a new one.')}</p>}
      <div className="pl-actions">
        {voucher.canAccept && <button type="button" className="pl-button solid" disabled={action.busy}
          onClick={() => void action.run(() => decide(true))}>{t('Gutschein annehmen', 'Accept voucher')}</button>}
        {!voucher.canAccept && voucher.verificationAvailable && !challenge && <button type="button" className="pl-button" disabled={action.busy}
          onClick={() => void action.run(requestCode)}>{t('Bestätigungscode anfordern', 'Request verification code')}</button>}
        <button type="button" className="pl-button" disabled={action.busy}
          onClick={() => void action.run(() => decide(false))}>{t('Gutschein ablehnen', 'Decline voucher')}</button>
      </div>
      {!voucher.canAccept && (voucher.verificationAvailable
        ? challenge && <form onSubmit={event => { event.preventDefault(); void action.run(verify) }}>
            <label>{t('Code für diese Buchung', 'Code for this booking')}
              <input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={code} required
                onChange={event => setCode(event.target.value.trim())}/>
            </label>
            <button type="submit" className="pl-button solid" disabled={action.busy || !/^[0-9]{6}$/.test(code)}>
              {t('Code bestätigen und Gutschein annehmen', 'Verify code and accept voucher')}
            </button>
          </form>
        : <p>{t('Bitte wende dich zur Annahme an das Serviceteam.', 'Contact the service team to accept this voucher.')}</p>)}
    </> : <p role="status">{voucher.status === 'accepted' ? t('Gutschein angenommen.', 'Voucher accepted.')
      : t('Gutschein abgelehnt.', 'Voucher declined.')}</p>}
    <Feedback t={t} error={action.error}/>
  </section>
}
