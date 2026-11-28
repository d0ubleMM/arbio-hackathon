import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { errorMessage, word, type Text } from './api'

export function Feedback({ error, t, retry }: { error: unknown; t: Text; retry?: () => void }) {
  if (!error) return null
  return (
    <div className="pl-notice error" role="alert">
      {errorMessage(error, t)}{' '}
      {retry && (
        <button className="pl-text-button" onClick={retry}>
          {t('Erneut versuchen', 'Try again')}
        </button>
      )}
    </div>
  )
}

export function Loading({ t }: { t: Text }) {
  return (
    <p role="status" className="pl-muted">
      {t('Wird geladen …', 'Loading …')}
    </p>
  )
}

export function Chip({ status, t }: { status: string; t: Text }) {
  const state = /^(waiting.*|handed_over|needs_info|blocked)$/.test(status)
    ? 'attention'
    : /^(resolved|closed|done|completed)$/.test(status)
      ? 'done'
      : 'normal'
  return (
    <span className={'pl-chip ' + state}>
      <i aria-hidden="true" />
      {word(status, t)}
    </span>
  )
}

export function Modal({
  title,
  close,
  children,
  t,
}: {
  title: string
  close: () => void
  children: ReactNode
  t: Text
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    return () => node?.close()
  }, [])
  return (
    <dialog ref={dialog} className="pl-modal" onCancel={close} aria-labelledby="pl-dialog-title">
      <div className="pl-modal-heading">
        <h2 id="pl-dialog-title">{title}</h2>
        <button aria-label={t('Schließen', 'Close')} className="pl-close" onClick={close}>
          ×
        </button>
      </div>
      {children}
    </dialog>
  )
}

export function ShareLink({ link, technician, t }: { link: string; technician?: boolean; t: Text }) {
  const input = useRef<HTMLInputElement>(null)
  const [copy, setCopy] = useState<'idle' | 'yes' | 'manual'>('idle')
  const name = technician ? t('Persönlicher Auftragslink', 'Private job link') : t('Persönlicher Gästelink', 'Private guest link')
  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(link)
      setCopy('yes')
    } catch {
      input.current?.focus()
      input.current?.select()
      setCopy('manual')
    }
  }
  return (
    <div className="pl-share">
      <label>
        {name}
        <input ref={input} value={link} readOnly onFocus={(e) => e.target.select()} />
      </label>
      <p>{technician ? t('Teile diesen Link mit der zuständigen Fachkraft.', 'Share this link with the technician assigned to this job.') : t('Teile diesen Link direkt mit dem Gast.', 'Share this link directly with the guest.')}</p>
      <div className="pl-actions">
        <button type="button" className="pl-button solid" onClick={() => void copyLink()}>
          {t('Link kopieren', 'Copy link')}
        </button>
        <a className="pl-button" href={link} target="_blank" rel="noreferrer">
          {t('Link öffnen', 'Open link')} ↗
        </a>
      </div>
      {copy !== 'idle' && (
        <span role="status">
          {copy === 'yes'
            ? t('Kopiert.', 'Copied.')
            : t(
                'Link markiert. Kopiere ihn mit deinem Browser.',
                'Link selected. Copy it using your browser.',
              )}
        </span>
      )}
    </div>
  )
}

export function Transcript({
  messages,
  t,
}: {
  messages: { id: string; from: string; text: string; at?: string }[]
  t: Text
}) {
  const box = useRef<HTMLOListElement>(null)
  const stickToEnd = useRef(true)
  const last = messages.at(-1)?.id
  const locale = t('de-DE', 'en-GB')
  const formats = useMemo(() => ({
    today: new Intl.DateTimeFormat(locale, { timeStyle: 'short' }),
    full: new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' }),
  }), [locale])
  const today = new Date().toDateString()
  useEffect(() => {
    const el = box.current
    if (el && stickToEnd.current) el.scrollTop = el.scrollHeight
  }, [last])
  return messages.length ? (
    <ol
      className="pl-conversation"
      ref={box}
      onScroll={() => {
        const e = box.current
        if (e) stickToEnd.current = e.scrollHeight - e.clientHeight - e.scrollTop < 48
      }}
    >
      {messages.map((m, i) => {
        const date = m.at ? new Date(m.at) : undefined
        return (
          <li key={m.id || i} className={m.from === 'guest' ? 'from-guest' : ''}>
            <div className="pl-conversation-byline">
              <b>{m.from === 'staff' ? t('Serviceteam', 'Service team') : word(m.from, t)}</b>
              {date && Number.isFinite(date.valueOf()) && (
                <time dateTime={m.at} title={formats.full.format(date)}>
                  {(date.toDateString() === today ? formats.today : formats.full).format(date)}
                </time>
              )}
            </div>
            <p>{m.text}</p>
          </li>
        )
      })}
    </ol>
  ) : (
    <p className="pl-empty">
      {t(
        'Hier erscheinen die Beiträge, sobald das Gespräch beginnt.',
        'Messages appear here when the conversation starts.',
      )}
    </p>
  )
}
