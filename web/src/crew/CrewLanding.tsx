import { useEffect, useState } from 'react'
import { WorkspaceBrand } from '../app/WorkspaceBrand'
import { Navigate } from 'react-router'
import { RoleHome } from './Portal'

type Destination = 'loading' | 'choose' | 'retry' | 'maintenance' | 'cleaning'

/** A notification contains no private job URL. Recheck the current session when the crew app opens. */
export function CrewLanding() {
  const [destination, setDestination] = useState<Destination>('loading')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch('/api/crew/jobs', { credentials:'same-origin', cache:'no-store', signal:controller.signal })
        if (response.status === 401 || response.status === 403) return setDestination('choose')
        if (!response.ok) throw Error('Crew jobs unavailable')
        const { role } = await response.json()
        if (role !== 'maintenance' && role !== 'cleaning') throw Error('Unknown crew role')
        if (!controller.signal.aborted) setDestination(role)
      } catch {
        if (!controller.signal.aborted) setDestination('retry')
      }
    }
    void load()
    return () => controller.abort()
  }, [attempt])
  if (destination === 'maintenance' || destination === 'cleaning') return <Navigate replace to={'/crew/' + destination} />
  if (destination === 'choose') return <RoleHome />
  return <main className="crew" aria-live="polite">
    <WorkspaceBrand/>
    {destination === 'loading' ? <p>Aufträge werden geladen …</p> : <>
      <h1>Aufträge gerade nicht erreichbar</h1>
      <button onClick={() => { setDestination('loading'); setAttempt(n => n + 1) }}>Erneut versuchen</button>
    </>}
  </main>
}
