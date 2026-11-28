import { useRef, useState, type FormEvent } from 'react'

export type Arrival = {
  revision: string | null
  plan?:
    | { kind: 'window'; from: string; to: string }
    | { kind: 'callback'; by: string }
    | { kind: 'arrived'; at: string }
  responses?: { answer: 'pending' | 'fits' | 'change'; constraint?: string; followUpAt: string; overdue: boolean }[]
}

export function ArrivalForm({
  arrival,
  offered,
  save,
}: {
  arrival: Arrival
  offered: boolean
  save: (body: object) => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [mode, setMode] = useState<'window' | 'callback' | 'arrived'>('window')
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const openedRevision = useRef(arrival.revision)
  const retry = useRef<{ key: string; id: string } | null>(null)
  const time = (at: string) =>
    new Date(at).toLocaleString('de-DE', {
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    })
  const plan = arrival.plan
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    if (openedRevision.current !== arrival.revision) {
      setError('Die Einsatzzeit wurde inzwischen geändert. Bitte prüfe den aktuellen Stand.')
      setEditing(false)
      return
    }
    const values = new FormData(e.currentTarget)
    const input =
      mode === 'window'
        ? { kind: mode, earliest: Number(values.get('earliest')), latest: Number(values.get('latest')) }
        : mode === 'callback'
          ? { kind: mode, minutes: Number(values.get('minutes')) }
          : { kind: mode }
    if (input.kind === 'window' && input.latest <= input.earliest) {
      setError('Das Ende muss nach dem Beginn liegen.')
      return
    }
    const key = JSON.stringify([arrival.revision, input])
    if (retry.current?.key !== key) retry.current = { key, id: crypto.randomUUID() }
    setBusy(true)
    setError('')
    try {
      await save({ requestId: retry.current.id, previousRevision: arrival.revision, plan: input })
      setEditing(false)
      retry.current = null
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-label="Ankunft beim Gast">
      {plan && (
        <p>
          <strong>
            {plan.kind === 'callback'
              ? 'Rückmeldung zugesagt'
              : plan.kind === 'arrived'
                ? 'Vor Ort'
                : 'Voraussichtliche Ankunft'}
          </strong>
          {' · '}
          {plan.kind === 'window'
            ? time(plan.from) + ' – ' + time(plan.to)
            : time(plan.kind === 'callback' ? plan.by : plan.at)}
        </p>
      )}
      {arrival.responses?.map((g, i) => (
        <div key={i}>
          {g.answer === 'fits' && <p>Dem Gast passt die Zeit.</p>}
          {g.answer === 'change' && (
            <p>
              <strong>Zeitwunsch des Gasts</strong> · {g.constraint} · Rückmeldung bis {time(g.followUpAt)}
            </p>
          )}
          {g.overdue && <p role="status">Rückmeldung überfällig. Der Gästeservice ist informiert.</p>}
        </div>
      ))}
      {!editing ? (
        <button
          type="button"
          onClick={() => {
            openedRevision.current = arrival.revision
            setEditing(true)
            setError('')
          }}
        >
          {offered ? 'Übernehmen und Gast informieren' : plan ? 'Einsatzstand aktualisieren' : 'Ankunft melden'}
        </button>
      ) : (
        <form className="crew-form" onSubmit={submit}>
          <label>
            Was soll der Gast erfahren?
            <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
              <option value="window">Voraussichtliche Ankunft</option>
              <option value="callback">Ankunft noch offen</option>
              <option value="arrived">Ich bin vor Ort</option>
            </select>
          </label>
          {mode === 'window' && (
            <>
              <label>
                Frühestens in Minuten
                <input required type="number" name="earliest" min="0" max="1439" defaultValue="30" />
              </label>
              <label>
                Spätestens in Minuten
                <input required type="number" name="latest" min="1" max="1440" defaultValue="45" />
              </label>
            </>
          )}
          {mode === 'callback' && (
            <label>
              Wann gibst du Rückmeldung? In Minuten
              <input required type="number" name="minutes" min="1" max="1440" defaultValue="15" />
            </label>
          )}
          <div className="crew-actions">
            <button disabled={busy}>{offered ? 'Übernehmen und mitteilen' : 'Gast informieren'}</button>
            <button type="button" disabled={busy} onClick={() => setEditing(false)}>
              Abbrechen
            </button>
          </div>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
