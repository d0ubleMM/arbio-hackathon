import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router'

/** The current time. Fixtures freeze it at the moment of the scene; live pages tick every 30 seconds. */
const NowContext = createContext<Date | null>(null)

export function NowProvider({ frozen, children }: { frozen?: string; children: ReactNode }) {
  const [now, setNow] = useState(() => (frozen ? new Date(frozen) : new Date()))
  useEffect(() => {
    if (frozen) {
      setNow(new Date(frozen))
      return
    }
    const timer = setInterval(() => setNow(new Date()), 30_000)
    return () => clearInterval(timer)
  }, [frozen])
  return <NowContext.Provider value={now}>{children}</NowContext.Provider>
}

export function useNow(): Date {
  return useContext(NowContext) ?? new Date()
}

/** Name of the fixture requested with ?demo=<name>, or null for live data. */
export function useDemoName(): string | null {
  const [params] = useSearchParams()
  const value = params.get('demo')
  return value && /^[a-z0-9-]{1,60}$/.test(value) ? value : null
}

/** Turns a media id into a URL the current audience may load. */
export type MediaResolver = (mediaId: string) => string

const MediaContext = createContext<MediaResolver>(() => '')

export function MediaProvider({ resolve, children }: { resolve: MediaResolver; children: ReactNode }) {
  return <MediaContext.Provider value={resolve}>{children}</MediaContext.Provider>
}

export function useMediaUrl(): MediaResolver {
  return useContext(MediaContext)
}
