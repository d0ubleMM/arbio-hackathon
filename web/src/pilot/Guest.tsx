import { useEffect, useRef, useState, type ReactNode } from 'react'
import { GuidedInspection } from './GuidedInspection'
import { GuestAppointment } from './Appointment'
import { GuestEntryConsent } from './EntryConsent'
import { GuestServiceVoucher } from './ServiceActions'
import { GuestPlaybackControls } from '../voice/GuestVoicePlayback'
import { VoiceHandover } from '../voice/VoiceHandover'
import { GuestChatAttachment } from './GuestChatAttachment'
import { IconMic, IconVideo } from '../app/icons'
import { RealtimeGuestCall } from './RealtimeGuestCall'
import { GuestChatThread } from './GuestChatThread'
import './guest-chat.css'
import { Chip, Feedback, Loading, Modal } from './Common'
import {
  displayEta,
  HttpError,
  post,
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

function ScopedGuestView({
  token,
  id,
  t,
  language,
  prefer,
  localeControl,
}: {
  localeControl?: ReactNode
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
  const [liveOpen, setLiveOpen] = useState(false)
  const [videoHelpOpen, setVideoHelpOpen] = useState(false)
  const [attachment, setAttachment] = useState<'camera' | 'menu'>()
  const [phoneSlot, setPhoneSlot] = useState<HTMLSpanElement | null>(null)
  const [phase, setPhase] = useState<'assistant' | 'waiting' | 'staff'>('assistant')
  const resumeAttempted = useRef(false)
  const resume = useAction()
  const refresh = record.refresh
  const resumeChat = async () => {
    await post(api + '/pilot/resume', {})
    await refresh()
  }
  useEffect(() => {
    if (data?.resumeHeatingVideo && !resumeAttempted.current && !data.handedToMain && !data.ownershipUnavailable) {
      resumeAttempted.current = true
      void resume.run(resumeChat)
    }
  }, [data?.resumeHeatingVideo, data?.handedToMain, data?.ownershipUnavailable])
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
  useEffect(() => {
    if (phase !== 'assistant' || !data || data.handedToMain || data.ownershipUnavailable || data.status === 'resolved' || data.handledBy === 'team') setLiveOpen(false)
  }, [phase, !!data, data?.handedToMain, data?.ownershipUnavailable, data?.status, data?.handledBy])
  if (!data) return <main className="pl-main">
    {localeControl}<LinkFeedback t={t} error={record.error} retry={record.refresh} />
    {!record.error && <Loading t={t} />}
  </main>
  const readOnly = data.ownershipUnavailable || data.handedToMain
  const isTeam = data.handedToMain || data.handledBy === 'team' || phase === 'staff'
  const canCall = !readOnly && !isTeam && phase === 'assistant' && data.status !== 'resolved'
  const practiceApi = data.cameraEntry?.kind === 'practice' && document.getElementById('app')?.dataset.localPractice === 'true' &&
    ['localhost','127.0.0.1','[::1]'].includes(location.hostname)
    ? '/api/local-practice/g/' + encodeURIComponent(token) + '/cases/' + encodeURIComponent(id) : undefined
  const whatsapp = data.cameraEntry?.kind === 'whatsapp' && /^https:\/\/wa\.me\/[1-9]\d{6,14}$/.test(data.cameraEntry.url) ? data.cameraEntry.url : undefined
  const liveLabel = practiceApi ? t('Live-Assistenten anrufen', 'Call live assistant') : t('Video über WhatsApp anfragen', 'Request video on WhatsApp')
  const openLive = () => {
    setAttachment(undefined)
    if (practiceApi) setLiveOpen(true)
    else setVideoHelpOpen(true)
  }
  const owner = phase === 'waiting' ? t('Serviceteam angefragt', 'Waiting for the team')
    : isTeam ? t('Serviceteam', 'Service team') : t('Digitaler Assistent', 'Digital assistant')
  return <main className="gc-page"><div className="gc-shell">
    <header className="gc-header">
      <span className="gc-avatar" aria-hidden="true"><span className="pl-mark"><i/><i/><i/></span></span>
      <div className="gc-contact"><h1>{t('Arbio Gästeservice', 'Arbio Guest Service')}</h1><p>{owner}</p></div>
      {!readOnly && data.status !== 'resolved' && <div className="gc-call-actions">
        {canCall && <button type="button" className="gc-live-start" disabled={!!attachment}
          title={liveLabel} aria-label={liveLabel} onClick={openLive}>
          <IconVideo size={22}/><span>{practiceApi ? t('Live-Assistent', 'Live assistant') : 'WhatsApp'}</span>
        </button>}
        {canCall && !practiceApi && data.aiAudioAvailable && <button className="gc-live-start" disabled={!!attachment}
          title={t('Mit dem Sprachassistenten sprechen', 'Talk to the voice assistant')}
          aria-label={t('Mit dem Sprachassistenten sprechen', 'Talk to the voice assistant')} onClick={() => setLiveOpen(true)}>
          <IconMic size={21}/><span>{t('KI-Audio', 'AI audio')}</span>
        </button>}
        <span ref={setPhoneSlot}/>
      </div>}
      <details className="gc-details"><summary aria-label={t('Falldetails und Einstellungen', 'Case details and settings')} title={t('Falldetails', 'Case details')}>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v2"/></svg>
      </summary><div className="gc-info">
        <h2>{t('Dein Anliegen', 'Your case')}</h2><p>{data.unitLabel}</p>
        {data.headline && <strong>{data.headline}</strong>}
        {data.status && <div><Chip status={data.status} t={t}/></div>}
        {localeControl}
        {!readOnly && <GuestPlaybackControls caseApiBase={api} caseId={id} token={token} language={language} messages={data.messages} handledBy={liveOpen || isTeam || phase === 'waiting' ? 'team' : 'assistant'} available={data.speechAvailable}/>}
        {!readOnly && <div className="gc-case-tools">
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
              {data.handledBy !== 'team' && data.status !== 'resolved' && (practiceApi
                ? <GuidedInspection routerPhoto={data.routerPhoto} api={api} practiceApi={practiceApi} t={t} refresh={() => void record.refresh()} />
                : <button className="pl-button" onClick={openLive}>{liveLabel}</button>
              )}
        </div>}
      </div></details>
    </header>
    <GuestChatThread data={data} api={api} t={t} language={language} practiceCamera={!!practiceApi} callLive={canCall && !attachment ? openLive : undefined} recordVideo={!attachment && canCall ? () => setAttachment('camera') : undefined}>
      <LinkFeedback t={t} error={record.error} retry={refresh}/>
      <Feedback t={t} error={resume.error} retry={() => void resume.run(resumeChat)} />
      {!readOnly && <div className="gc-actions">
              {data.serviceVoucher && (
                <GuestServiceVoucher voucher={data.serviceVoucher} api={api} language={language} t={t} refresh={refresh} />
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
      </div>}
    </GuestChatThread>
    <footer className="gc-footer">
      {readOnly ? <p role="status">{data.handedToMain
        ? t('Dein Serviceteam übernimmt. Neue Antworten bekommst du über deine Buchung.', 'Your service team is taking over. You’ll receive updates through your booking.')
        : t('Der Chat ist gerade nur lesbar. Versuche es später noch einmal.', 'The chat is read-only for now. Please try again later.')}</p> : <>
        {attachment && <GuestChatAttachment api={api} t={t} routerPhoto={data.routerPhoto} openCamera={attachment === 'camera'}
          onSent={() => void refresh()} onClose={() => setAttachment(undefined)}/>}
        <VoiceHandover caseId={id} token={token} language={language} basePath={api + '/call'} onPhaseChange={setPhase}
          guestChat={{ phoneSlot, attach: () => setAttachment('menu'), attachmentOpen: liveOpen || !!attachment, delivered: () => void refresh() }}/>
      </>}
    </footer>
    {videoHelpOpen && canCall && <Modal title={liveLabel} close={() => setVideoHelpOpen(false)} t={t}>
      {whatsapp ? <>
        <p>{t('Ist dein WhatsApp-Chat schon mit deiner Buchung verbunden? Bitte dort um einen Kameralink. Wenn du deinen Aufenthalt noch verbinden musst, schreib hier im Gästechat an die Rezeption.',
          'If your WhatsApp chat is already linked to your booking, ask for a camera link there. If you still need to connect your stay, message reception here in the guest chat.')}</p>
        <a className="pl-button solid" href={whatsapp} target="_blank" rel="noopener noreferrer">{t('Arbio-Chat in WhatsApp öffnen', 'Open Arbio chat in WhatsApp')}</a>
      </> : <p>{t('Für diesen Gastzugang ist WhatsApp gerade nicht verfügbar. Schreib uns hier im Chat oder ruf das Serviceteam an.',
        'WhatsApp is unavailable for this guest link right now. You can message us here or call the service team.')}</p>}
    </Modal>}
    {liveOpen && canCall && (practiceApi || data.aiAudioAvailable) && <RealtimeGuestCall api={api} practiceApi={practiceApi} t={t}
      onClose={() => setLiveOpen(false)} onHandoff={() => { setLiveOpen(false); void refresh() }}/>}
  </div></main>
}

export function GuestView(props: Parameters<typeof ScopedGuestView>[0]) {
  return <ScopedGuestView key={props.token + '/' + props.id} {...props} />
}
