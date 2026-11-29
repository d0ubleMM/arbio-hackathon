import { useEffect, useRef, useState } from 'react'
import type { TicketPriority, TicketRow } from '@core/contracts'
import { useDemoName } from '../../app/context'

type MainGlyph = 'lock' | 'boiler' | 'building' | 'wifi' | 'water' | 'cleaning' | 'smoke' | 'washer' | 'euro' | 'bed' | 'wrench'
type BadgeGlyph = 'battery' | 'cross' | 'clock' | 'drop' | 'wave' | 'check' | 'alert'

export type TicketSymbolSize = 'xs' | 'sm' | 'md' | 'lg'

export interface FallbackSpec {
  main: MainGlyph
  badge: BadgeGlyph
  accent: string
}

const SIZE_PX: Record<TicketSymbolSize, number> = {
  xs: 44,
  sm: 56,
  md: 62,
  lg: 68,
}

/** Tracks symbol URLs already decoded during this browser session so tab switches render without a loading flash. */
const seenSymbols = new Set<string>()
const MAX_SEEN_SYMBOLS = 256
function markSeen(url: string): void {
  if (seenSymbols.size >= MAX_SEEN_SYMBOLS) {
    const oldest = seenSymbols.values().next().value
    if (oldest !== undefined) seenSymbols.delete(oldest)
  }
  seenSymbols.add(url)
}

const PRIORITY_ACCENT: Record<TicketPriority, string> = {
  emergency: '#D92D20',
  high: '#E0561B',
  normal: '#D08A14',
  low: '#67636C',
}

