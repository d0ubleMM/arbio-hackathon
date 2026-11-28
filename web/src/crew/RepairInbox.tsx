export const crewJobStates: Record<string,string> = {
  dispatching:'Neuer Auftrag', dispatched:'Neuer Auftrag', accepted:'Angenommen', scheduled:'Termin vereinbart',
  awaiting_follow_up:'Nacharbeit', done_unconfirmed:'Bericht eingereicht', open:'Offen', declined:'Abgelehnt', closed:'Abgeschlossen',
}

export interface RepairListing {
  crewId: string
  available: boolean
  jobs: { id: string; title: string; unit: string; status?: string; priority?: string }[]
}

interface Props {
  listing?: RepairListing
  hasOtherJobs: boolean
  onOpen(id: string): void
  opening?: string
}

export function RepairInbox({listing, hasOtherJobs, onOpen, opening}: Props) {
  if (!listing) return hasOtherJobs ? null : <p role="status">Aufträge werden geladen …</p>
  if (!listing.available) return <p role="status">Einsätze können gerade nicht geladen werden. Wir versuchen es erneut.</p>
  if (!listing.jobs.length) return hasOtherJobs ? null :
    <p className="crew-empty">Dir ist aktuell kein Auftrag zugewiesen. Neue Aufträge erscheinen hier automatisch.</p>

  return <>
    {listing.jobs.map(job => {
      const status = crewJobStates[job.status ?? '']
      const urgent = job.priority === 'emergency' || job.priority === 'high'
      return <article key={job.id} className="crew-job">
      {(status || urgent) && <div className="crew-meta">
        {status && <strong>{status}</strong>}
        {urgent && <span>Dringend</span>}
      </div>}
      {job.unit ? <><h2>{job.unit}</h2><h3>{job.title}</h3></> : <h2>{job.title}</h2>}
      <button type="button" disabled={!!opening} onClick={() => onOpen(job.id)}>{opening === job.id ? 'Auftrag öffnet …' : 'Auftrag öffnen'}</button>
      </article>
    })}
  </>
}
