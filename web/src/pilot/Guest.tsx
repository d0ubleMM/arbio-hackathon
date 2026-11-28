import { useEffect, useRef, useState } from 'react'
import { GuidedInspection } from './GuidedInspection'
import { GuestAppointment } from './Appointment'
import { GuestEntryConsent } from './EntryConsent'
import { GuestVoicePlayback } from '../voice/GuestVoicePlayback'
import { Chip, Feedback, Loading, Transcript } from './Common'
import {
  displayEta,
  HttpError,
  post,
  request,
  useAction,
  usePoll,
  type GuestCase,
  type Language,
  type Text,
} from './api'

function LinkFeedback({ error, t, retry }: { error: unknown; t: Text; retry: () => void }) {
  if (error instanceof HttpError && [401, 403, 404, 410].includes(error.status))
    return (
      <section className="pl-panel">
        <h1>{t('Link nicht verfügbar', 'Link unavailable')}</h1>
        <p>
          {t(
            'Der persönliche Link ist abgelaufen oder ungültig. Bitte das Serviceteam um einen neuen Link.',
            'This personal link has expired or is invalid. Ask the service team for a new link.',
          )}
        </p>
      </section>
    )
  return <Feedback error={error} t={t} retry={retry} />
}

function GuestMedia({ api, t, refresh, routerPhoto }: { routerPhoto?: boolean; api: string; t: Text; refresh: () => void }) {
  const fileInput = useRef<HTMLInputElement>(null),
    [file, setFile] = useState<File>(),
    [sent, setSent] = useState(false),
    action = useAction()
  const upload = async () => {
    if (!file) return
    if (file.size > (file.type.startsWith('video/') ? 16 : 8) * 1024 * 1024) throw new HttpError(413)
    await request(api + '/pilot/media', {
      method: 'POST',
      headers: { 'content-type': file.type || 'application/octet-stream', ...(routerPhoto && file.type.startsWith('image/') ? {'x-arbio-read-router':'1'} : {}) },
      body: file,
    })
    setFile(undefined)
    if (fileInput.current) fileInput.current.value = ''
    setSent(true)
    refresh()
  }
  return (
    <section className="pl-panel">
      <h2>{t('Foto oder Video hinzufügen', 'Add a photo or video')}</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void action.run(upload)
        }}
      >
        <label>
          {t('Aufnahme vom Problem', 'Photo or video of the issue')}
          <input
            type="file"
            ref={fileInput}
            accept="image/jpeg,image/png,image/webp,video/webm,video/mp4"
            onChange={(e) => {
              setFile(e.target.files?.[0])
              setSent(false)
            }}
          />
        </label>
        <p className="pl-field-hint">
          {t(
            'Foto bis 8 MB oder Video bis 30 Sekunden und 16 MB.',
            'Photo up to 8 MB or video up to 30 seconds and 16 MB.',
          )}
        </p>
        <button disabled={!file || action.busy} className="pl-button">
          {routerPhoto && file?.type.startsWith('image/') ? t('Routerfoto senden und auswerten', 'Send and analyze router photo') : t('Aufnahme senden', 'Send file')}
        </button>
      </form>
      <Feedback t={t} error={action.error} />
      {sent && (
        <p className="pl-success" role="status">
          {t('Deine Aufnahme ist beim Team eingegangen.', 'The team received your file.')}
        </p>
      )}
    </section>
  )
}

