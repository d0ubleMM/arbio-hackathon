import { useCallback, useEffect, useRef, useState } from 'react'
import type { CaseHandler, VoiceMessage } from '../voice/playback'
import type { Money } from '@core/contracts'

export type Language = 'de' | 'en'
export type Text = (de: string, en: string) => string
export interface Appointment {
  ticketId: string
  label?: string
  offerId: string
  status: 'offered' | 'booking' | 'confirmed' | 'alternatives_requested'
  timezone: string
  source: 'simulated' | 'external' | 'operational'
  slots: { id: string; from: string; to: string; recommended: boolean; conflict: boolean }[]
  selectedSlotId?: string
}
export interface EntryConsent {
  ticketId: string
  label?: string
  visitId: string
  source?: 'simulated' | 'external' | 'operational'
  mode: 'vonage' | 'demo' | 'disabled'
  status: 'required' | 'granted' | 'demo_granted' | 'unavailable'
  verifiedByVonage?: true
  window: { from: string; to: string }
  timezone: string
}
export type RepairResult = 'fixed' | 'not_fixed' | 'needs_part' | 'no_access' | 'partial' | 'unknown'
export interface RepairFields {
  workPerformed: string
  failureReason: string
  part: string
  nextAction: string
  result: RepairResult
}
export interface RepairReport extends RepairFields {
  at: string
  mediaId: string
  videoUrl?: string
  visual?: RepairAnalysis['visual']
}
export type RepairLesson = { de: string; en: string }
export interface FieldJob {
  status: string
  revision: number
  team: string
  assignee?: string
  queue: boolean
  canAccept: boolean
  canReport: boolean
  requireCompletionVideo?: boolean
  window?: {from:string; to:string}
  candidates?: {id:string; name:string}[]
  latestReport?: string
  recordedBy?: {kind:'staff';staffId:string}
}
export interface TechnicianJob {
  description?: string
  address?: string
  fieldJob?: FieldJob
  mayEnter?: boolean
  title: string
  unitLabel: string
  language: Language
  canReport: boolean
  pending?: RepairDraft
  reports: RepairReport[]
  lessons: RepairLesson[]
}
export interface RepairAnalysis {
  durationSeconds: number
  narration: 'extracted' | 'no_audio' | 'unavailable' | 'unrecognized'
  draft: RepairFields
  visual?: {
    status: 'observed' | 'unclear' | 'unavailable'
    observations: { atSeconds: number; label: string }[]
  }
}
export interface RepairDraft extends RepairAnalysis {
  reviewed?: boolean
  outcomeCheck?: boolean
  videoUrl?: string
  mediaId: string
}
export interface Job {
  fieldJob?: FieldJob
  wifiDiagnostics?: string[]
  wifiAcceptedBy?: string
  wifiRevision?: number
  canInviteTechnician?: boolean
  lessons?: RepairLesson[]
  reports?: RepairReport[]
  id: string
  title: string
  status: string
  team: string
  externalId?: string
  ticketSource?: 'simulated' | 'external' | 'internal' | 'operational'
  eta?: string
}
export interface Desk {
  ownershipUnavailable?: boolean
  staffActor?: string
  shareOrigin?: string
  source?: string
  reservations: { id: string; unitLabel: string; buildingLabel: string }[]
  cases: {
    mainCaseId?: string
    claimable?: boolean
    id: string
    headline: string
    unitLabel: string
    language: string
    phase: string
    status: string
  }[]
}
export type ServiceAction = 'approve' | 'reject' | 'offer' | 'done'
export interface PilotQuestion {
  id: string
  text: string
  service?: { kind: 'voucher_approval' | 'voucher_delivery' | 'task'; actions: ServiceAction[]; amount?: Money }
}
export interface ServiceVoucher {
  status: 'offered' | 'accepted' | 'declined'
  amount: Money
  canAccept: boolean
  verificationAvailable?: boolean
}
export interface StaffCase {
  ownershipUnavailable?: boolean
  mainCaseId?: string
  mainCaseUrl?: string
  shareOrigin?: string
  appointments?: Appointment[]
  entryConsents?: EntryConsent[]
  headline: string
  language: string
  unitLabel: string
  transcript: { id: string; from: string; text: string; at?: string }[]
  media?: { id: string; kind: string; url: string }[]
  jobs: Job[]
  partnerJobs?: { title: string; when: string; status: string }[]
  questions: PilotQuestion[]
}
export interface GuestAttachment {
  id: string
  kind: 'photo' | 'video'
  at: string
  seq: number
  durationSeconds?: number
}
export interface GuestCase {
  serviceVoucher?: ServiceVoucher
  aiAudioAvailable?: boolean
  cameraEntry?: { kind: 'practice' } | { kind: 'browser' } | { kind: 'whatsapp'; url: string } | { kind: 'unavailable' }
  resumeHeatingVideo?: true
  attachments?: GuestAttachment[]
  ownershipUnavailable?: boolean
  routerPhoto?: boolean
  handedToMain?: boolean
  appointments?: Appointment[]
  entryConsents?: EntryConsent[]
  language: string
  handledBy: CaseHandler
  messages: (VoiceMessage & { at?: string; seq?: number; mediaRequest?: 'video' })[]
  speechAvailable: boolean
  unitLabel: string
  headline: string
  status?: string
  canConfirmResolution?: boolean
  plan?: { id: string; version: number; steps: string[] }
  tasks: { label: string; status: string; eta?: string; estimatedCompletion?: string; ticketSource?: string }[]
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(String(status))
  }
}

