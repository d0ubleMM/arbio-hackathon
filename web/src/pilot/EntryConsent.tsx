import { useEffect, useState } from 'react'
import { visitLabel } from './Appointment'
import { Feedback } from './Common'
import { HttpError, post, request, useAction, type EntryConsent, type Text } from './api'

type Challenge = { challengeId: string; expiresAt: string }

export function GuestEntryConsent({
  entry,
  timeZone,
  api,
  t,
  refresh,
}: {
  entry: EntryConsent
  timeZone?: string
  api: string
  t: Text
  refresh: () => Promise<void>
}) {
  const [challenge, setChallenge] = useState<Challenge>()
  const [code, setCode] = useState('')
  const [notice, setNotice] = useState('')
  const [opened, setOpened] = useState(false)
  const [consenting, setConsenting] = useState(false)
  const action = useAction()
  const testCode = entry.mode === 'demo'
  const simulated = testCode || entry.source === 'simulated'
  const granted = entry.status === 'granted' || entry.status === 'demo_granted'
  const context = { ticketId: entry.ticketId, visitId: entry.visitId }
  useEffect(() => {
    if (!challenge) return
    const id = window.setTimeout(
      () => {
        setCode('')
        setChallenge(undefined)
        setNotice(
          t('Der Code ist abgelaufen. Fordere einen neuen an.', 'This code has expired. Request a new one.'),
        )
      },
      Math.max(0, Date.parse(challenge.expiresAt) - Date.now()),
    )
    return () => window.clearTimeout(id)
  }, [challenge, t])

  async function start() {
    setCode('')
    setNotice('')
    setChallenge(await post<Challenge>(api + '/entry/start', context))
  }

  async function confirm() {
    if (!challenge || !consenting) return
    setNotice('')
    try {
      await post(api + '/entry/confirm', { ...context, challengeId: challenge.challengeId, code })
      setChallenge(undefined)
      setOpened(false)
      setConsenting(false)
      await refresh()
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 0
      if ([400, 403, 422].includes(status)) {
        setNotice(
          t(
            'Der Code wurde nicht bestätigt. Prüfe die Ziffern.',
            'The code was not accepted. Check the digits.',
          ),
        )
      } else if (status === 429) {
        setChallenge(undefined)
        setNotice(
          t(
            'Zu viele Versuche. Warte kurz und fordere einen neuen Code an.',
            'Too many attempts. Wait a moment and request a new code.',
          ),
        )
      } else if ([404, 409, 410].includes(status)) {
        setChallenge(undefined)
        setNotice(
          t(
            'Die Anfrage ist abgelaufen oder der Termin hat sich geändert. Prüfe den neuen Stand.',
            'The request expired or the visit changed. Check the updated details.',
          ),
        )
        await refresh()
      } else throw err
    } finally {
      setCode('')
    }
  }

  async function revoke() {
    await post(api + '/entry/revoke', context)
    setChallenge(undefined)
    setConsenting(false)
    setOpened(false)
    setNotice(t('Die Freigabe wurde zurückgenommen.', 'Permission withdrawn.'))
    await refresh()
  }

  return (
    <section className="pl-panel pl-entry">
      <h2>{t('Zutritt in deiner Abwesenheit', 'Entry while you’re away')}</h2>
      <p className="pl-visit-window">
        {entry.label && <>{entry.label} · </>}
        {visitLabel(entry.window, t, timeZone)}
      </p>
      {granted ? (
        <>
          <p>
            {entry.status === 'demo_granted' && entry.verifiedByVonage
              ? t('Vonage hat deine Telefonnummer bestätigt. Deine Freigabe gilt für diesen Demo-Termin.',
                  'Vonage verified your phone number. Your permission applies to this demo visit.')
              : entry.status === 'demo_granted'
              ? t(
                  'Demo-Freigabe bestätigt. Sie gilt ausschließlich in der Simulation.',
                  'Demo permission confirmed. It applies only in the simulation.',
                )
              : t(
                  'Du hast den Zutritt für diesen Auftrag und dieses Zeitfenster erlaubt.',
                  'You have allowed entry for this job during this time window.',
                )}
          </p>
          <button className="pl-text-button" disabled={action.busy} onClick={() => void action.run(revoke)}>
            {t('Freigabe zurücknehmen', 'Withdraw permission')}
          </button>
        </>
      ) : entry.mode === 'disabled' || entry.status === 'unavailable' ? (
        <p className="pl-muted">
          {t(
            'Die Verifizierung ist derzeit nicht verfügbar. Bitte stimme den Zutritt mit dem Serviceteam ab.',
            'Verification is currently unavailable. Please arrange access with the service team.',
          )}
        </p>
      ) : !opened ? (
        <>
          <p>
            {simulated
              ? t(
                  'Hier kannst du für diesen simulierten Besuch testen, wie du den Zutritt in deiner Abwesenheit erlaubst.',
                  'For this simulated visit, you can try giving the team permission to enter while you’re out.',
                )
              : t(
                  'Bist du beim Besuch nicht da, kannst du dem Team für dieses Zeitfenster Zutritt erlauben.',
                  'If you will be out, you can give the team permission to enter during this time window.',
                )}
          </p>
          <button
            className="pl-button"
            disabled={action.busy}
            onClick={() => {
              setNotice('')
              setOpened(true)
            }}
          >
            {simulated
              ? t('Demo-Freigabe öffnen', 'Open demo permission')
              : t('Zutritt freigeben', 'Allow entry')}
          </button>
        </>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void action.run(challenge ? confirm : start)
          }}
        >
          <label className="pl-consent-check">
            <input type="checkbox" checked={consenting} onChange={(e) => setConsenting(e.target.checked)} />
            <span>
              {simulated
                ? t(
                    'Ich möchte die Freigabe für diesen Besuch simulieren.',
                    'I want to simulate granting entry for this visit.',
                  )
                : t(
                    'Die Fachkraft darf während dieses Termins auch ohne mich eintreten.',
                    'The technician may enter without me during this visit.',
                  )}
            </span>
          </label>
          {challenge ? (
            <>
              <label>
                {testCode ? t('Demo-Code', 'Demo code') : t('SMS-Code', 'SMS code')}
                <input
                  className="pl-otp"
                  type="text"
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  autoFocus
                  required
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                />
              </label>
              <p className="pl-field-hint">
                {testCode
                  ? t(
                      'Der Testcode liegt beim Serviceteam. Diese Freigabe gilt nur in der Simulation.',
                      'The service team has the test code. Permission applies only in the simulation.',
                    )
                  : t(
                      'Der Code geht an die für deine Buchung hinterlegte Telefonnummer.',
                      'The code goes to the phone number on your booking.',
                    )}
              </p>
            </>
          ) : (
            <p className="pl-field-hint">
              {testCode
                ? t(
                    'Der Testcode erscheint für das Team im Simulator.',
                    'The test code appears for the team in the simulator.',
                  )
                : t(
                    'Vonage sendet einen Einmalcode an die Telefonnummer deiner Buchung. Wenn die SMS nicht ankommt, kann ein Anruf folgen.',
                    'Vonage sends a one-time code to the phone on your booking. If the SMS does not arrive, a call may follow.',
                  )}
            </p>
          )}
          <div className="pl-actions">
            <button
              type="submit"
              className="pl-button solid"
              disabled={action.busy || !consenting || (!!challenge && code.length !== 6)}
            >
              {challenge
                ? simulated
                  ? t('Demo-Freigabe bestätigen', 'Confirm demo permission')
                  : t('Zutritt bestätigen', 'Confirm entry')
                : testCode
                  ? t('Testcode anfordern', 'Request test code')
                  : t('SMS-Code anfordern', 'Request SMS code')}
            </button>
            <button
              type="button"
              className="pl-text-button"
              disabled={action.busy}
              onClick={() => {
                setOpened(false)
                setCode('')
                setConsenting(false)
              }}
            >
              {t('Schließen', 'Close')}
            </button>
          </div>
        </form>
      )}
      {notice && <p role="status">{notice}</p>}
      <Feedback error={action.error} t={t} />
    </section>
  )
}

