import { useState, useSyncExternalStore } from 'react'
import type { TicketPriority, TicketRow } from '@core/contracts'
import { thermalWorkMotif } from '../../../../src/shared/ticket-artwork'
import { useDemoName } from '../../app/context'

type MainGlyph = 'lock' | 'boiler' | 'building' | 'wifi' | 'water' | 'cleaning' | 'smoke' | 'washer' | 'euro' | 'bed' | 'wrench'
type BadgeGlyph = 'battery' | 'cross' | 'clock' | 'drop' | 'wave' | 'check' | 'alert'

export type TicketSymbolSize = 'xs' | 'sm' | 'md' | 'lg'

export interface FallbackSpec {
  main: MainGlyph
  badge: BadgeGlyph
  accent: string
}

function onNetworkChange(refresh: () => void): () => void {
  window.addEventListener('offline', refresh)
  window.addEventListener('online', refresh)
  return () => {
    window.removeEventListener('offline', refresh)
    window.removeEventListener('online', refresh)
  }
}

export function useArtworkOnline(): boolean {
  return useSyncExternalStore(onNetworkChange, () => navigator.onLine, () => true)
}

const SIZE_PX: Record<TicketSymbolSize, number> = {
  xs: 44,
  sm: 56,
  md: 62,
  lg: 68,
}

const PRIORITY_ACCENT: Record<TicketPriority, string> = {
  emergency: '#D92D20',
  high: '#E0561B',
  normal: '#D08A14',
  low: '#67636C',
}

