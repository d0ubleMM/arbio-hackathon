import type { RepairAnalysis, Text } from './api'
import './repair-evidence.css'

export function videoTimestamp(seconds: number) {
  const time = Math.floor(seconds)
  return `${Math.floor(time / 60)}:${String(time % 60).padStart(2, '0')}`
}

export function RepairObservations({ visual, t }: { visual: RepairAnalysis['visual']; t: Text }) {
  if (!visual) return null
  if (visual.status !== 'observed' || !visual.observations.length) {
    return <p className="repair-evidence-note">{visual.status === 'unavailable'
      ? t('Die Bildauswertung ist nicht verfügbar.', 'Visual analysis is unavailable.')
      : t('In den geprüften Bildern war kein eindeutiges Reparaturdetail erkennbar.', 'No clear repair detail was visible in the sampled frames.')}</p>
  }
  return <section className="repair-observations">
    <h3>{t('Im Bild zu sehen', 'Visible in the video')}</h3>
    <ul>{visual.observations.map(({atSeconds, label}, index) => <li key={index}>
      <time dateTime={`PT${atSeconds}S`}>{videoTimestamp(atSeconds)}</time><span>{label}</span>
    </li>)}</ul>
  </section>
}

export function RepairEvidence({ analysis, t }: { analysis: RepairAnalysis; t: Text }) {
  const messages = {
    extracted: t('Der gesprochene Bericht wurde ausgewertet. Prüfe die Angaben vor dem Bestätigen.', 'The spoken account was analyzed. Review the details before confirming.'),
    no_audio: t('Die Aufnahme hat keine Tonspur.', 'This recording has no audio track.'),
    unavailable: t('Die Sprachauswertung ist gerade nicht verfügbar.', 'Speech analysis is currently unavailable.'),
    unrecognized: t('Aus dem Ton ließen sich keine eindeutigen Angaben übernehmen.', 'No clear repair details could be extracted from the audio.'),
  }
  return <div className="repair-evidence"><p>{messages[analysis.narration]}</p><RepairObservations visual={analysis.visual} t={t} /></div>
}
