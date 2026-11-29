import { Fragment, useLayoutEffect, useRef, type ReactNode } from 'react'
import { IconVideo } from '../app/icons'
import { GuestAttachmentBubble } from './GuestChatAttachment'
import type { GuestCase, Text } from './api'

export function GuestChatThread({ data, api, t, language, practiceCamera, recordVideo, callLive, children }: {
  data: GuestCase; api: string; t: Text; language: string; practiceCamera: boolean; recordVideo?: () => void; callLive?: () => void; children: ReactNode
}) {
  const rows = [
    ...data.messages.map(message => ({ id: message.id, seq: message.seq, at: message.at, message, attachment: undefined })),
    ...(data.attachments ?? []).map(attachment => ({ id: attachment.id, seq: attachment.seq, at: attachment.at, message: undefined, attachment })),
  ].sort((a, b) => a.seq !== undefined && b.seq !== undefined ? a.seq - b.seq : (a.at ?? '').localeCompare(b.at ?? ''))
  const viewport = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)
  const last = rows.at(-1)
  useLayoutEffect(() => {
    const el = viewport.current
    if (el && atEnd.current) el.scrollTop = el.scrollHeight
  }, [last?.id, rows.length, data.plan?.version, data.appointments?.length, data.entryConsents?.length, data.serviceVoucher?.status])
  const latestRequest = rows.findLast(row => row.message?.mediaRequest === 'video')
  const needsVideo = latestRequest && !rows.some(row => row.attachment?.kind === 'video' && row.seq! > (latestRequest.seq ?? 0))
  let previousDay = ''
  return <div className="gc-thread" ref={viewport} onScroll={e => {
    const el = e.currentTarget
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 75
  }}>
    <div className="gc-flow" role="log" aria-label={t('Gesprächsverlauf', 'Conversation')} aria-relevant="additions">
      {!rows.length && <p className="gc-empty">{t('Wie können wir dir helfen?', 'How can we help?')}</p>}
      {rows.map(row => {
        const { message, attachment } = row
        const own = !message || message.from === 'guest'
        const date = row.at ? new Date(row.at) : undefined
        const validDate = date && Number.isFinite(date.getTime()) ? date : undefined
        const day = validDate?.toDateString() ?? ''
        const newDay = day && day !== previousDay
        previousDay = day
        const label = own ? t('Du', 'You') : message?.from === 'team' ? t('Serviceteam', 'Service team') : t('Gästeservice', 'Guest service')
        return <Fragment key={(attachment ? 'file-' : 'msg-') + row.id}>
          {newDay && <div className="gc-day">{day === new Date().toDateString() ? t('Heute', 'Today') : validDate!.toLocaleDateString(language, { day: 'numeric', month: 'short' })}</div>}
          <article className={'gc-bubble ' + (own ? 'gc-out' : 'gc-in')} aria-label={label}>
            {message?.from === 'team' && <strong className="gc-byline">{label}</strong>}
            {message && <p>{message.text}</p>}
            {attachment && <GuestAttachmentBubble api={api} attachment={attachment} t={t} />}
            {needsVideo && latestRequest?.id === row.id && callLive && <button className="gc-video-cta rt-invite" onClick={callLive}>
              <IconVideo size={21}/><span><strong>{practiceCamera ? t('Gemeinsam live ansehen', 'Look together live') : t('Video über WhatsApp anfragen', 'Request video on WhatsApp')}</strong>
                <small>{practiceCamera ? t('Videoanruf mit dem Assistenten', 'Video call with the assistant') : t('Im Arbio-Chat deiner Buchung', 'In the Arbio chat for your booking')}</small></span>
            </button>}
            {needsVideo && latestRequest?.id === row.id && recordVideo && <button className="gc-video-cta" onClick={recordVideo}>
              <IconVideo size={21}/><span><strong>{t('Video aufnehmen', 'Record video')}</strong><small>{t('Mit Ton · bis zu 30 Sek.', 'With sound · up to 30 sec')}</small></span>
            </button>}
            {validDate && <time dateTime={row.at}>{validDate.toLocaleTimeString(language, {hour:'2-digit', minute:'2-digit'})}</time>}
          </article>
        </Fragment>
      })}
    </div>
    {children}
  </div>
}