/** Refresh a cached thumbnail when a live update changes the situation or its current action. */
export function ticketSymbolVersion(ticket: TicketRow): string {
  const key = JSON.stringify([
    ticket.title, ticket.category, ticket.priority, ticket.status, ticket.scope.level, ticket.team,
    ticket.owner, ticket.nextStep, ticket.nextQuestionId, ticket.revision,
  ])
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function ticketSymbolUrl(ticket: TicketRow): string {
  return `/api/staff/ticket-artwork/${encodeURIComponent(ticket.ticketId)}/image?cached=1&v=${ticketSymbolVersion(ticket)}`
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
  const thermal = thermalWorkMotif(text)
  if (thermal === 'cleanliness') return { main: 'cleaning', badge: 'clock', accent }
  if (thermal === 'hot_water') return { main: 'water', badge: 'cross', accent }
  if (thermal === 'heating') {
    const building = ticket.scope.level === 'building' || /zentral|vorderhaus|gebäude|building|des hauses/i.test(text)
    return { main: building ? 'building' : 'boiler', badge: 'cross', accent }
  }
  if (/erstatt|refund|rechnung|invoice|zahlung|payment|gutschrift|kompensation/i.test(text)) {
    return { main: 'euro', badge: 'check', accent }
  }
  if (/doppelbuchung|double.?book|überbuch|overbook|verlänger|extend|buchung|reservation/i.test(text)) {
    return { main: 'bed', badge: 'alert', accent }
  }
  if (/wäschetrockner|waschmaschine|washer|spülmaschine|geschirrspüler|dishwasher|trockner|dryer|herd|ofen|oven|gerät|appliance/i.test(text)) {
    return { main: 'washer', badge: 'cross', accent }
  }
  if (/wasser|water|leck|leak|tropf|drip|hahn|tap|dusche|shower|abfluss|drain|warmwasser/i.test(text)) {
    return { main: 'water', badge: 'drop', accent }
  }
  if (/reinig|clean|wäsche|handtuch|towel|bettwäsche|linen|sauber/i.test(text)) {
    return { main: 'cleaning', badge: 'clock', accent }
  }
  if (ticket.team === 'cleaning') return { main: 'cleaning', badge: 'clock', accent }
  if (ticket.team === 'finance') return { main: 'euro', badge: 'check', accent }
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
          <path d="M22 27V21a10 10 0 0 1 20 0v6" fill="none" stroke="var(--ink, #17161a)" strokeWidth="5" strokeLinecap="round" />
          <rect x="16" y="26" width="32" height="24" rx="5" fill="var(--ink, #17161a)" />
          <circle cx="32" cy="36" r="3.2" fill="var(--symbol-paper, #f6f4f0)" />
          <path d="M30.6 37.5h2.8l1 6.5h-4.8z" fill="var(--symbol-paper, #f6f4f0)" />
        </>
      )
    case 'boiler':
      return (
        <>
          <rect x="17" y="14" width="28" height="36" rx="5" fill="var(--ink, #17161a)" />
          <circle cx="31" cy="24" r="4.5" fill="var(--symbol-paper, #f6f4f0)" />
          <path d="M31 24l2.5-2" stroke="var(--ink, #17161a)" strokeWidth="2" strokeLinecap="round" />
          <path d="M31 33c3 3 4.5 5.4 4.5 7.5a4.5 4.5 0 1 1-9 0c0-2.1 1.5-4.5 4.5-7.5z" fill="var(--symbol-paper, #f6f4f0)" />
        </>
      )
    case 'building':
      return (
        <>
          <path d="M16 50V18h30v32H16zm6-26v5h5v-5h-5zm13 0v5h5v-5h-5zm-13 9v5h5v-5h-5zm13 0v5h5v-5h-5zm-7 9v8h6v-8h-6z" fill="var(--ink, #17161a)" />
          <rect x="12" y="48" width="38" height="3.5" rx="1.5" fill="var(--ink, #17161a)" />
        </>
      )
    case 'wifi':
      return (
        <>
          <path d="M13 27a26 26 0 0 1 36 0" fill="none" stroke="var(--ink, #17161a)" strokeWidth="5" strokeLinecap="round" />
          <path d="M20 35a16 16 0 0 1 22 0" fill="none" stroke="var(--ink, #17161a)" strokeWidth="5" strokeLinecap="round" />
          <circle cx="31" cy="44" r="4" fill="var(--ink, #17161a)" />
        </>
      )
    case 'water':
      return (
        <>
          <path d="M14 28h16c6 0 10 4 10 10v4h-7v-4a3 3 0 0 0-3-3H14v-7z" fill="var(--ink, #17161a)" />
          <rect x="20" y="18" width="12" height="4" rx="2" fill="var(--ink, #17161a)" />
          <rect x="24" y="21" width="4" height="7" fill="var(--ink, #17161a)" />
          <rect x="12" y="25" width="4" height="13" rx="1.5" fill="var(--ink, #17161a)" />
        </>
      )
    case 'cleaning':
      return (
        <>
          <path d="M39 14l5 5-15 15-5-5 15-15z" fill="var(--ink, #17161a)" />
          <path d="M23 30l9 9-11 11-10-5 12-15z" fill="var(--ink, #17161a)" />
        </>
      )
    case 'smoke':
      return (
        <>
          <circle cx="30" cy="34" r="17" fill="var(--ink, #17161a)" />
          <circle cx="30" cy="34" r="9" fill="none" stroke="var(--symbol-paper, #f6f4f0)" strokeWidth="3.2" strokeDasharray="16 8" />
          <circle cx="30" cy="34" r="3" fill="var(--symbol-paper, #f6f4f0)" />
        </>
      )
    case 'washer':
      return (
        <>
          <rect x="16" y="15" width="30" height="35" rx="4" fill="var(--ink, #17161a)" />
          <line x1="16" y1="24" x2="46" y2="24" stroke="var(--symbol-paper, #f6f4f0)" strokeWidth="2.5" />
          <circle cx="22" cy="19.5" r="2" fill="var(--symbol-paper, #f6f4f0)" />
          <circle cx="28" cy="19.5" r="2" fill="var(--symbol-paper, #f6f4f0)" />
          <circle cx="31" cy="37" r="9" fill="var(--symbol-paper, #f6f4f0)" />
          <circle cx="31" cy="37" r="5" fill="var(--ink, #17161a)" />
        </>
      )
    case 'euro':
      return (
        <>
          <circle cx="30" cy="34" r="18" fill="var(--ink, #17161a)" />
          <path d="M36 27a9 9 0 1 0 0 14M20 32h11M20 36h10" fill="none" stroke="var(--symbol-paper, #f6f4f0)" strokeWidth="3.2" strokeLinecap="round" />
        </>
      )
    case 'bed':
      return (
        <>
          <path d="M13 22v26h5v-6h26v6h5V34a6 6 0 0 0-6-6H26v6h-8V22h-5z" fill="var(--ink, #17161a)" />
          <circle cx="22" cy="29" r="3.2" fill="var(--ink, #17161a)" />
        </>
      )
    case 'wrench':
      return (
        <path
          d="M41 18a10 10 0 0 0-12 12L16 43a3.5 3.5 0 0 0 5 5l13-13a10 10 0 0 0 12-12l-5 5-5-5 5-5z"
          fill="var(--ink, #17161a)"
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
      <rect x="6" y="6" width="52" height="52" fill="var(--symbol-paper, #f6f4f0)" />
      <MainGlyphPaths glyph={spec.main} />
      <circle cx="46" cy="17" r="12.5" fill="var(--symbol-paper, #f6f4f0)" />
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

/** Show a local pictogram immediately and reuse a previously generated raster when available. */
export function TicketSymbol({ ticket, demo, size = 'md', className }: TicketSymbolProps) {
  const demoName = useDemoName()
  const online = useArtworkOnline()
  const px = SIZE_PX[size]
  const src = !online || (demo ?? demoName !== null) || ticket.status === 'closed' ? undefined : ticketSymbolUrl(ticket)
  const [loaded, setLoaded] = useState<string>()
  const [failed, setFailed] = useState<string>()
  const classes = ['ticket__symbol', `ticket__symbol--${size}`, className].filter(Boolean).join(' ')
  return (
    <span className={classes} aria-hidden="true">
      <FallbackSymbol ticket={ticket} px={px} />
      {src && failed !== src && (
        <img
          key={src}
          className="ticket__symbol-img"
          src={src}
          alt=""
          width={px}
          height={px}
          loading="lazy"
          decoding="async"
          style={loaded === src ? undefined : { visibility: 'hidden' }}
          onLoad={() => setLoaded(src)}
          onError={() => setFailed(src)}
        />
      )}
    </span>
  )
}
