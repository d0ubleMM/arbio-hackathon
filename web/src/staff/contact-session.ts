import { useSyncExternalStore } from 'react'
import type { ContactCallView } from '@core/contracts'
import { contactMicrophone } from './contact-microphone'

type Mic = ReturnType<typeof contactMicrophone>
type Session = { question: string; id: string; mic: Mic; view?: ContactCallView; interrupted: boolean }
let current: Session | null = null
const listeners = new Set<() => void>()
function publish(next: Session | null) {
  current = next
  for (const fn of listeners) fn()
}
const subscribe = (fn: () => void) => {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
export const useContactSession = () =>
  useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  )

export function releaseContactSession(id?: string) {
  if (current && (!id || current.id === id)) {
    const { mic } = current
    publish(null)
    mic.dispose()
  }
}
export function openContactSession(question: string, id: string) {
  if (current) throw Error('A call is already active in this tab')
  const mic = contactMicrophone(
    question,
    id,
    (view) => {
      if (current?.id === id) publish({ ...current, view })
    },
    () => {
      if (current?.id === id) publish({ ...current, interrupted: true })
    },
  )
  publish({ question, id, mic, interrupted: false })
  return mic
}
export function activateContactSession(id: string, view: ContactCallView) {
  if (current?.id !== id) return
  current.mic.listen()
  publish({ ...current, view })
}