function ScopedGuestView({
  token,
  id,
  t,
  language,
  prefer,
}: {
  token: string
  id: string
  t: Text
  language: Language
  prefer: (language: Language) => void
}) {
  const api = '/api/pilot/g/' + encodeURIComponent(token) + '/cases/' + encodeURIComponent(id),
    record = usePoll<GuestCase>(api + '/pilot', 3200, 'omit'),
    data = record.data
  const planAction = useAction(),
    resolveAction = useAction(),
    [confirmed, setConfirmed] = useState(''),
    [outcome, setOutcome] = useState<boolean>()
  const guestLanguage = data?.language
  useEffect(() => {
    if (guestLanguage) prefer(guestLanguage.startsWith('en') ? 'en' : 'de')
  }, [guestLanguage, prefer])
  const latest = data?.messages.findLast((message) => message.from !== 'guest')
  const plan = data?.plan,
    version = plan ? plan.id + '/' + plan.version : ''
  const canConfirm =
    data &&
    (data.canConfirmResolution ??
      data.tasks.some((job) => ['done_unconfirmed', 'done', 'completed', 'closed'].includes(job.status)))
  async function resolution(worked: boolean) {
    await post(api + '/resolution', { worked })
    setOutcome(worked)
    await record.refresh()
  }
  useEffect(() => {
    if (!canConfirm) setOutcome(undefined)
  }, [canConfirm])
  if (data?.ownershipUnavailable && !data.handedToMain) return (
    <main className="pl-main">
      <p className="pl-eyebrow">{data.unitLabel}</p>
      <h1>{data.headline || t('Dein Aufenthalt', 'Your stay')}</h1>
      <p role="status">{t('Nachrichten sind im Moment nur lesbar. Bitte versuche es später noch einmal.',
        'Messages are read-only for now. Please try again later.')}</p>
      <Transcript messages={data.messages} t={t} />
    </main>
  )
  if (data?.handedToMain) return (
    <main className="pl-main">
      <h1>{t('Das Serviceteam kümmert sich', 'The service team is handling your case')}</h1>
      <p>{t('Dein Anliegen wird über die Gästekommunikation deiner Buchung weiterbearbeitet. Dort bekommst du die nächsten Updates.',
        'Your case is being handled through the guest contact on your booking. You’ll receive updates there.')}</p>
      <Transcript messages={data.messages} t={t} />
    </main>
  )
  return (
    <main className="pl-main">
      <LinkFeedback t={t} error={record.error} retry={record.refresh} />
      {!data && !record.error && <Loading t={t} />}
      {data && (
        <>
          <header className="pl-hero detail">
            <div>
              <p className="pl-eyebrow">{data.unitLabel}</p>
              <h1>{data.headline || t('Dein Aufenthalt', 'Your stay')}</h1>
            </div>
            {data.status && <Chip status={data.status} t={t} />}
          </header>
          <div className="pl-split">
            <div className="pl-column">
              {latest && (
                <div aria-live="polite" className="pl-latest">
                  <b>
                    {latest.from === 'team'
                      ? t('Serviceteam', 'Service team')
                      : t('Gästeservice', 'Guest service')}
                  </b>
                  <p>{latest.text}</p>
                </div>
              )}
              {plan && (
                <section className="pl-panel callout">
                  <h2>{t('Dein Plan', 'Your plan')}</h2>
                  <ol className="pl-plan">
                    {plan.steps.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ol>
                  {confirmed === version ? (
                    <p role="status" className="pl-success">
                      {t('Plan bestätigt.', 'Plan confirmed.')}
                    </p>
                  ) : (
                    <button
                      className="pl-button solid"
                      disabled={planAction.busy}
                      onClick={() =>
                        void planAction.run(async () => {
                          await post(api + '/plan-confirm', { id: plan.id, version: plan.version })
                          setConfirmed(version)
                          await record.refresh()
                        })
                      }
                    >
                      {t('Plan bestätigen', 'Confirm plan')}
                    </button>
                  )}
                  <Feedback error={planAction.error} t={t} />
                </section>
              )}
              {data.appointments?.map(item => (
                <GuestAppointment key={item.ticketId + '/' + item.offerId} item={item} api={api} t={t} refresh={record.refresh} />
              ))}
              {data.entryConsents?.map(entry => (
                <GuestEntryConsent key={entry.ticketId + '/' + entry.visitId} entry={entry} timeZone={entry.timezone}
                  api={api} t={t} refresh={record.refresh} />
              ))}
              {canConfirm && (
                <section className="pl-panel callout">
                  <h2>{t('Ist das Problem gelöst?', 'Is the issue resolved?')}</h2>
                  {outcome !== true ? (
                    <div className="pl-actions">
                      {outcome === false && <p role="status">{t('Das Team hat deine Rückmeldung erhalten.', 'The team received your update.')}</p>}
                      <button
                        className="pl-button solid"
                        disabled={resolveAction.busy}
                        onClick={() => void resolveAction.run(() => resolution(true))}
                      >
                        {t('Ja, es funktioniert', 'Yes, it works')}
                      </button>
                      <button
                        className="pl-button"
                        disabled={resolveAction.busy}
                        onClick={() => void resolveAction.run(() => resolution(false))}
                      >
                        {t('Noch nicht', 'Not yet')}
                      </button>
                    </div>
                  ) : (
                    <p role="status">
                      {t('Danke für die Bestätigung.', 'Thanks for confirming.')}
                    </p>
                  )}
                  <Feedback error={resolveAction.error} t={t} />
                </section>
              )}
              <div className="pl-guest-call">
                <GuestVoicePlayback
                  caseApiBase={api}
                  caseId={id}
                  token={token}
                  language={language}
                  messages={data.messages}
                  handledBy={data.handledBy}
                  available={data.speechAvailable}
                />
              </div>
              {!!data.messages.length && (
                <details className="pl-panel pl-history">
                  <summary>{t('Gesamter Gesprächsverlauf', 'Full conversation')}</summary>
                  <Transcript messages={data.messages} t={t} />
                </details>
              )}
            </div>
            <aside className="pl-column">
              {!!data.tasks.length && (
                <section className="pl-panel">
                  <h2>{t('Nächste Schritte', 'Next steps')}</h2>
                  <ul className="pl-tasklist">
                    {data.tasks.map((s, i) => (
                      <li key={i}>
                        <div>
                          <strong>{s.label}</strong>
                          {s.eta && (
                            <small>
                              {t('Voraussichtlich vor Ort', 'Expected on site')} · {displayEta(s.eta, t)}
                            </small>
                          )}
                          {s.estimatedCompletion && !['closed','done_unconfirmed'].includes(s.status) && (
                            <small>{t('Geschätzte Erledigung', 'Estimated completion')} · {displayEta(s.estimatedCompletion, t)}</small>
                          )}
                          {s.ticketSource === 'simulated' && (
                            <small>{t('Simulierte Rückmeldung', 'Simulated update')}</small>
                          )}
                        </div>
                        <Chip status={s.status} t={t} />
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {data.handledBy !== 'team' && data.status !== 'resolved' && (
                <GuidedInspection routerPhoto={data.routerPhoto} api={api} t={t} refresh={() => void record.refresh()} />
              )}
              <GuestMedia routerPhoto={data.routerPhoto} api={api} t={t} refresh={() => void record.refresh()} />
            </aside>
          </div>
        </>
      )}
    </main>
  )
}

export function GuestView(props: Parameters<typeof ScopedGuestView>[0]) {
  return <ScopedGuestView key={props.token + '/' + props.id} {...props} />
}