/** Stable 8-char hash of the ticket's situation fields (excludes status so progress updates do not reload the icon). */
export function ticketSymbolVersion(ticket: Pick<TicketRow, 'title' | 'priority' | 'scope' | 'team'>): string {
  const key = `${ticket.title}|${ticket.priority}|${ticket.scope.level}|${ticket.team}`
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function ticketSymbolUrl(ticket: Pick<TicketRow, 'ticketId' | 'title' | 'priority' | 'scope' | 'team'>): string {
  return `/api/staff/tickets/${encodeURIComponent(ticket.ticketId)}/symbol?v=${ticketSymbolVersion(ticket)}`
}

/** Deterministic 2-icon fallback used in static fixture mode or whenever Gemini image generation is unavailable. */
export function classifyTicketSymbol(ticket: Pick<TicketRow, 'title' | 'priority' | 'scope' | 'team'>): FallbackSpec {
  const text = ticket.title.toLowerCase()
  const accent = PRIORITY_ACCENT[ticket.priority]

  if (/(?:schloss|nuki|t[üu]r-?code|haust[üu]r-?code|zugangs-?code|schl[üu]ssel|ausgesperrt|lockout|door.?code|door.?lock|smart.?lock|keybox|padlock|\block\b|\bkey\b)/i.test(text)) {
    const lowBattery = /batter|akku|leer|schwach|low/i.test(text)
    return { main: 'lock', badge: lowBattery ? 'battery' : 'alert', accent }
  }
  if (/rauchmelder|smoke|alarm|feuermelder|piep/i.test(text)) {
    return { main: 'smoke', badge: 'wave', accent }
  }
  if (/wlan|wi-?fi|internet|router|netzwerk/i.test(text)) {
    return { main: 'wifi', badge: 'cross', accent }
  }
  if (/erstatt|refund|rechnung|invoice|zahlung|payment|gutschrift|kompensation/i.test(text) || ticket.team === 'finance') {
    return { main: 'euro', badge: 'check', accent }
  }
  if (/doppelbuchung|double.?book|überbuch|overbook|verlänger|extend|buchung|reservation/i.test(text) || ticket.team === 'central_ops') {
    return { main: 'bed', badge: 'alert', accent }
  }
  if (/wäschetrockner|waschmaschine|washer|spülmaschine|geschirrspüler|dishwasher|trockner|dryer|herd|ofen|oven|gerät|appliance/i.test(text)) {
    return { main: 'washer', badge: 'cross', accent }
  }
  if (/reinig|clean|wäsche|handtuch|towel|bettwäsche|linen|sauber/i.test(text) || ticket.team === 'cleaning') {
    return { main: 'cleaning', badge: 'clock', accent }
  }
  if (/heizung|kessel|therme|heating|boiler|radiator|kalt/i.test(text)) {
    if (ticket.scope.level === 'building' || /zentral|vorderhaus|gebäude|building|des hauses/i.test(text)) {
      return { main: 'building', badge: 'cross', accent }
    }
    return { main: 'boiler', badge: 'cross', accent }
  }
  if (/wasser|water|leck|leak|tropf|drip|hahn|tap|dusche|shower|abfluss|drain|warmwasser/i.test(text)) {
    return { main: 'water', badge: 'drop', accent }
  }
  if (ticket.scope.level === 'building') {
    return { main: 'building', badge: 'alert', accent }
  }
  return { main: 'wrench', badge: 'alert', accent }
}

function MainGlyphPaths({ glyph }: { glyph: MainGlyph }) {
  switch (glyph) {
    case 'lock':
      return (
        <>
          <path d="M22 27V21a10 10 0 0 1 20 0v6" fill="none" stroke="#17161A" strokeWidth="5" strokeLinecap="round" />
          <rect x="16" y="26" width="32" height="24" rx="5" fill="#17161A" />
          <circle cx="32" cy="36" r="3.2" fill="#F6F4F0" />
          <path d="M30.6 37.5h2.8l1 6.5h-4.8z" fill="#F6F4F0" />
        </>
      )
    case 'boiler':
      return (
        <>
          <rect x="17" y="14" width="28" height="36" rx="5" fill="#17161A" />
          <circle cx="31" cy="24" r="4.5" fill="#F6F4F0" />
          <path d="M31 24l2.5-2" stroke="#17161A" strokeWidth="2" strokeLinecap="round" />
          <path d="M31 33c3 3 4.5 5.4 4.5 7.5a4.5 4.5 0 1 1-9 0c0-2.1 1.5-4.5 4.5-7.5z" fill="#F6F4F0" />
        </>
      )
    case 'building':
      return (
        <>
          <path d="M16 50V18h30v32H16zm6-26v5h5v-5h-5zm13 0v5h5v-5h-5zm-13 9v5h5v-5h-5zm13 0v5h5v-5h-5zm-7 9v8h6v-8h-6z" fill="#17161A" />
          <rect x="12" y="48" width="38" height="3.5" rx="1.5" fill="#17161A" />
        </>
      )
    case 'wifi':
      return (
        <>
          <path d="M13 27a26 26 0 0 1 36 0" fill="none" stroke="#17161A" strokeWidth="5" strokeLinecap="round" />
          <path d="M20 35a16 16 0 0 1 22 0" fill="none" stroke="#17161A" strokeWidth="5" strokeLinecap="round" />
          <circle cx="31" cy="44" r="4" fill="#17161A" />
        </>
      )
    case 'water':
      return (
        <>
          <path d="M14 28h16c6 0 10 4 10 10v4h-7v-4a3 3 0 0 0-3-3H14v-7z" fill="#17161A" />
          <rect x="20" y="18" width="12" height="4" rx="2" fill="#17161A" />
          <rect x="24" y="21" width="4" height="7" fill="#17161A" />
          <rect x="12" y="25" width="4" height="13" rx="1.5" fill="#17161A" />
        </>
      )
    case 'cleaning':
      return (
        <>
          <path d="M39 14l5 5-15 15-5-5 15-15z" fill="#17161A" />
          <path d="M23 30l9 9-11 11-10-5 12-15z" fill="#17161A" />
        </>
      )
    case 'smoke':
      return (
        <>
          <circle cx="30" cy="34" r="17" fill="#17161A" />
          <circle cx="30" cy="34" r="9" fill="none" stroke="#F6F4F0" strokeWidth="3.2" strokeDasharray="16 8" />
          <circle cx="30" cy="34" r="3" fill="#F6F4F0" />
        </>
      )
    case 'washer':
      return (
        <>
          <rect x="16" y="15" width="30" height="35" rx="4" fill="#17161A" />
          <line x1="16" y1="24" x2="46" y2="24" stroke="#F6F4F0" strokeWidth="2.5" />
          <circle cx="22" cy="19.5" r="2" fill="#F6F4F0" />
          <circle cx="28" cy="19.5" r="2" fill="#F6F4F0" />
          <circle cx="31" cy="37" r="9" fill="#F6F4F0" />
          <circle cx="31" cy="37" r="5" fill="#17161A" />
        </>
      )
    case 'euro':
      return (
        <>
          <circle cx="30" cy="34" r="18" fill="#17161A" />
          <path d="M36 27a9 9 0 1 0 0 14M20 32h11M20 36h10" fill="none" stroke="#F6F4F0" strokeWidth="3.2" strokeLinecap="round" />
        </>
      )
    case 'bed':
      return (
        <>
          <path d="M13 22v26h5v-6h26v6h5V34a6 6 0 0 0-6-6H26v6h-8V22h-5z" fill="#17161A" />
          <circle cx="22" cy="29" r="3.2" fill="#17161A" />
        </>
      )
    case 'wrench':
      return (
        <path
          d="M41 18a10 10 0 0 0-12 12L16 43a3.5 3.5 0 0 0 5 5l13-13a10 10 0 0 0 12-12l-5 5-5-5 5-5z"
          fill="#17161A"
        />
      )
  }
}

function BadgeGlyphPaths({ glyph }: { glyph: BadgeGlyph }) {
  switch (glyph) {
    case 'battery':
      return (
        <>
          <rect x="40" y="13.5" width="11" height="7" rx="1.4" fill="none" stroke="#FFFFFF" strokeWidth="1.8" />
          <rect x="51.5" y="15.3" width="1.8" height="3.4" rx="0.6" fill="#FFFFFF" />
          <rect x="42.2" y="15.4" width="2.2" height="3.2" rx="0.4" fill="#FFFFFF" />
        </>
      )
    case 'cross':
      return <path d="M42.5 13.5l7 7m0-7l-7 7" stroke="#FFFFFF" strokeWidth="2.6" strokeLinecap="round" />
    case 'clock':
      return (
        <>
          <circle cx="46" cy="17" r="6" fill="none" stroke="#FFFFFF" strokeWidth="2" />
          <path d="M46 13.8V17l2.5 1.8" fill="none" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )
    case 'drop':
      return <path d="M46 11.2c2.8 3.2 4.3 5.4 4.3 7.3a4.3 4.3 0 1 1-8.6 0c0-1.9 1.5-4.1 4.3-7.3z" fill="#FFFFFF" />
    case 'wave':
      return (
        <>
          <path d="M41.5 15h2.2l2.8-2.4v8.8L43.7 19h-2.2z" fill="#FFFFFF" />
          <path d="M49 14.5a4 4 0 0 1 0 5" fill="none" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" />
        </>
      )
    case 'check':
      return <path d="M41.8 17.3l2.7 2.8 5.7-6" fill="none" stroke="#FFFFFF" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
    case 'alert':
      return (
        <>
          <path d="M46 12.2v5.4" stroke="#FFFFFF" strokeWidth="2.6" strokeLinecap="round" />
          <circle cx="46" cy="21" r="1.5" fill="#FFFFFF" />
        </>
      )
  }
}

export function FallbackSymbol({
  ticket,
  px = 62,
}: {
  ticket: Pick<TicketRow, 'title' | 'priority' | 'scope' | 'team'>
  px?: number
}) {
  const spec = classifyTicketSymbol(ticket)
  return (
    <svg className="ticket__symbol-svg" viewBox="6 6 52 52" width={px} height={px} aria-hidden="true">
      <rect x="6" y="6" width="52" height="52" fill="#F6F4F0" />
      <MainGlyphPaths glyph={spec.main} />
      <circle cx="46" cy="17" r="12.5" fill="#F6F4F0" />
      <circle cx="46" cy="17" r="10" fill={spec.accent} />
      <BadgeGlyphPaths glyph={spec.badge} />
    </svg>
  )
}

interface TicketSymbolProps {
  ticket: TicketRow
  demo?: boolean
  size?: TicketSymbolSize
  className?: string
}

function TicketSymbolInner({ ticket, demo, size = 'md', className }: Omit<TicketSymbolProps, 'demo'> & { demo: boolean }) {
  const px = SIZE_PX[size]
  const src = ticketSymbolUrl(ticket)
  const imgRef = useRef<HTMLImageElement>(null)
  const initialState = seenSymbols.has(src) ? 'loaded' : 'loading'
  const [status, setStatus] = useState<{ url: string; state: 'loading' | 'loaded' | 'error' }>({ url: src, state: initialState })
  const state = status.url === src ? status.state : initialState

  useEffect(() => {
    if (demo) return
    const img = imgRef.current
    if (img && img.complete) {
      if (img.naturalWidth > 0) {
        markSeen(src)
        setStatus({ url: src, state: 'loaded' })
      } else {
        seenSymbols.delete(src)
        setStatus({ url: src, state: 'error' })
      }
    } else {
      setStatus({ url: src, state: seenSymbols.has(src) ? 'loaded' : 'loading' })
    }
  }, [demo, src])

  const classes = ['ticket__symbol', `ticket__symbol--${size}`, className].filter(Boolean)

  if (demo || state === 'error') {
    return (
      <span className={[...classes, 'is-fallback'].join(' ')} aria-hidden="true">
        <FallbackSymbol ticket={ticket} px={px} />
      </span>
    )
  }

  return (
    <span className={[...classes, state === 'loaded' ? 'is-loaded' : 'is-loading'].join(' ')} aria-hidden="true">
      <img
        key={src}
        ref={imgRef}
        className="ticket__symbol-img"
        src={src}
        alt=""
        width={px}
        height={px}
        decoding="async"
        onLoad={() => {
          markSeen(src)
          setStatus({ url: src, state: 'loaded' })
        }}
        onError={() => {
          seenSymbols.delete(src)
          setStatus({ url: src, state: 'error' })
        }}
      />
    </span>
  )
}

/** At-a-glance Gemini-generated composite pictogram for a ticket (with automatic fallback in demo or offline mode). */
export function TicketSymbol({ demo, ...rest }: TicketSymbolProps) {
  const demoName = useDemoName()
  return <TicketSymbolInner {...rest} demo={demo ?? demoName !== null} />
}