export function StaffEntryStatus({ entry, api, t }: { entry: EntryConsent; api: string; t: Text }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <p>
        {entry.status === 'granted'
          ? t('Zutritt im bestätigten Zeitfenster erlaubt.', 'Entry permitted during the confirmed window.')
          : entry.status === 'demo_granted' && entry.verifiedByVonage
            ? t('Telefonnummer über Vonage bestätigt. Der Gast hat den Demo-Termin freigegeben.',
                'Vonage verified the phone number. The guest authorised this demo visit.')
          : entry.status === 'demo_granted'
            ? t('Demo-Zutritt im Simulator bestätigt.', 'Demo entry confirmed in the simulator.')
            : t(
                'Für diesen Besuch liegt keine Zutrittsfreigabe vor.',
                'Entry has not been authorised for this visit.',
              )}
      </p>
      {entry.mode === 'demo' && entry.status === 'required' && (
        <div>
          <button
            type="button"
            className="pl-text-button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open
              ? t('Testcode verbergen', 'Hide test code')
              : t('Testcode im Simulator anzeigen', 'View simulator test code')}
          </button>
          {open && <OperatorDemoCode api={api} ticketId={entry.ticketId} t={t} />}
        </div>
      )}
    </>
  )
}

function OperatorDemoCode({ api, ticketId, t }: { api: string; ticketId: string; t: Text }) {
  const [code, setCode] = useState<string>()
  const [error, setError] = useState(false)
  useEffect(() => {
    const abort = new AbortController()
    const refresh = async () => {
      try {
        const result = await request<{ codes: { ticketId: string; code: string }[] }>(api + '/entry-demo', {
          signal: abort.signal,
        })
        if (!abort.signal.aborted) {
          setCode(result.codes.find((row) => row.ticketId === ticketId)?.code)
          setError(false)
        }
      } catch {
        if (!abort.signal.aborted) {
          setCode(undefined)
          setError(true)
        }
      }
    }
    void refresh()
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh()
    }, 2500)
    return () => {
      abort.abort()
      window.clearInterval(timer)
    }
  }, [api, ticketId])
  return (
    <p role="status" className="pl-demo-code">
      {error ? (
        t('Testcode zurzeit nicht verfügbar.', 'Test code currently unavailable.')
      ) : code ? (
        <>
          {t('Lokaler Testcode', 'Local test code')} <strong>{code}</strong>
        </>
      ) : (
        t('Es wurde kein aktiver Testcode gefunden.', 'There is no active test code.')
      )}
    </p>
  )
}
