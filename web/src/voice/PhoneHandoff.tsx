import { useEffect, useRef, useState, type Ref, type RefObject } from 'react'
import { useParams } from 'react-router'
import { VoiceHandover, type CallComposerSend } from './VoiceHandover'
type Info = {
  agentRoomAvailable?: boolean
  agentCallWaiting?: boolean
  configured: boolean
  whatsAppCall?: { handler?: 'consent' | 'gemini' | 'reception'; agentReception?: boolean; state: 'ringing' | 'connected' | 'ended' | 'missed'; startedAt: string; updatedAt: string }
  mode?: 'browser' | 'callback'
  callbackId?: string
  confirmed?: boolean
  state?: string
  caseId?: string
  language?: string
  canClaim?: boolean
  mine?: boolean
  claimed?: boolean
  number?: string
  desk?: string
  extension?: string
  staffCode?: string
  guestConsent?: boolean | null
  staffConsent?: boolean | null
  transcriptionAvailable?: boolean
  notes?: boolean
  tickets?: string[]
}
const labels: Record<string, [string, string]> = {
  dialing_guest: ['Rückruf wird aufgebaut', 'Dialling the guest'],
  callback_uncertain: [
    'Rückruf unbestätigt – bitte den Providerstatus prüfen',
    'Callback unconfirmed – check the provider status',
  ],
  guest_cancelled: ['Vom Gast abgesagt', 'Cancelled by the guest'],
  guest_pin: ['Gast gibt den Fallcode ein', 'Guest is entering the case code'],
  guest_unavailable: ['Gast nicht verbunden', 'Guest did not connect'],
  requested: ['Telefonat angefragt', 'Phone call requested'],
  waiting: ['Wartet auf Verbindung', 'Waiting to connect'],
  ringing: ['Teamtelefon klingelt', 'Ringing the service desk'],
  connected: ['Verbunden', 'Connected'],
  awaiting_transcript: ['Wartet auf Mitschrift', 'Awaiting transcription'],
  processing: ['Mitschrift wird ausgewertet', 'Processing transcript'],
  filed: ['Vereinbarter Auftrag erfasst', 'Agreed work filed'],
  review: ['Rückfrage beim Serviceteam', 'Staff clarification needed'],
  operator_review: ['Gespräch beendet. Der Desk entscheidet über das Ticket.', 'Call ended. The desk decides which ticket to file.'],
  no_answer: ['Team nicht erreicht', 'Service desk did not answer'],
  unrecorded: ['Ohne Mitschrift beendet', 'Ended without transcription'],
  failed: ['Verbindung fehlgeschlagen', 'Connection failed'],
  expired: ['Anrufeinladung abgelaufen', 'Call invitation expired'],
}
interface ContactProps {
  composerSendRef?: RefObject<CallComposerSend | null>
  caseId?: string
  token?: string
  language?: string
  onInsert?: (text: string) => void
  canInsert?: boolean
  returnFormId?: string
  returnFormRef?: Ref<HTMLFormElement>
  onCallChange?: () => void
}
function Contact({ caseId, token, language = 'en', onInsert, canInsert, returnFormId, returnFormRef, onCallChange, composerSendRef }: ContactProps) {
  const base = caseId
    ? '/api/staff/cases/' + encodeURIComponent(caseId) + '/phone'
    : '/api/phone/web/' + encodeURIComponent(token!)
  const [info, setInfo] = useState<Info>(),
    [error, setError] = useState(false),
    [busy, setBusy] = useState(false),
    [ended, setEnded] = useState(false)
  const active = useRef(true)
  const de = (info?.language ?? language).startsWith('de')
  const t = (a: string, b: string) => (de ? a : b)
  async function refresh(signal?: AbortSignal) {
    try {
      const res = await fetch(base, {
        credentials: caseId ? 'same-origin' : 'omit',
        cache: 'no-store',
        signal,
      })
      if (!res.ok) throw Error()
      const data = (await res.json()) as Info
      if (!signal?.aborted && active.current) {
        setInfo(data)
        setError(false)
      }
    } catch {
      if (!signal?.aborted && active.current) setError(true)
    }
  }
  useEffect(() => {
    active.current = true
    const abort = new AbortController()
    void refresh(abort.signal)
    const h = setInterval(() => {
      void refresh(abort.signal)
    }, 3000)
    return () => {
      active.current = false
      abort.abort()
      clearInterval(h)
    }
  }, [base])
  async function submit(url: string, value: boolean | null) {
    setBusy(true)
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(caseId ? { 'x-requested-with': 'backoffice' } : {}),
        },
        credentials: caseId ? 'same-origin' : 'omit',
        body: JSON.stringify(
          value === null
            ? {}
            : {
                transcription: value,
                ...(info?.mode === 'callback' && info.callbackId ? { callbackId: info.callbackId } : {}),
              },
        ),
      })
      if (!res.ok) throw Error()
      if (value === null) setEnded(true)
      await refresh()
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }
  if (ended) return <p role="status">{t('Das Audiogespräch ist beendet.', 'Your audio call has ended.')}</p>
  if (!info)
    return (
      <p role="status">
        {error
          ? t('Anruf nicht verfügbar.', 'Call unavailable.')
          : t('Anruf wird geladen …', 'Loading call …')}
      </p>
    )
  const deskCall = caseId && <VoiceHandover caseId={caseId} language={language}
    onInsert={onInsert} canInsert={canInsert} returnFormId={returnFormId}
    returnFormRef={returnFormRef} onCallChange={onCallChange} />
  const native = info.whatsAppCall
  const nativeLabels = {
    ringing: native?.agentReception ? t('Verbindung wird aufgebaut', 'Connecting the call') : t('Verbindung zum Serviceteam wird aufgebaut', 'Connecting to the service team'),
    connected: native?.handler === 'gemini' ? t('Gemini spricht mit dem Gast', 'Gemini is speaking with the guest')
      : native?.handler === 'consent' ? t('Gast wird um Zustimmung gebeten', 'Waiting for the guest’s consent')
      : native?.handler === 'reception' ? t('An die Rezeption übergeben', 'Handed over to reception')
      : native?.agentReception ? t('WhatsApp-Anruf verbunden', 'WhatsApp call connected') : t('Mit dem Serviceteam verbunden', 'Connected to the service team'),
    ended: t('Gespräch beendet', 'Call ended'),
    missed: native?.agentReception ? t('WhatsApp-Anruf nicht angenommen', 'WhatsApp call unanswered') : t('Keine bestätigte Verbindung zum Serviceteam', 'No confirmed connection to the service team'),
  }
  const nativeStatus = <>{caseId && info.agentRoomAvailable && <p><a href={'/staff/case/'+encodeURIComponent(caseId)+'/whatsapp-call'} target="_blank" rel="noopener noreferrer">{info.agentCallWaiting ? t('Gast wartet auf den WhatsApp-Anruf','Guest is waiting for a WhatsApp call') : t('WhatsApp-Anruf mit KI öffnen','Open WhatsApp AI call desk')}</a></p>}{caseId && native && (
    <section className="case-phone" aria-live="polite">
      <h3>{t('Eingehender WhatsApp-Anruf', 'Incoming WhatsApp call')}</h3>
      <p>{nativeLabels[native.state]} · <time dateTime={native.updatedAt}>
        {new Date(native.updatedAt).toLocaleString(de ? 'de-DE' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' })}
      </time></p>
    </section>
  )}</>
  if (caseId && !info.state) return <>{nativeStatus}{deskCall}</>
  const state = info.state && labels[info.state]
  const live = info.state === 'waiting' || info.state === 'requested'
  const browser = info.mode === 'browser'
  const phoneFinished = ['filed', 'review', 'operator_review', 'unrecorded', 'no_answer', 'failed', 'expired'].includes(info.state ?? '')
  const ownChoice = token ? info.guestConsent : info.staffConsent
  return (
    <>
    {nativeStatus}
    <section className="case-phone" aria-live="polite">
      <h3>
        {browser
          ? t('Audiogespräch', 'Audio call')
          : info.mode === 'callback'
            ? t('Rückruf an den Gast', 'Guest callback')
            : t('Telefonat', 'Phone call')}
      </h3>
      {state && (
        <p>
          <strong>{t(...state)}</strong>
        </p>
      )}
      {error && (
        <p role="alert">
          {t('Verbindung unterbrochen. Erneut versuchen.', 'Connection interrupted. Please try again.')}
        </p>
      )}
      {browser && live && caseId && info.canClaim === false && (
        <p>
          {t(
            'Ein anderes Teammitglied übernimmt diesen Anruf.',
            'Another team member is handling this call.',
          )}
        </p>
      )}
      {browser && live && (!caseId || info.canClaim !== false) && (
        <>
          {info.transcriptionAvailable && <p>
            {t(
              'Beide Gesprächspartner entscheiden, ob der Assistent mithört und vereinbarte Aufträge erfasst.',
              'Both participants choose whether the assistant transcribes the call and files agreed work.',
            )}
          </p>}
          <div className="actions">
            {info.transcriptionAvailable && <button
              type="button"
              disabled={busy || ownChoice === true}
              onClick={() => void submit(caseId ? base + '/browser/consent' : base + '/consent', true)}
            >
              {t('Mit Mitschrift', 'Allow transcription')}
            </button>}
            <button
              type="button"
              disabled={busy || ownChoice === false}
              onClick={() => void submit(caseId ? base + '/browser/consent' : base + '/consent', false)}
            >
              {t('Nur Audio', 'Audio only')}
            </button>
          </div>
          {ownChoice != null && (
            <VoiceHandover
              caseId={caseId ?? info.caseId!}
              token={token}
              language={info.language ?? language}
              transcriptionAllowed={!!info.notes}
              composerSendRef={caseId && info.mine && info.notes ? composerSendRef : undefined}
              onInsert={onInsert}
              canInsert={canInsert}
              returnFormId={returnFormId} returnFormRef={returnFormRef} onCallChange={onCallChange}
              automaticFollowUp
              onGuestHangup={
                token && info.staffConsent != null ? () => submit(base + '/end', null) : undefined
              }
              basePath={caseId ? base + '/browser/call' : base + '/call'}
            />
          )}
        </>
      )}
      {!browser && (
        <>
          {info.desk && (
            <p>
              {t('Teamtelefon', 'Desk phone')} · +{info.desk.replace(/^\+/, '')}
              {info.extension && ' · ' + t('Durchwahl', 'Extension') + ' ' + info.extension}
            </p>
          )}
          {info.mode === 'callback' && info.state === 'requested' && !info.confirmed && (
            <p>
              {t(
                'Wartet auf die Bestätigung des Gasts in WhatsApp.',
                'Waiting for the guest to confirm in WhatsApp.',
              )}
            </p>
          )}
          {info.canClaim && (
            <div className="actions">
              <button type="button" disabled={busy} onClick={() => void submit(base, true)}>
                {info.mode === 'callback'
                  ? t('Gast mit Mitschrift zurückrufen', 'Call guest with transcription')
                  : t('Am Telefon mit Mitschrift übernehmen', 'Answer by phone with transcription')}
              </button>
              <button type="button" disabled={busy} onClick={() => void submit(base, false)}>
                {info.mode === 'callback'
                  ? t('Gast ohne Mitschrift zurückrufen', 'Call guest without transcription')
                  : t('Ohne Mitschrift übernehmen', 'Answer without transcription')}
              </button>
            </div>
          )}
          {info.staffCode && (
            <p>
              {t('Teamcode beim Abheben eingeben', 'Enter this team code when you answer')} ·{' '}
              <strong>{info.staffCode}</strong>
            </p>
          )}
        </>
      )}
      {(!browser || phoneFinished) && deskCall}
    </section>
    </>
  )
}
export function StaffPhone(props: ContactProps & { caseId: string; language: string }) {
  return <Contact {...props} />
}
export function GuestPhone() {
  const { grant = '' } = useParams()
  return (
    <main className="page">
      <Contact key={grant} token={grant} />
    </main>
  )
}
