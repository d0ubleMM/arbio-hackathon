import { displayEta, sessionLabel, type Text } from './api'
import { decisionNames, labelText, ownerLabel, type WorkData } from './workload-api'

const events: Record<string, readonly [string, string]> = {
  assign: ['Zuständigkeit geändert', 'Owner changed'],
  task: ['Aufgabe angelegt', 'Action created'],
  supersede: ['Aufgabe durch Korrektur ersetzt', 'Action replaced by correction'],
  complete: ['Aufgabe abgeschlossen', 'Action completed'],
  meeting: ['Besprechung importiert', 'Meeting imported'],
  incident: ['Gebäudevorfall aktualisiert', 'Building incident updated'],
  decide: ['Entscheidung festgehalten', 'Decision logged'],
  'case.handed_over': ['Gespräch übergeben', 'Call handed off'],
  'case.taken_over': ['Gespräch übernommen', 'Call accepted'],
  'case.returned_to_agent': ['Gespräch an Agent zurückgegeben', 'Call returned to agent'],
  'question.answered': ['Rückfrage beantwortet', 'Question answered'],
  'ticket.updated': ['Auftrag aktualisiert', 'Job updated'],
  'ticket.scheduled': ['Termin vereinbart', 'Job scheduled'],
  'ticket.work_reported': ['Arbeitsbericht eingegangen', 'Work report received'],
  'case.resolved': ['Fall gelöst', 'Case resolved'],
  'ticket.closed': ['Auftrag abgeschlossen', 'Job closed'],
  'compensation.decided': ['Entschädigung entschieden', 'Compensation decision'],
  'rule.decided': ['Regel entschieden', 'Rule decision'],
  'ticket.accepted': ['Auftrag angenommen', 'Job accepted'],
  'ticket.dispatch_requested': ['Beauftragung angefragt', 'Dispatch requested'],
  'ticket.dispatched': ['Auftrag übermittelt', 'Job dispatched'],
  'ticket.merged': ['Aufträge zusammengeführt', 'Jobs merged'],
  'plan.confirmed': ['Plan bestätigt', 'Plan confirmed'],
}
export function WorkActivity({ data, ids, t }: { data: WorkData; ids: Set<string>; t: Text }) {
  const rows = data.operations.audit.filter((a) => ids.has(a.itemId)).sort((a, b) => b.at.localeCompare(a.at))
  if (!rows.length) return null
  return (
    <details className="pl-work-sub pl-work-activity">
      <summary>
        {t('Aktivitätsverlauf', 'Activity history')} · {rows.length}
      </summary>
      <ul>
        {rows.map((event) => {
          const actor =
            sessionLabel(event.by, t) ?? data.roster.find((m) => m.id === event.by)?.label ??
            (event.by === 'case-routing'
              ? t('Fallverteilung', 'Case routing')
              : event.by === 'ticket-system'
                ? t('Auftragssystem', 'Ticket system')
                : event.by)
          return (
            <li key={event.id}>
              <div>
                <strong>
                  {event.decision
                    ? labelText(t, decisionNames[event.decision])
                    : events[event.action]
                      ? labelText(t, events[event.action])
                      : event.action}
                </strong>
                <small>
                  {actor} ·{' '}
                  {event.fromTeam &&
                    ownerLabel({ team: event.fromTeam, memberId: event.fromMemberId }, data, t) + ' → '}
                  {ownerLabel(event, data, t)}
                  {event.meetingId && ' · ' + t('Aus Besprechung', 'From meeting')}
                </small>
              </div>
              <time dateTime={event.at}>{displayEta(event.at, t)}</time>
            </li>
          )
        })}
      </ul>
    </details>
  )
}
