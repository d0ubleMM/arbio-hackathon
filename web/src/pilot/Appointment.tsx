import { useState } from 'react'
import { Feedback } from './Common'
import { post, useAction, type Appointment, type Text } from './api'

export function visitLabel(window: { from: string; to: string }, t: Text, timeZone?: string) {
  const start = new Date(window.from),
    end = new Date(window.to)
  const format = new Intl.DateTimeFormat(t('de-DE', 'en-GB'), {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone,
    timeZoneName: 'short',
  })
  return format.formatRange(start, end)
}

function slotTime(from: string, t: Text, timeZone: string) {
  return new Intl.DateTimeFormat(t('de-DE', 'en-GB'), { timeStyle: 'short', timeZone }).format(new Date(from))
}

export function AppointmentStatus({ item, t }: { item: Appointment; t: Text }) {
  const selected = item.slots.find((s) => s.id === item.selectedSlotId)
  if (item.status === 'offered')
    return <p>{t('Der Gast hat Terminvorschläge erhalten.', 'The guest has received visit options.')}</p>
  if (item.status === 'alternatives_requested')
    return <p>{t('Andere Zeiten angefragt.', 'Other times requested.')}</p>
  return (
    <p role="status">
      {item.status === 'booking'
        ? t('Termin wird beim Team bestätigt.', 'Confirming the visit with the team.')
        : t('Termin bestätigt.', 'Visit confirmed.')}{' '}
      {selected && visitLabel(selected, t, item.timezone)}
    </p>
  )
}

export function GuestAppointment({
  item,
  api,
  t,
  refresh,
}: {
  item: Appointment
  api: string
  t: Text
  refresh: () => Promise<void>
}) {
  const action = useAction()
  const [showAll, setShowAll] = useState(false)
  async function select(slotId: string | null) {
    try {
      await post(api + '/appointments/select', { ticketId: item.ticketId, offerId: item.offerId, slotId })
    } finally {
      await refresh()
    }
  }
  const recommended = item.slots.find((s) => s.recommended && !s.conflict)
  const visible = showAll || !recommended ? item.slots : [recommended]
  if (item.status !== 'offered')
    return (
      <section className="pl-panel pl-visit-state">
        <h2>{t('Dein Besuchstermin', 'Your visit')}</h2>
        <AppointmentStatus item={item} t={t} />
      </section>
    )
  return (
    <section className="pl-panel callout pl-visit">
      <h2>{t('Wann passt der Besuch?', 'When can the team visit?')}</h2>
      {item.label && <p className="pl-muted">{item.label}</p>}
      <ul className="pl-slot-list">
        {visible.map((slot) => (
          <li key={slot.id}>
            <div>
              <b>{visitLabel(slot, t, item.timezone)}</b>
              {slot.recommended && (
                <small>
                  {t('Passt zu deiner Angabe im Gespräch.', 'Matches the availability you mentioned.')}
                </small>
              )}
              {slot.conflict && (
                <small>
                  {t(
                    'Liegt außerhalb deiner genannten Verfügbarkeit.',
                    'Outside the availability you mentioned.',
                  )}
                </small>
              )}
            </div>
            <button
              type="button"
              className={'pl-button' + (slot.recommended ? ' solid' : '')}
              disabled={action.busy || slot.conflict}
              onClick={() => void action.run(() => select(slot.id))}
            >
              {t(
                slotTime(slot.from, t, item.timezone) + ' Uhr passt',
                slotTime(slot.from, t, item.timezone) + ' works',
              )}
            </button>
          </li>
        ))}
      </ul>
      <div className="pl-actions">
        {recommended && item.slots.length > 1 && (
          <button
            type="button"
            className="pl-text-button"
            aria-expanded={showAll}
            onClick={() => setShowAll(!showAll)}
          >
            {showAll ? t('Weniger anzeigen', 'Show less') : t('Weitere Zeiten', 'Other times')}
          </button>
        )}
        <button
          type="button"
          className="pl-text-button"
          disabled={action.busy}
          onClick={() => void action.run(() => select(null))}
        >
          {t('Andere Zeiten anfragen', 'Ask for different times')}
        </button>
      </div>
      <Feedback error={action.error} t={t} />
    </section>
  )
}
