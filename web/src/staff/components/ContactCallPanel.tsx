import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import type { ContactCallTask, ContactCallView, OkResponse, QuestionCard } from '@core/contracts'
import { contactCallRequest, type ApiResult } from '../../api/client'
import { formatSince, questionContextLine } from '../../app/format'
import { useI18n } from '../../app/i18n'
import { IconCheck, IconLive, IconMic, IconPhone, IconSpark } from '../../app/icons'
import {
  activateContactSession,
  openContactSession,
  releaseContactSession,
  useContactSession,
} from '../contact-session'
import { TeamChip } from './Chips'
import { waitingText } from './QuestionQueue'
import './contact-call.css'

type Props = {
  question: QuestionCard
  task: ContactCallTask
  now: Date
  caseHref: (id: string) => string
  onAccept: (id: string) => Promise<ApiResult<OkResponse>>
}
const active = new Set(['dialing', 'ringing', 'connected', 'listening', 'processing'])

export function ContactCallPanel({ question, task, now, caseHref, onAccept }: Props) {
  const { lang, t } = useI18n()
  const l = (de: string, en: string) => (lang === 'de' ? de : en)
  const q = question.questionId
  const [view, setView] = useState<ContactCallView>()
  const [contact, setContact] = useState(task.contacts.length === 1 ? task.contacts[0]!.id : '')
  const [speaker, setSpeaker] = useState(false)
  const [code, setCode] = useState('')
  const [consent, setConsent] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const activeSession = useContactSession()
  const local = activeSession?.question === q ? activeSession : null
  const interrupted = local?.interrupted
  useEffect(() => {
    if (local?.view) setView(local.view)
  }, [local?.view])
  const alive = useRef(false),
    lock = useRef(false),
    revision = useRef(0)
  const call = view?.call
  const state = call?.state
  const live = !!state && active.has(state)
  const reviewing = state === 'review' && !!call?.review
  const line = view?.nativeContacts.find((p) => p.id === contact)
  const native = !!line && !speaker
  const ready = !!view && (!task.contacts.length || !!contact)
  const polling =
    (!!call && live && (call.mode === 'whatsapp' || !call.mine)) ||
    view?.nativeContacts.some((p) => p.permission === 'pending' || p.permission === 'unconfirmed')
  const lostText = l(
    'Das Mikrofon oder die Übertragung wurde unterbrochen. Prüfe die erfasste Mitschrift vor der Auswertung.',
    'Microphone or upload interrupted. Check the captured speech before reviewing it.',
  )
  const errorText = l(
    'Der Vorgang wurde nicht bestätigt. Bitte erneut versuchen.',
    'The operation was not confirmed. Please try again.',
  )
  async function refresh() {
    const at = revision.current
    const result = await contactCallRequest(q)
    if (!alive.current || at !== revision.current || lock.current) return
    if (result.ok) {
      setView(result.data)
      setError('')
    } else setError(errorText)
  }
  useEffect(() => {
    alive.current = true
    void refresh()
    return () => {
      alive.current = false
      revision.current++
    }
  }, [q])
  useEffect(() => {
    if (!polling) return
    const timer = window.setInterval(() => {
      void refresh()
    }, 4500)
    return () => window.clearInterval(timer)
  }, [polling, q])
  async function run(label: string, action: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    revision.current++
    setBusy(label)
    setError('')
    try {
      await action()
    } catch (e) {
      if (alive.current)
        setError(
          e instanceof Error && e.message === 'microphone'
            ? l(
                'Das Mikrofon ist nicht verfügbar. Erlaube den Mikrofonzugriff für diese Website und starte erneut.',
                'Microphone unavailable. Allow microphone access for this site and try again.',
              )
            : errorText,
        )
    } finally {
      lock.current = false
      if (alive.current) setBusy('')
    }
  }
  async function action(path: string, body: unknown = {}) {
    const result = await contactCallRequest(q, path, body)
    if (!result.ok) throw Error('request')
    if (alive.current) setView(result.data)
    return result.data
  }
  async function startCall() {
    if (!ready || !consent) return
    const id = crypto.randomUUID()
    await run('start', async () => {
      setCode('')
      const mic = native ? null : openContactSession(q, id)
      if (mic) {
        try {
          await mic.open()
        } catch {
          releaseContactSession(id)
          throw Error('microphone')
        }
        if (!alive.current) {
          releaseContactSession(id)
          return
        }
      }
      try {
        const v = await action('/start', {
          id,
          mode: native ? 'whatsapp' : 'speaker',
          consent: true,
          contactId: contact || undefined,
          language: lang,
        })
        if (v.call?.id !== id || !v.call.mine) throw Error('request')
        if (mic) activateContactSession(id, v)
      } catch (e) {
        releaseContactSession(id)
        if (alive.current) {
          const current = await contactCallRequest(q)
          if (current.ok && alive.current) setView(current.data)
        }
        throw e
      }
    })
  }
  async function finish() {
    if (!call) return
    await run('finish', async () => {
      const count = local ? await local.mic.finish() : call.segments
      if (count === undefined) throw Error('request')
      await action('/' + call.id + '/finish', { segments: count })
      releaseContactSession(call.id)
    })
  }
  async function cancel() {
    if (!call) return
    await run('cancel', async () => {
      releaseContactSession(call.id)
      await action('/' + call.id + '/cancel')
      setConsent(false)
    })
  }
  async function accept() {
    if (call)
      await run('accept', async () => {
        const result = await onAccept(call.id)
        if (!result.ok || !result.data.ok) throw Error('request')
      })
  }
  const localHere = !!local && !interrupted
  const status =
    state === 'dialing'
      ? l('WhatsApp-Anruf wird aufgebaut', 'Starting WhatsApp call')
      : state === 'ringing'
        ? l('Es klingelt beim Kontakt', 'Calling the contact')
        : state === 'connected'
          ? l('Anruf verbunden', 'Call connected')
          : state === 'processing' || busy === 'finish'
            ? l('Der Agent wertet das Gespräch aus', 'Agent reviewing the call')
            : call?.mode === 'speaker' && call.mine && !localHere
              ? l('Mikrofon angehalten', 'Microphone stopped')
              : l('Der Agent hört zu', 'Agent is listening')
  const title =
    task.kind === 'building_management'
      ? l('Hausverwaltung anrufen', 'Call building management')
      : l('Bereitschaft anrufen', 'Call the on-call team')
  const name = task.contacts.find(
    (p) => p.id === (call?.contactId && (live || reviewing) ? call.contactId : contact),
  )?.name
  return (
    <article className="detail contact-question" aria-labelledby="detail-question">
      <div className="detail__meta">
        <TeamChip team={question.team} />
        <span className={'tag ' + (question.urgency === 'now' ? 'tag--urgent' : 'tag--quiet')}>
          {t(question.urgency === 'now' ? 'staff.urgentNow' : 'staff.nextShift')}
        </span>
        <span className={'detail__waiting' + (question.waitingGuests ? ' is-waiting' : '')}>
          {waitingText(t, question.waitingGuests)}
        </span>
        <span className="quiet num">{formatSince(question.waitingSince, now, lang)}</span>
      </div>
      <h2 id="detail-question" tabIndex={-1} className="detail__question">
        {title}
      </h2>
      <p className="call-subject">{task.work}</p>
      <p className="call-location">
        {question.context[1] ? questionContextLine(question.context[1], 1, lang) : question.scopeLabel}
      </p>
      <section className="ticket-call" aria-label={l('Gespräch am Ticket', 'Ticket call')}>
        <div className="ticket-call__header">
          <span className="ticket-call__icon">{reviewing ? <IconSpark /> : live ? <IconLive /> : <IconPhone />}</span>
          <div>
            <h3>
              {reviewing
                ? l('Lösungsvorschlag', 'Suggested next step')
                : live
                  ? status
                  : l('WhatsApp-Gespräch', 'WhatsApp call')}
            </h3>
            {name && <span className="quiet">{name}</span>}
          </div>
        </div>
        {reviewing && call?.review ? (
          <>
            <p className="call-solution">{call.review.nextStep}</p>
            <h4 className="detail__label">{l('Aus dem Gespräch', 'Heard on the call')}</h4>
            {call.review.evidence.map((line, i) => (
              <blockquote key={i}>{line}</blockquote>
            ))}
            <div className="answer__actions">
              <button className="btn btn--primary" disabled={!!busy} onClick={() => void accept()}>
                <IconCheck />
                {l('Vorschlag übernehmen', 'Accept suggestion')}
              </button>
              <button className="link-button" disabled={!!busy} onClick={() => void cancel()}>
                {l('Verwerfen', 'Discard')}
              </button>
            </div>
          </>
        ) : live && call ? (
          <>
            <p role="status">
              {call.mode === 'speaker' && call.mine && !localHere
                ? lostText
                : state === 'listening'
                  ? call.mode === 'speaker'
                    ? l(
                        'Die Mitschrift läuft auch weiter, wenn du im Service Desk das Ticket öffnest.',
                        'The transcript continues while you consult the ticket in the Service Desk.',
                      )
                    : l(
                        'Nach dem Auflegen erscheint hier der Lösungsvorschlag.',
                        'The suggestion will appear here after hangup.',
                      )
                  : state === 'processing'
                    ? l(
                        'Der Vorschlag erscheint hier, sobald die Auswertung fertig ist.',
                        'The suggestion will appear here when the review is ready.',
                      )
                    : l(
                        'Nimm den Anruf am Teamtelefon an. Der Kontakt entscheidet am Telefon über die Mitschrift.',
                        'Answer at the team phone. The contact chooses whether to enable transcription.',
                      )}
            </p>
            {call.deskConsent === 'code' && (
              <form
                className="call-contact"
                onSubmit={(e) => {
                  e.preventDefault()
                  void run('record', () => action('/' + call.id + '/record', { code }).then(() => {}))
                }}
              >
                <label>
                  {l('Code vom Teamtelefon', 'Code from the team phone')}
                  <input
                    className="input"
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={6}
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                  />
                </label>
                <button className="btn btn--primary" disabled={!!busy || code.length !== 6}>
                  {l('Mitschrift starten', 'Start transcription')}
                </button>
              </form>
            )}
            {call.deskConsent === 'unconfirmed' && (
              <p className="quiet">
                {l('Start der Mitschrift noch unbestätigt.', 'Recording start is awaiting confirmation.')}
              </p>
            )}
            {call.deskConsent === 'declined' && (
              <p className="quiet">
                {l('Das Gespräch läuft ohne Mitschrift.', 'The call is proceeding without transcription.')}
              </p>
            )}
            {!!call.captions?.length && (
              <div className="ticket-call__captions" role="log" aria-label={l('Live-Mitschrift', 'Live transcript')}>
                {call.captions.map((line, i) => (
                  <p key={i}>{line}</p>
                ))}
              </div>
            )}
            {call.mine && state !== 'processing' && (
              <div className="answer__actions">
                {call.mode === 'speaker' && (
                  <button className="btn btn--primary" onClick={() => void finish()} disabled={!!busy}>
                    <IconSpark />
                    {l('Mithören beenden und auswerten', 'Finish listening and review')}
                  </button>
                )}
                <button className="link-button" onClick={() => void cancel()} disabled={!!busy}>
                  {call.mode === 'speaker'
                    ? l('Mitschrift verwerfen', 'Discard transcript')
                    : l('Anruf abbrechen', 'Cancel call')}
                </button>
              </div>
            )}
            {!call.mine && (
              <p className="quiet">
                {l('Ein anderes Teammitglied betreut dieses Gespräch.', 'Another team member is handling this call.')}
              </p>
            )}
          </>
        ) : (
          <>
            {state && ['missed', 'failed', 'no_audio'].includes(state) && (
              <p role="status" className="field-hint">
                {state === 'missed'
                  ? l('Niemand erreicht. Die Rückfrage bleibt offen.', 'Call unanswered. The question remains open.')
                  : state === 'no_audio'
                    ? l(
                        'Keine auswertbare Gesprächsmitschrift. Die Rückfrage bleibt offen.',
                        'No usable transcript. The question remains open.',
                      )
                    : l(
                        'Der Anruf wurde unterbrochen. Die Rückfrage bleibt offen.',
                        'Call interrupted. The question remains open.',
                      )}
              </p>
            )}
            {task.contacts.length > 1 && (
              <label className="call-contact">
                {l('Kontakt', 'Contact')}
                <select
                  value={contact}
                  className="input"
                  onChange={(e) => {
                    setContact(e.target.value)
                    setConsent(false)
                  }}
                >
                  <option value="">{l('Kontakt auswählen', 'Choose a contact')}</option>
                  {task.contacts.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!view ? (
              <p className="quiet">
                {error ? (
                  <button className="link-button" onClick={() => void refresh()}>
                    {t('common.retry')}
                  </button>
                ) : (
                  t('common.loading')
                )}
              </p>
            ) : (
              ready && (
                <>
                  {native ? (
                    <p>
                      {l(
                        'Starte den Anruf hier und sprich am verbundenen Teamtelefon. Nach dem Auflegen schlägt der Agent den nächsten Schritt vor.',
                        'Start the call here and speak on the connected team phone. After hangup, the agent suggests a next step.',
                      )}
                    </p>
                  ) : view.canListen ? (
                    <p>
                      {l(
                        'Rufe den Kontakt über WhatsApp auf einem zweiten Gerät an und schalte den Lautsprecher ein. Das Ticket hört über dieses Mikrofon mit.',
                        'Call the contact on WhatsApp on a second device and turn on speakerphone. This ticket listens through this microphone.',
                      )}
                    </p>
                  ) : (
                    <p>
                      {l(
                        'Für diesen Kontakt sind Direktanruf und Mitschrift derzeit nicht eingerichtet.',
                        'Direct calling and transcription are currently unavailable for this contact.',
                      )}
                    </p>
                  )}
                  {native && line?.permission !== 'granted' ? (
                    <button
                      className="btn btn--primary"
                      disabled={!!busy || line?.permission !== 'required'}
                      onClick={() =>
                        void run('permission', () => action('/permission', { contactId: contact }).then(() => {}))
                      }
                    >
                      {line?.permission === 'unconfirmed'
                        ? l('Versand der Anfrage unbestätigt', 'Permission request delivery unconfirmed')
                        : line?.permission === 'declined'
                          ? l('Keine aktuelle Anruferlaubnis', 'No current calling permission')
                          : line?.permission === 'pending'
                            ? l('Wartet auf Anruferlaubnis', 'Waiting for calling permission')
                            : l('Anruferlaubnis per WhatsApp anfragen', 'Request permission on WhatsApp')}
                    </button>
                  ) : (
                    (native || view.canListen) && (
                      <>
                        <label className="ticket-call__consent">
                          <input
                            type="checkbox"
                            checked={consent}
                            disabled={!!busy}
                            onChange={(e) => setConsent(e.target.checked)}
                          />
                          <span>
                            {native
                              ? l(
                                  'Ich nehme am Teamtelefon teil und stimme der Mitschrift zu.',
                                  'I will answer the team phone and agree to transcription.',
                                )
                              : l(
                                  'Alle Gesprächsteilnehmenden stimmen der Mitschrift zu.',
                                  'Everyone on the call agrees to transcription.',
                                )}
                          </span>
                        </label>
                        <button
                          className="btn btn--primary"
                          disabled={!!busy || !consent || !!activeSession}
                          onClick={() => void startCall()}
                        >
                          {native ? <IconPhone /> : <IconMic />}
                          {busy === 'start'
                            ? l('Wird verbunden …', 'Connecting …')
                            : native
                              ? l('WhatsApp-Anruf starten', 'Start WhatsApp call')
                              : l('Gespräch mithören', 'Listen to conversation')}
                        </button>
                      </>
                    )
                  )}
                  {line && view.canListen && (
                    <button
                      className="link-button"
                      disabled={!!busy}
                      onClick={() => {
                        setSpeaker(!speaker)
                        setConsent(false)
                      }}
                    >
                      {native
                        ? l('Laufenden Anruf über Lautsprecher begleiten', 'Listen to an existing call on speakerphone')
                        : l('Direktanruf verwenden', 'Use direct calling')}
                    </button>
                  )}
                </>
              )
            )}
          </>
        )}
        {error && (
          <p className="field-hint is-urgent" role="alert">
            {error}
          </p>
        )}
      </section>
      <section className="detail__block">
        <h3 className="detail__label">{t('staff.why')}</h3>
        <p>{question.why}</p>
      </section>
      <footer className="detail__foot">
        <span className="detail__cases">
          {question.caseIds.map((id, i) => (
            <Link className="link" to={caseHref(id)} key={id}>
              {t('staff.openCase')}
              {question.caseIds.length > 1 ? ' ' + (i + 1) : ''}
            </Link>
          ))}
        </span>
        {question.ticketId && (
          <Link to={'/staff/tickets?ticket=' + encodeURIComponent(question.ticketId)} className="link">
            {l('Ticket öffnen', 'Open ticket')}
          </Link>
        )}
      </footer>
    </article>
  )
}
