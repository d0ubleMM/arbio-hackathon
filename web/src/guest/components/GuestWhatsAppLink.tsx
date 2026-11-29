import { useEffect, useRef, useState } from 'react'
import { api } from '../../api/client'
import { useI18n } from '../../app/i18n'

export function GuestWhatsAppLink({ token }: { token: string }) {
  const { t } = useI18n()
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => { request.current?.abort() }, [token])

  async function open() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setFailed(false)
    try {
      const result = await api.guestWhatsApp(token, AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]))
      if (!result.ok) throw new Error('Unavailable')
      const data: unknown = result.data
      if (!data || typeof data !== 'object' || !('url' in data) || typeof data.url !== 'string') throw new Error('Invalid link')
      const url = new URL(data.url)
      if (url.origin !== 'https://wa.me' || url.username || url.password) throw new Error('Invalid link')
      if (!controller.signal.aborted) window.location.assign(url.href)
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      if (!controller.signal.aborted) setPending(false)
      request.current = null
    }
  }

  return <div>
    <button type="button" className="link-button link-button--small" disabled={pending} aria-busy={pending} onClick={() => void open()}>
      {t(pending ? 'guest.openingWhatsApp' : 'guest.openWhatsApp')}
    </button>
    {failed && <p className="field-hint is-urgent" role="alert">{t('guest.whatsAppUnavailable')}</p>}
  </div>
}
