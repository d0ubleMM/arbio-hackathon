import { useEffect } from 'react'
import { Link, useLocation } from 'react-router'
import { contactCallRequest } from '../api/client'
import { useI18n } from '../app/i18n'
import { IconMic } from '../app/icons'
import { releaseContactSession, useContactSession } from './contact-session'

/** The microphone belongs to this staff tab, including while its operator consults the ticket. */
export function ContactCallActivity() {
  const session = useContactSession(),
    { pathname, search } = useLocation()
  const id = session?.id,
    question = session?.question,
    listening = !!session?.view?.call
  const staff = (pathname === '/staff' || pathname.startsWith('/staff/')) && !new URLSearchParams(search).has('demo')
  useEffect(() => {
    if (!id || !question) return
    if (!staff) {
      releaseContactSession(id)
      return
    }
    const unload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    const close = () => releaseContactSession(id)
    const controller = new AbortController()
    const timer = setInterval(async () => {
      if (!listening) return
      const result = await contactCallRequest(question, '', undefined, controller.signal).catch(() => undefined)
      if (
        result &&
        (result.ok
          ? result.data.call?.id !== id || !result.data.call.mine || result.data.call.state !== 'listening'
          : [401, 403, 404].includes(result.error.status))
      )
        close()
    }, 5000)
    window.addEventListener('beforeunload', unload)
    window.addEventListener('pagehide', close)
    return () => {
      controller.abort()
      clearInterval(timer)
      window.removeEventListener('beforeunload', unload)
      window.removeEventListener('pagehide', close)
    }
  }, [id, question, staff, listening])
  if (!session || !staff || (pathname === '/staff' && new URLSearchParams(search).get('question') === question))
    return null
  return <ContactCallReturn floating />
}

export function ContactCallReturn({ floating = false }: { floating?: boolean }) {
  const session = useContactSession()
  const { lang } = useI18n()
  if (!session) return null
  return (
    <Link
      className={floating ? 'contact-activity btn btn--primary' : 'btn btn--secondary'}
      to={'/staff?question=' + encodeURIComponent(session.question)}
    >
      <IconMic />
      {session.interrupted
        ? lang === 'de'
          ? 'Mikrofon angehalten'
          : 'Microphone stopped'
        : lang === 'de'
          ? 'Zur laufenden Mitschrift'
          : 'Return to live transcript'}
    </Link>
  )
}
