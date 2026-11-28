import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { GuestMessage } from '@core/contracts'
import { MessageAttachment } from '../../app/MessageAttachment'
import { useMediaUrl } from '../../app/context'
import { formatWhen } from '../../app/format'
import { useI18n } from '../../app/i18n'
import { splitMessages } from '../logic'

interface Props {
  messages: GuestMessage[]
  now: Date
  /** Rendered between the heading and the messages (the read-aloud controls). */
  voice?: ReactNode
}

/** The assistant, the team and the guest; earlier messages from before are marked quietly. */
export function Conversation({ messages, now, voice }: Props) {
  const { t } = useI18n()
  const { earlier, recent } = splitMessages(messages)
  const seen = useRef<Set<string> | null>(null)
  const [entering, setEntering] = useState<ReadonlySet<string>>(new Set())

  useLayoutEffect(() => {
    const ids = messages.map((message) => message.id as string)
    if (seen.current) {
      const fresh = ids.filter((id) => !seen.current!.has(id))
      if (fresh.length) setEntering(new Set(fresh))
    }
    seen.current = new Set(ids)
  }, [messages])

  return (
    <section className="conversation" aria-labelledby="conversation-title">
      <h2 id="conversation-title" className="section-title">
        {t('guest.conversation')}
      </h2>
      {voice}
      {earlier.length > 0 && (
        <div className="conversation__earlier">
          <p className="conversation__divider">
            <span>{t('guest.earlier')}</span>
          </p>
          <p className="quiet conversation__note">{t('guest.earlierNote')}</p>
          <ol className="messages">
            {earlier.map((message) => (
              <MessageItem key={message.id} message={message} now={now} entering={false} />
            ))}
          </ol>
        </div>
      )}
      <ol className="messages" aria-live="polite" aria-relevant="additions">
        {recent.map((message) => (
          <MessageItem key={message.id} message={message} now={now} entering={entering.has(message.id)} />
        ))}
      </ol>
    </section>
  )
}

function MessageItem({ message, now, entering }: { message: GuestMessage; now: Date; entering: boolean }) {
  const { t, lang } = useI18n()
  const mediaUrl = useMediaUrl()
  const author = message.from === 'guest' ? t('guest.fromGuest') : message.from === 'team' ? t('guest.fromTeam') : t('guest.fromAssistant')
  const classes = ['message', `message--${message.from}`, message.historical && 'is-earlier', entering && 'is-entering'].filter(Boolean).join(' ')
  return (
    <li className={classes}>
      <p className="message__meta">
        <span>{author}</span>
        <time className="num" dateTime={message.at}>
          {formatWhen(message.at, now, lang)}
        </time>
      </p>
      {message.text && <p className="message__text">{message.text}</p>}
      {message.mediaIds.length > 0 && (
        <ul className="message__media">
          {message.mediaIds.map((mediaId) => (
            <li key={mediaId}>
              <MessageAttachment src={mediaUrl(mediaId)} kind={message.mediaKinds?.[mediaId]} />
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}