export async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    redirect: 'error',
    cache: 'no-store',
    ...init,
    credentials: (url.startsWith('/api/pilot/g/') || url.startsWith('/api/local-practice/g/')) ? 'omit' : init.credentials ?? 'same-origin',
  })
  if (!response.ok) {
    const body = response.headers.get('content-type')?.includes('application/json')
      ? await response.json().catch(() => null)
      : null
    throw new HttpError(response.status, typeof body?.error === 'string' ? body.error : undefined)
  }
  if (response.status === 204) return undefined as T
  const raw = await response.text()
  return raw ? (JSON.parse(raw) as T) : (undefined as T)
}

export function post<T>(url: string, data: unknown, staff = false, requestId?: string) {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (staff) headers.set('x-requested-with', 'backoffice')
  if (requestId) headers.set('idempotency-key', requestId)
  return request<T>(url, { method: 'POST', headers, body: JSON.stringify(data) })
}

export function usePoll<T>(url: string, interval = 3200, credentials: RequestCredentials = 'same-origin') {
  const [result, setResult] = useState<{url: string; credentials: RequestCredentials; data?: T; error?: unknown}>()
  const matching = result?.url === url && result.credentials === credentials ? result : undefined
  const active = useRef<AbortController | undefined>(undefined)
  const refresh = useCallback(async () => {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    try {
      const next = await request<T>(url, { signal: controller.signal, credentials })
      if (!controller.signal.aborted) {
        setResult({url,credentials,data:next})
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        const denied = reason instanceof HttpError && [401, 403, 404, 410].includes(reason.status)
        setResult(previous => ({url, credentials, error:reason,
          data: !denied && previous?.url === url && previous.credentials === credentials ? previous.data : undefined}))

      }
    } finally {
      if (active.current === controller) active.current = undefined
    }
  }, [url, credentials])
  useEffect(() => {
    void refresh()
    const refreshVisible = () => {
      if (!document.hidden && !active.current) void refresh()
    }
    document.addEventListener('visibilitychange', refreshVisible)
    window.addEventListener('focus', refreshVisible)
    const id = interval > 0 ? window.setInterval(refreshVisible, interval) : undefined
    return () => {
      document.removeEventListener('visibilitychange', refreshVisible)
      window.removeEventListener('focus', refreshVisible)
      window.clearInterval(id)
      active.current?.abort()
    }
  }, [refresh, interval])
  return { data: matching?.data, error: matching?.error, refresh }
}

export function useAction() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const lock = useRef(false)
  const run = async (effect: () => Promise<void>) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError(undefined)
    try {
      await effect()
    } catch (reason) {
      setError(reason)
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return { busy, error, run }
}

export function errorMessage(error: unknown, t: Text) {
  if (error instanceof HttpError) {
    switch (error.code) {
      case 'wrong_code':
        return error.status === 429
          ? t('Zu viele falsche Eingaben. Fordere später einen neuen Code an.', 'Too many incorrect attempts. Request a new code later.')
          : t('Der Code stimmt nicht. Prüfe die sechs Ziffern.', 'The code is incorrect. Check the six digits.')
      case 'challenge_expired':
      case 'invalid_challenge':
        return t('Dieser Code ist nicht mehr gültig. Fordere einen neuen an.', 'This code is no longer valid. Request a new one.')
      case 'attempts_exhausted':
      case 'resend_limited':
        return t('Warte bitte, bevor du einen neuen Code anforderst.', 'Please wait before requesting a new code.')
      case 'verification_busy':
        return t('Die Prüfung läuft. Warte einen Moment.', 'Verification is in progress. Please wait a moment.')
      case 'verification_unavailable':
        return t('Die Bestätigung per SMS ist gerade nicht verfügbar. Bitte wende dich an das Serviceteam.',
          'SMS verification is currently unavailable. Please contact the service team.')
    }
  }
  if (error instanceof HttpError && error.code === 'main_case_open')
    return t('Für diese Buchung ist bereits ein Fall im Hauptsystem offen. Öffne ihn im Team-Posteingang.', 'This reservation already has an open case in the main service. Open it in the team inbox.')
  if (error instanceof HttpError && error.code === 'main_ownership_unavailable')
    return t('Der Team-Posteingang ist gerade nicht erreichbar. Versuche die Fallerstellung erneut.', 'The team inbox is currently unavailable. Please try opening the case again.')
  const code = error instanceof HttpError ? error.status : 0
  if (code === 401)
    return t(
      'Die Anmeldung ist abgelaufen oder der Zugangscode stimmt nicht. Melde dich erneut an.',
      'Your session expired or the passcode was incorrect. Sign in again.',
    )
  if (code === 403 || code === 404 || code === 410)
    return t(
      'Dieser Zugang ist nicht verfügbar. Bitte das Team um einen neuen Link.',
      'This link is unavailable. Ask the team for a new one.',
    )
  if (code === 409)
    return t(
      'Der Stand hat sich geändert. Prüfe den aktuellen Status und versuche es erneut.',
      'The status has changed. Check the current state and try again.',
    )
  if (code === 413)
    return t(
      'Die Datei ist zu groß. Wähle ein kleineres Foto.',
      'The file is too large. Choose a smaller photo.',
    )
  if (code === 415 || code === 422 || code === 400)
    return t(
      'Die Eingabe konnte nicht übernommen werden. Prüfe deine Angaben.',
      'We could not accept this input. Check your information.',
    )
  if (code === 429)
    return t(
      'Zu viele Versuche. Warte kurz und probiere es erneut.',
      'Too many attempts. Wait a moment and try again.',
    )
  return t(
    'Der Dienst antwortet gerade nicht. Prüfe deine Verbindung und versuche es erneut.',
    'The service did not respond. Check your connection and try again.',
  )
}

