import { useEffect, useRef, useState } from 'react'
import './desk-coach.css'

type Records = { label: string; value: string }[]
export interface Coaching {
  situation: string[]
  suggestion?: string
  tip?: string
  sources: Records
  listening: boolean
  heard?: {speaker: 'guest' | 'staff'; text: string}
}

const groups = [
  ['access', 'Door access', 'Zugang'],
  ['calendar', 'Booking', 'Buchung'],
  ['equipment', 'Equipment', 'Ausstattung'],
  ['housekeeping', 'Cleaning', 'Reinigung'],
] as const
type Group = typeof groups[number][0]

function RecordsList({records}: {records: Records}) {
  return <dl className="desk-records">{records.map(({label, value}, index) =>
    <div key={label + index}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
}

export function LiveDeskCoach({coach, german, canInsert, onInsert, onLookup}: {
  coach: Coaching; german: boolean; canInsert: boolean; onInsert: (text: string) => void
  onLookup: (group: Group, signal: AbortSignal) => Promise<Records>
}) {
  const t = (en: string, de: string) => german ? de : en
  const [selected, setSelected] = useState<Group>()
  const [result, setResult] = useState<Records>()
  const [failed, setFailed] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  async function lookup(group: Group) {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setSelected(group)
    setResult(undefined)
    setFailed(false)
    try {
      const records = await onLookup(group, controller.signal)
      if (!controller.signal.aborted) setResult(records)
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    }
  }
  return <aside className="desk-coach" aria-label={t('Live guidance', 'Gesprächshilfe')}>
    <header><h3>{t('Live guidance', 'Gesprächshilfe')}</h3><small>{t('Staff only', 'Nur fürs Team')}</small></header>
    {coach.situation.length > 0 && <div className="desk-situation">{coach.situation.join(' · ')}</div>}
    {coach.heard && <details className="desk-heard"><summary>{coach.heard.speaker === 'guest'
      ? t('Last guest message', 'Letzte Gastnachricht') : t('Last staff message', 'Letzter Teambeitrag')}</summary>
      <p>{coach.heard.text}</p></details>}
    <div className="desk-reply">
      <h4>{t('Suggested reply', 'Antwortvorschlag')}</h4>
      <p aria-live="polite" aria-atomic="true">{coach.suggestion}</p>
      {coach.suggestion && <button type="button" disabled={!canInsert} onClick={() => onInsert(coach.suggestion!)}>
        {t('Use in draft', 'In Entwurf übernehmen')}</button>}
    </div>
    {coach.tip && <p className="desk-tip"><strong>{t('Check next', 'Als Nächstes prüfen')}</strong> {coach.tip}</p>}
    {coach.sources.length > 0 && <details className="desk-evidence"><summary>{t('Supporting records', 'Belege')} ({coach.sources.length})</summary>
      <RecordsList records={coach.sources} /></details>}
    <section className="desk-lookup" aria-label={t('Look up records', 'Akten nachschlagen')}>
      <h4>{t('Look up records', 'Akten nachschlagen')}</h4>
      <div>{groups.map(([key,en,de]) => <button key={key} type="button" aria-pressed={selected === key}
        onClick={() => void lookup(key)}>{t(en,de)}</button>)}</div>
      {selected && <div aria-live="polite" aria-busy={!failed && result === undefined}>
        {failed ? <p role="alert">{t('Records could not be loaded.', 'Akten konnten nicht geladen werden.')} <button type="button"
          onClick={() => void lookup(selected)}>{t('Retry', 'Erneut versuchen')}</button></p>
          : result === undefined ? <p>{t('Looking up records…', 'Akten werden geladen …')}</p>
          : result.length ? <RecordsList records={result}/> : <p>{t('No matching record for this apartment.', 'Kein passender Eintrag für diese Wohnung.')}</p>}
      </div>}
    </section>
  </aside>
}
