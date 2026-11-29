import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../../app/i18n'
type DeliveryIssue = { id: number; caseId: string | null; state: string; reason: string | null; emergency?: number }
type Booking = { id: string; unit: string; checkIn: string }
export function WhatsAppInvite() {
  const { lang } = useI18n()
  const t = (de: string, en: string) => (lang === 'de' ? de : en)
  const [number, setNumber] = useState('')
  const [inboundCalling, setInboundCalling] = useState<'sandbox' | 'configured' | 'off'>()
  const [issues, setIssues] = useState<DeliveryIssue[]>([])
  const [deliveries, setDeliveries] = useState<{ state: string; count: number }[]>([])
  const [open, setOpen] = useState(false),
    [bookings, setBookings] = useState<Booking[]>([]),
    [choice, setChoice] = useState('')
  const [link, setLink] = useState(''),
    [error, setError] = useState(false),
    [busy, setBusy] = useState(false)
  useEffect(() => {
    let alive = true
    const read = () => {
      void fetch('/api/staff/whatsapp', { cache: 'no-store' })
        .then(async (r) => {
          if (!r.ok) return
          const v = await r.json()
          if (alive) {
            setNumber(v.number)
            setInboundCalling(v.inboundCalling)
            setIssues(v.issues ?? [])
            setDeliveries(v.deliveries)
          }
        })
        .catch(() => {})
    }
    read()
    const timer = setInterval(read, 15000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [])
  useEffect(() => {
    let alive = true
    if (open)
      void fetch('/api/staff/ticket-desk', { cache: 'no-store' })
        .then(async (r) => {
          if (!r.ok) throw Error()
          const v = await r.json()
          if (alive) setBookings(v.reservations)
        })
        .catch(() => {
          if (alive) setError(true)
        })
    return () => {
      alive = false
    }
  }, [open])
  if (!number) return null
  const outstanding = deliveries
    .filter((d) => ['held', 'uncertain', 'failed'].includes(d.state))
    .reduce((n, d) => n + d.count, 0)
  return (
    <section className="desk-tools">
      <button type="button" className="btn btn--secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t('WhatsApp für Gäste', 'Guest WhatsApp')}
      </button>
      {outstanding > 0 && (
        <span className="quiet">
          {' '}
          · {issues.some(issue => issue.emergency) && t('Zustellung von Notfallhinweisen prüfen. ', 'Check delivery of emergency guidance. ')}
          {outstanding} {t('Zustellungen prüfen', 'deliveries to check')}
        </span>
      )}
      {open && (
        <div className="panel desk-panel">
          {inboundCalling && <p>{inboundCalling === 'sandbox'
            ? t('Die Messages-Sandbox unterstützt hier ausschließlich Nachrichten.', 'This Messages Sandbox supports messaging only.')
            : inboundCalling === 'configured'
              ? t('Eingehende WhatsApp-Anrufe sind im Desk konfiguriert.', 'Inbound WhatsApp calling is configured in this desk.')
              : t('Eingehende WhatsApp-Anrufe sind im Desk ausgeschaltet.', 'Inbound WhatsApp calling is disabled in this desk.')
          }</p>}
          <header>
            <h2>WhatsApp · +{number}</h2>
          </header>
          {issues.length > 0 && (
            <ul className="desk-delivery-issues">
              {issues.map((item) => (
                <li key={item.id}>
                  {item.emergency
                    ? t('Notfallhinweis: Zustellung unbestätigt. Bitte sofort prüfen.', 'Emergency guidance: delivery unconfirmed. Please check immediately.')
                    : item.reason === 'handset_changed'
                    ? t('WhatsApp-Nummer gewechselt. Bitte die offene Nachricht im Fall prüfen.', 'WhatsApp number changed. Review the pending message in the case.')
                    : item.state === 'uncertain'
                    ? t('Bestätigung von Vonage steht aus.', 'Waiting for confirmation from Vonage.')
                    : item.reason === 'window'
                      ? t(
                          'Antwortfenster geschlossen. Neue Gastnachricht erforderlich.',
                          'Messaging window closed. A new guest message is required.',
                        )
                      : t('Vonage hat die Zustellung nicht bestätigt.', 'Vonage did not confirm delivery.')}
                  {item.reason?.match(/^provider-[0-9]{3}$/) && ' (HTTP ' + item.reason.slice(9) + ')'}
                  {item.caseId && (
                    <>
                      {' '}
                      ·{' '}
                      <Link className="link" to={'/staff/case/' + encodeURIComponent(item.caseId)}>
                        {t('Fall öffnen', 'Open case')}
                      </Link>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          <form
            onSubmit={async (e) => {
              e.preventDefault()
              setBusy(true)
              setError(false)
              try {
                const res = await fetch('/api/staff/whatsapp/invite', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', 'x-requested-with': 'backoffice' },
                  body: JSON.stringify({ reservationId: choice }),
                })
                if (!res.ok) throw Error()
                setLink((await res.json()).url)
              } catch {
                setError(true)
              } finally {
                setBusy(false)
              }
            }}
          >
            <label className="desk-field">
              <span>{t('Buchung', 'Reservation')}</span>
              <select
                className="input"
                value={choice}
                required
                onChange={(e) => {
                  setChoice(e.target.value)
                  setLink('')
                }}
              >
                <option value="">{t('Buchung wählen', 'Select a reservation')}</option>
                {bookings.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.unit} · {b.checkIn.slice(0, 10)} · {b.id}
                  </option>
                ))}
              </select>
            </label>
            <div>
              <button className="btn btn--primary" disabled={!choice || busy}>
                {t('WhatsApp-Link erstellen', 'Create WhatsApp link')}
              </button>
            </div>
            {link && (
              <label className="desk-field">
                <span>{t('Privater WhatsApp-Link für diesen Gast', 'Private WhatsApp link for this guest')}</span>
                <input className="input" readOnly value={link} onFocus={(e) => e.target.select()} />
              </label>
            )}
            {error && (
              <p role="alert">{t('Bitte Buchung und Verbindung prüfen.', 'Check the booking and connection.')}</p>
            )}
          </form>
        </div>
      )}
    </section>
  )
}