const words: Record<string, readonly [string, string]> = {
  open: ['Offen', 'Open'],
  configured: ['Konfigurierte Buchungen', 'Configured reservations'],
  'arbio-pack': ['Arbio-Beispieldaten', 'Arbio sample data'],
  dispatching: ['Wird übermittelt', 'Dispatching'],
  scheduled: ['Termin vereinbart', 'Scheduled'],
  not_started: ['Geplant', 'Planned'],
  finished: ['Erledigt', 'Completed'],
  cancelled: ['Storniert', 'Cancelled'],
  unknown: ['Unbekannt', 'Unknown'],
  awaiting_follow_up: ['Weitere Arbeit erforderlich', 'Follow-up needed'],
  done_unconfirmed: ['Erledigung gemeldet', 'Reported complete'],
  declined: ['Abgelehnt', 'Declined'],
  assistant: ['Gästeservice', 'Guest service'],
  team: ['Serviceteam', 'Service team'],
  staff: ['Team im Gespräch', 'Team on call'],
  waiting: ['Übergabe angefragt', 'Handover requested'],
  handed_over: ['Beim Team', 'With the team'],
  waiting_guest: ['Wartet auf Gast', 'Awaiting guest'],
  waiting_staff: ['Wartet auf Team', 'Awaiting team'],
  waiting_contractor: ['Wartet auf Fachkraft', 'Awaiting contractor'],
  accepted: ['Angenommen', 'Accepted'],
  done: ['Erledigung gemeldet', 'Reported complete'],
  completed: ['Erledigt', 'Completed'],
  closed: ['Abgeschlossen', 'Closed'],
  resolved: ['Gelöst', 'Resolved'],
  needs_info: ['Rückfrage', 'Needs information'],
  blocked: ['Wartet auf Klärung', 'Needs clarification'],
  in_progress: ['In Arbeit', 'In progress'],
  queued: ['Vorgemerkt', 'Queued'],
  assigned: ['Zugewiesen', 'Assigned'],
  dispatched: ['Übermittelt', 'Dispatched'],
  maintenance: ['Haustechnik', 'Maintenance'],
  cleaning: ['Reinigung', 'Cleaning'],
  local_team: ['Team vor Ort', 'Local team'],
  local_ops: ['Team vor Ort', 'Local team'],
  guest_comms: ['Gästeservice', 'Guest service'],
  guest_update: ['Gästeservice', 'Guest service'],
  finance: ['Finanzen', 'Finance'],
  guest_experience: ['Gästebetreuung', 'Guest experience'],
  central_ops: ['Zentrale Einsatzleitung', 'Central operations'],
  guest: ['Gast', 'Guest'],
  agent: ['Gästeservice', 'Guest service'],
  contractor: ['Fachkraft', 'Contractor'],
  system: ['System', 'System'],
}
export function word(key: string, t: Text) {
  const value = words[key]
  return value ? t(...value) : key.replaceAll('_', ' ')
}

export function displayEta(value: string, t: Text) {
  const instant = Date.parse(value)
  if (!Number.isFinite(instant)) return value
  return new Intl.DateTimeFormat(t('de-DE', 'en-GB'), { dateStyle: 'short', timeStyle: 'short' }).format(
    instant,
  )
}

export function sessionLabel(actor: string | undefined, t: Text) {
  return actor?.startsWith('session-') ? t('Teamsitzung', 'Staff session') + ' ' + actor.slice(8, 16) : undefined
}

/** The trusted share origin is supplied by the authenticated desk or case view. */
export function privateLink(raw: string, prefix: '/g/' | '/t/', shareOrigin?: string) {
  const link = new URL(raw, location.href)
  const allowedOrigin = link.origin === location.origin || link.origin === shareOrigin
  const secure = link.protocol === 'https:' || (link.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(link.hostname))
  const path = prefix === '/t/' ? /^\/t\/[A-Za-z0-9_-]+$/ : /^\/(?:pilot\/)?g\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/
  if (!allowedOrigin || !secure || !path.test(link.pathname) || link.username || link.password || link.hash || link.search)
    throw new Error('Invalid private link')
  return link.href
}
