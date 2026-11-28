export interface RepairListing {
  available: boolean
  jobs: { id: string; title: string; unit: string }[]
}

interface Props {
  listing?: RepairListing
  hasOtherJobs: boolean
  onOpen(id: string): void
  error?: string
}

export function RepairInbox({listing, hasOtherJobs, onOpen, error}: Props) {
  if (!listing) return hasOtherJobs ? null : <p role="status">Aufträge werden geladen …</p>
  if (!listing.available) return <p role="status">Reparaturaufträge können gerade nicht geladen werden. Wir versuchen es erneut.</p>
  if (!listing.jobs.length) return hasOtherJobs ? null :
    <p className="crew-empty">Dir ist aktuell kein Auftrag zugewiesen. Neue Aufträge erscheinen hier automatisch.</p>

  return <section>
    <h2>Reparaturberichte</h2>
    {listing.jobs.map(job => <article key={job.id} className="crew-job">
      <h3>{job.unit}</h3>
      <p>{job.title}</p>
      <button onClick={() => onOpen(job.id)}>Reparaturvideo und Bericht öffnen</button>
    </article>)}
    {error && <p role="alert">{error}</p>}
  </section>
}
