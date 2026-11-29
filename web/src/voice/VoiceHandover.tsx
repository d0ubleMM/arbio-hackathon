import { guestCallRequest } from '../../../src/shared/human-call-entry'
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type Ref, type RefObject } from 'react'
import './handover.css'
import { GuestChatComposer } from '../pilot/GuestChatComposer'
import { LiveDeskCoach, type Coaching } from './LiveDeskCoach'
import { connectHandoverAudio, type HandoverAudioState } from './handoverAudio'
import {
  captureClock, openCallMicrophone, serverCaptureInterval, staffMicrophoneSeat,
  type CallMicrophone, type CaptureClock, type CaptureInterval,
} from './turnCapture'

type Phase = 'assistant' | 'waiting' | 'staff'
export interface CallComposerSend {
  deliver(text: string, key: string): Promise<boolean>
  discard(key: string): Promise<boolean>
}
export interface VoiceHandoverProps {
  composerSendRef?: RefObject<CallComposerSend | null>
  onInsert?: (text: string) => void
  canInsert?: boolean
  returnFormId?: string
  returnFormRef?: Ref<HTMLFormElement>
  onCallChange?: () => void
  guestChat?: { phoneSlot?: HTMLElement | null; attach: () => void; attachmentOpen: boolean; delivered: () => void }
  compact?: boolean
  guestCaseHandler?: 'assistant' | 'team'
  transcriptionAllowed?: boolean
  automaticFollowUp?: boolean
  onGuestHangup?: () => Promise<void>
  caseId: string
  token?: string
  language: string
  basePath?: string
  onPhaseChange?: (phase: Phase) => void
}
interface CallView {
  audio?: { transcription: boolean; serverTime?: number; consentRevision?: string; transport: 'direct' | 'turn' | 'https' | null }
  iceServers?: RTCIceServer[]
  phase: Phase
  teamCallOnHold?: true
  callId?: string
  ownerId?: string
  mayJoin?: boolean
  ownsCall?: boolean
  context?: string[]
  tasks?: { taskId: string; title: string; owner: string; status: string }[]
  questions?: { id: string; question: string; instruction: string }[]
  copilot?: Coaching
  proposal?: {
    callId: string; revision: string; status: 'review' | 'approved' | 'declined'; speechAvailable?: boolean
    reviewerId?: string; mayDecide?: boolean; mayClaim?: boolean
    steps: { kind: 'task' | 'clarify'; team?: string; title: string; evidence: string }[]
  }
}
interface Turn { captured?: CaptureInterval; consentRevision?: string; ownerId?: string; key: string; body: string | Blob; callId?: string; questionId?: string; delivered?: boolean; composer?: 'sending' | 'retry' }
class TranscriptionDisabled extends Error {}

const strings = {
  de: {
    caseWithTeam: 'Dein Anliegen ist beim Team.',
    audioUnavailable: 'Ein Audiogespräch ist gerade nicht möglich. Du kannst hier im Chat mit dem Team schreiben.',
    capturePaused: 'Die Mitschrift ist unterbrochen.', resumeCapture: 'Mitschrift fortsetzen',
    discardAndEnd: 'Ungesendete Beiträge verwerfen und auflegen',
    staffSession: 'Teamsitzung', claimReview: 'Prüfung übernehmen', reviewElsewhere: 'Eine andere Teamsitzung prüft diesen Vorschlag.',
    guestTitle: 'Gästeservice', staffTitle: 'Servicegespräch', noCall: 'Derzeit ist kein Teamgespräch aktiv.', postCall: 'Das Gespräch ist beendet.', approveQuestion: 'Soll ich diese Schritte jetzt übernehmen?', assistant: 'Du sprichst mit dem Assistenten.', waiting: 'Das Team wurde angefragt.',
    staff: 'Eine Person aus dem Team hat übernommen.', join: 'Anruf übernehmen', handback: 'Gespräch beenden und Vorschlag prüfen',
    leaveAudio: 'Audiogespräch verlassen', stop: 'Mikrofon ausschalten', opening: 'Mikrofon wird geöffnet …',
    listening: 'Mikrofon aktiv. Deine gesprochenen Beiträge werden transkribiert.',
    dictate: 'Nachricht diktieren', dictateHint: 'Dein Diktat wird als Nachricht in den Verlauf übernommen.',
    joinAudio: 'Am Teamgespräch teilnehmen', callHint: 'Im Anruf hört dich dein Gegenüber. Deine Beiträge werden mitgeschrieben.',
    joinedHint: 'Dein Mikrofon ist an. Deine Beiträge werden mitgeschrieben.', callOnlyHint: 'Im Anruf hört dich dein Gegenüber. Die Mitschrift ist aus.',
    connecting: 'Audioverbindung wird aufgebaut …', connected: 'Audio verbunden.', offline: 'Audioverbindung unterbrochen.',
    retryAudio: 'Audio erneut verbinden', hear: 'Gesprächston einschalten', text: 'Nachricht', send: 'Senden',
    coach: 'Gesprächshilfe', situation: 'Aktuelle Situation', say: 'Mögliche Antwort', tip: 'Hinweis', sources: 'Quellen',
    coachListening: 'Hört für das Team mit', proposal: 'Vorgeschlagene nächste Schritte', evidence: 'Gesprächsbeleg',
    hearProposal: 'Vorschlag anhören', approve: 'Freigeben und ausführen', decline: 'Vorschlag verwerfen', approved: 'Freigegeben', declined: 'Verworfen',
    emptyPlan: 'Aus diesem Gespräch wurden keine nächsten Schritte vorgeschlagen.', clarification: 'Rückfrage', task: 'Aufgabe',
    review: 'Kontext für die Übergabe', tasks: 'Folgeaufgaben', prompts: 'Rückfragen an das Team', answer: 'Interne Antwort',
    getFailed: 'Der Anrufstatus konnte nicht geladen werden.', sendFailed: 'Ein Beitrag wurde nicht übermittelt.',
    micFailed: 'Das Mikrofon ist nicht verfügbar. Du kannst es erneut versuchen oder schreiben.',
    updateFailed: 'Diese Aktion konnte nicht bestätigt werden. Prüfe den aktuellen Anrufstatus.',
    paused: 'Mikrofon pausiert. Übermittle oder verwerfe die wartenden Beiträge, um weiterzusprechen.',
    retry: 'Erneut versuchen', discard: 'Ungesendete Beiträge verwerfen', pending: 'Beiträge werden übermittelt …',
    queued: 'Vorgemerkt', blocked: 'Wartet auf Klärung', in_progress: 'In Arbeit', completed: 'Erledigt',
    maintenance: 'Haustechnik', cleaning: 'Reinigung', local_ops: 'Team vor Ort', guest_comms: 'Gästeservice', finance: 'Finanzen',
  },
  en: {
    caseWithTeam: 'The team has your request.',
    audioUnavailable: 'Audio calling is currently unavailable. You can continue chatting with the team here.',
    capturePaused: 'Transcription paused.', resumeCapture: 'Resume transcription',
    discardAndEnd: 'Discard unsent contributions and end call',
    staffSession: 'Staff session', claimReview: 'Take over review', reviewElsewhere: 'Another staff session is reviewing this proposal.',
    guestTitle: 'Guest service', staffTitle: 'Service call', noCall: 'There is no active team call.', postCall: 'The call has ended.', approveQuestion: 'Should I carry out these steps now?', assistant: 'You are speaking with the assistant.', waiting: 'The team has been asked to join.',
    staff: 'A team member has taken over.', join: 'Take this call', handback: 'End call and review follow-up',
    leaveAudio: 'Leave audio call', stop: 'Turn microphone off', opening: 'Opening microphone …',
    listening: 'Microphone on. Your contributions are being transcribed.',
    dictate: 'Dictate a message', dictateHint: 'Dictation adds your words as a message in the conversation.',
    joinAudio: 'Join the team call', callHint: 'The other person can hear you in the call. Your words are transcribed.',
    joinedHint: 'Your microphone is on. Your words are transcribed.', callOnlyHint: 'The other person can hear you in the call. Transcription is off.',
    connecting: 'Connecting audio …', connected: 'Audio connected.', offline: 'Audio connection interrupted.',
    retryAudio: 'Reconnect audio', hear: 'Enable call audio', text: 'Message', send: 'Send',
    coach: 'Live call copilot', situation: 'Current situation', say: 'Suggested reply', tip: 'Tip', sources: 'Sources',
    coachListening: 'Listening for the team', proposal: 'Proposed follow-up', evidence: 'Call evidence',
    hearProposal: 'Hear proposal', approve: 'Approve and carry out', decline: 'Discard proposal', approved: 'Approved', declined: 'Declined',
    emptyPlan: 'No follow-up steps were proposed for this call.', clarification: 'Clarification', task: 'Task',
    review: 'Handover context', tasks: 'Follow-up tasks', prompts: 'Questions for the team', answer: 'Internal reply',
    getFailed: 'The call status could not be loaded.', sendFailed: 'A contribution could not be delivered.',
    micFailed: 'Your microphone is unavailable. Try again or type instead.',
    updateFailed: 'This change could not be confirmed. Check the current call status.',
    paused: 'Microphone paused. Send or discard pending contributions before continuing.',
    retry: 'Retry', discard: 'Discard unsent contributions', pending: 'Sending contributions …',
    queued: 'Queued', blocked: 'Needs clarification', in_progress: 'In progress', completed: 'Completed',
    maintenance: 'Maintenance', cleaning: 'Cleaning', local_ops: 'Local team', guest_comms: 'Guest service', finance: 'Finance',
  },
}

function ProposalAudio({ base, revision, label }: { base: string; revision: string; label: string }) {
  const player = useRef<HTMLAudioElement>(null)
  useEffect(() => {
    const audio = player.current
    return () => audio?.pause()
  }, [revision])
  const url = new URL(base + '/proposal-speech', location.href)
  if (url.origin !== location.origin) return null
  url.searchParams.set('revision', revision)
  return <div className="call-proposal-audio">
    <span>{label}</span>
    <audio ref={player} controls preload="none" aria-label={label} src={url.href} />
  </div>
}

export function VoiceHandover(props: VoiceHandoverProps) {
  const role = props.token === undefined ? 'staff' : 'guest'
  const base = props.basePath ?? (role === 'staff'
    ? '/api/staff/cases/' + encodeURIComponent(props.caseId) + '/call'
    : '/api/g/' + encodeURIComponent(props.token!) + '/cases/' + encodeURIComponent(props.caseId) + '/call')
  return <CallControls key={role + base} base={base} role={role} standardCaseCall={props.basePath === undefined} guestChat={props.guestChat}
    onInsert={props.onInsert} canInsert={props.canInsert} returnFormId={props.returnFormId}
    returnFormRef={props.returnFormRef} onCallChange={props.onCallChange} compact={props.compact} language={props.language} onPhaseChange={props.onPhaseChange}
    transcriptionAllowed={props.transcriptionAllowed} automaticFollowUp={props.automaticFollowUp} composerSendRef={props.composerSendRef}
    onGuestHangup={props.onGuestHangup} guestCaseHandler={props.guestCaseHandler} />
}

type CallControlsProps = Omit<VoiceHandoverProps, 'caseId' | 'token' | 'basePath'> & {
  base: string
  role: 'guest' | 'staff'
  standardCaseCall: boolean
}

function CallControls({
  base, role, standardCaseCall, compact, language, onPhaseChange, guestChat, onGuestHangup, onInsert, canInsert = true, returnFormId, returnFormRef, onCallChange,
  transcriptionAllowed = true, automaticFollowUp = false, composerSendRef, guestCaseHandler,
}: CallControlsProps) {
  const t = language.toLowerCase().startsWith('de') ? strings.de : strings.en
  const [view, setView] = useState<CallView>()
  const latest = useRef<CallView | undefined>(undefined)
  const active = useRef(true)
  const sequence = useRef(0)
  const clock = useRef<CaptureClock | undefined>(undefined)
  const requestTimes = useRef(new WeakMap<Response, number>())
  const captureEnabled=useRef(transcriptionAllowed)
  captureEnabled.current=transcriptionAllowed
  const [statusError, setStatusError] = useState(false)
  const [commandError, setCommandError] = useState(false)
  const composer = useRef<HTMLTextAreaElement>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const mic = useRef<CallMicrophone | undefined>(undefined)
  const micGeneration = useRef(0)
  const micOpening = useRef<AbortController | undefined>(undefined)
  const micStopping = useRef<Promise<void> | undefined>(undefined)
  const [stream, setStream] = useState<MediaStream>()
  const microphoneCall = useRef<string | undefined>(undefined)
  const microphoneStaff = useRef<ReturnType<typeof staffMicrophoneSeat>>(undefined)
  const [captureInterrupted, setCaptureInterrupted] = useState(false)
  const [opening, setOpening] = useState(false)
  const [micError, setMicError] = useState(false)
  const audio = useRef<HTMLAudioElement>(null)
  const [autoplayBlocked, setAutoplayBlocked] = useState(false)
  const [peerState, setPeerState] = useState<HandoverAudioState>()
  const [peerAttempt, setPeerAttempt] = useState(0)
  const [audioAccessLost, setAudioAccessLost] = useState(false)
  const peerConnected = useRef(false)
  const pending = useRef<Turn[]>([])
  const turnRequest = useRef<AbortController | undefined>(undefined)
  const inFlight = useRef<Promise<boolean> | undefined>(undefined)
  const [sendError, setSendError] = useState(false)
  const [count, setCount] = useState(0)
  const [queuePaused, setQueuePaused] = useState(false)
  const [message, setMessage] = useState('')
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const canTranscribe = transcriptionAllowed && view?.audio?.transcription === true
  const audioCaptureEnabled = useRef(false)
  audioCaptureEnabled.current = canTranscribe
  const phase = view?.phase
  const credentials = role === 'guest' && base.startsWith('/api/pilot/g/') ? 'omit' : 'same-origin'
  useEffect(() => { if (phase) onPhaseChange?.(phase) }, [phase, onPhaseChange])

  function discardTurns() {
    turnRequest.current?.abort()
    pending.current = []
    setCount(0)
    setSendError(false)
    setQueuePaused(false)
  }
  useEffect(() => {
    if (!transcriptionAllowed) {
      discardTurns()
      setMessage('')
    }
  }, [transcriptionAllowed])

  async function request(path: string, init: RequestInit = {}) {
    const url = new URL(base + path, location.href)
    if (url.origin !== location.origin) throw new Error('Invalid call route')
    const headers = new Headers(init.headers)
    if (role === 'staff' && init.method === 'POST') headers.set('x-requested-with', 'backoffice')
    const timeout = AbortSignal.timeout(35_000)
    const sent = performance.now()
    const response = await fetch(url, {
      ...init, headers, credentials, redirect: 'error', cache: 'no-store',
      signal: init.signal ? AbortSignal.any([timeout, init.signal]) : timeout,
    })
    requestTimes.current.set(response, sent)
    if (response.status === 401 && active.current) {
      ++sequence.current
      latest.current = undefined
      setView(undefined)
      setMessage('')
      setStatusError(true)
      void stopMic(false)
    }
    if (path === '/turn' && response.status === 403) {
      const error = await response.json().catch(() => null)
      if (error?.error === 'transcription_disabled') throw new TranscriptionDisabled()
    }
    if (!response.ok) throw new Error(String(response.status))
    return response
  }

  function updateView(data: CallView, response: Response) {
    const previous = latest.current?.callId
    const sent = requestTimes.current.get(response)
    const sample = sent === undefined ? undefined : captureClock(data.audio?.serverTime, sent)
    if (sample || previous !== data.callId) clock.current = sample
    const lostOwnership = role === 'staff' && latest.current?.ownsCall &&
      (!data.ownsCall || latest.current.ownerId !== data.ownerId)
    latest.current = data
    if (micBoundToCall && previous && (data.callId !== previous || data.phase === 'assistant' || lostOwnership)) {
      // The participant authorised this microphone and its pending audio for one conversation.
      void stopMic(false)
      const oldAudio = (turn: Turn) => turn.callId === previous && turn.body instanceof Blob
      if (pending.current[0] && oldAudio(pending.current[0])) {
        turnRequest.current?.abort()
        setSendError(false)
      }
      pending.current = pending.current.filter(turn => !oldAudio(turn))
      setCount(pending.current.length)
      if (pending.current.length < 6) setQueuePaused(false)
    }
    setView(data)
    setStatusError(false)
  }

  async function applyResponse(response: Response) {
    if (response.status === 204) return
    const data: CallView = await response.json()
    if (!['assistant', 'waiting', 'staff'].includes(data.phase)) { await refresh(); return }
    if (!active.current) return
    ++sequence.current
    updateView(data, response)
  }

  async function refresh() {
    const id = ++sequence.current
    try {
      const response = await request('')
      const data: CallView = await response.json()
      if (!['assistant', 'waiting', 'staff'].includes(data.phase)) throw new Error('Invalid state')
      if (active.current && id === sequence.current) {
        updateView(data, response)
      }
    } catch {
      if (active.current && id === sequence.current) setStatusError(true)
    }
  }

  function drain(): Promise<boolean> {
    if (inFlight.current) return inFlight.current
    const run = async () => {
      while (active.current && pending.current.length > 0) {
        const turn = pending.current[0]
        if (turn.composer === 'retry') return false
        const headers = new Headers()
        headers.set('x-turn-id', turn.key)
        if (turn.consentRevision) headers.set('x-transcription-revision', turn.consentRevision)
        if (turn.captured) {
          headers.set('x-turn-capture-from', String(turn.captured.from))
          headers.set('x-turn-capture-until', String(turn.captured.until))
        }
        if (turn.callId) headers.set('x-call-id', turn.callId)
        if (turn.questionId) headers.set('x-question-id', turn.questionId)
        if (turn.ownerId) headers.set('x-call-owner', turn.ownerId)
        const audioTurn = turn.body instanceof Blob
        headers.set('content-type', audioTurn ? 'audio/wav' : 'application/json')
        const controller = new AbortController()
        turnRequest.current = controller
        try {
          const response = await request('/turn', { method: 'POST', headers, signal: controller.signal, body: audioTurn ? turn.body : JSON.stringify({
            key: turn.key, text: turn.body, callId: turn.callId, questionId: turn.questionId,
          }) })
          if (pending.current[0] !== turn) continue
          await applyResponse(response)
          turn.delivered = true
          if (active.current) guestChat?.delivered()
        } catch (error) {
          if (pending.current[0] !== turn) continue
          if (error instanceof TranscriptionDisabled) {
            discardTurns()
            return true
          }
          if (turn.composer) turn.composer = 'retry'
          if (active.current) setSendError(true)
          return false
        } finally {
          turnRequest.current = undefined
        }
        if (pending.current[0] === turn) pending.current.shift()
        if (active.current) { setCount(pending.current.length); setSendError(false) }
      }
      return true
    }
    inFlight.current = run().finally(() => { inFlight.current = undefined })
    return inFlight.current
  }

  function enqueue(body: string | Blob, options: { questionId?: string; ownerId?: string; key?: string; composer?: 'sending'; consentRevision?: string; spoken?: CaptureInterval } = {}): Turn | false {
    const { questionId, ownerId, key = crypto.randomUUID(), composer } = options
    const previous = pending.current.find(turn => turn.key === key)
    if (previous) return previous
    if (!active.current || !captureEnabled.current || pending.current.length >= 6) return false
    const consentRevision = body instanceof Blob ? options.consentRevision : latest.current?.audio?.consentRevision
    const at = performance.now()
    const local = body instanceof Blob ? options.spoken : { from: at, until: at }
    const captured = consentRevision ? serverCaptureInterval(clock.current, local) : undefined
    const turn: Turn = { body, key, captured, consentRevision, callId: latest.current?.callId, ownerId, questionId, composer }
    pending.current.push(turn)
    setCount(pending.current.length)
    if (pending.current.length === 6) {
      setQueuePaused(true)
      void stopMic(false)
    }
    void drain()
    return turn
  }

  async function stopMic(flush = true) {
    micGeneration.current++
    micOpening.current?.abort()
    micOpening.current = undefined
    const capture = mic.current
    mic.current = undefined
    if (active.current) { setStream(undefined); setOpening(false) }
    if (capture) {
      const stopped = capture.stop(flush)
      micStopping.current = stopped
      try { await stopped } finally { if (micStopping.current === stopped) micStopping.current = undefined }
    } else await micStopping.current
  }

  async function reportDiscarded(turn: Turn | undefined): Promise<boolean> {
    if (!automaticFollowUp || !turn) return true
    if (!turn.callId || !turn.consentRevision) return false
    try {
      await request('/incomplete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ callId: turn.callId, consentRevision: turn.consentRevision }),
      })
      return true
    } catch {
      if (active.current) setSendError(true)
      return false
    }
  }
  async function discardPending() {
    const turn = pending.current[0]
    if (!(await reportDiscarded(turn)) || turn !== pending.current[0]) return false
    discardTurns()
    return true
  }
  async function finishTurns(discardUnsent = false) {
    if (discardUnsent) {
      await stopMic(false)
      return discardPending()
    }
    await stopMic(captureEnabled.current)
    return !captureEnabled.current || drain()
  }

  async function retryAudio() {
    try {
      const context = mic.current?.context
      if (context && context.state !== 'running') await context.resume()
      setPeerAttempt(value => value + 1)
    } catch {
      setMicError(true)
    }
  }

  const maySpeak = role === 'guest' || (view?.phase === 'staff' && view.ownsCall === true && !!view.callId)
  const callId = view?.callId
  useLayoutEffect(() => {
    if (!composerSendRef || role !== 'staff' || !maySpeak || !callId || !transcriptionAllowed) return
    const send: CallComposerSend = {
      async deliver(text, key) {
        if (composerSendRef.current !== send || !active.current || busyRef.current || !captureEnabled.current || !latest.current?.ownsCall || latest.current.callId !== callId) return false
        const turn = enqueue(text, {key, composer: 'sending'})
        if (!turn) return false
        turn.composer = 'sending'
        await drain()
        if (turn.delivered) onCallChange?.()
        else turn.composer = 'retry'
        return turn.delivered === true
      },
      async discard(key) {
        const turn = pending.current.find(item => item.key === key && item.composer === 'retry')
        if (!turn) return true
        if (!await reportDiscarded(turn)) return false
        const i = pending.current.indexOf(turn)
        if (i < 0) return true
        pending.current.splice(i, 1)
        if (!active.current) return true
        setCount(pending.current.length)
        setQueuePaused(false)
        if (i === 0) {
          setSendError(false)
          if (pending.current.length) void drain()
        }
        return true
      },
    }
    composerSendRef.current = send
    return () => { if (composerSendRef.current === send) composerSendRef.current = null }
  }, [composerSendRef, role, maySpeak, callId, transcriptionAllowed])
  const transport = view?.audio?.transport
  const httpsAudio = transport === 'https'
  const canConnect = httpsAudio || ((transport === 'turn' || transport === 'direct') && typeof RTCPeerConnection === 'function')
  const enterRoom = canConnect && !!callId && (role === 'guest' ? view?.phase !== 'assistant' : maySpeak)

  const explicitTeamAudio = guestCaseHandler !== undefined
  const micBoundToCall = explicitTeamAudio || role === 'staff' || !!guestChat
  const teamCall = !!callId && (phase === 'waiting' || phase === 'staff')
  const caseWithTeam = guestCaseHandler === 'team'
  const mainTeamCall = explicitTeamAudio && (teamCall || caseWithTeam)
  const ownerId = role === 'staff' ? view?.ownerId : undefined
  const canUseMic = maySpeak && (role !== 'staff' || !!ownerId) && (!guestChat || teamCall) && (mainTeamCall ? enterRoom : canTranscribe || enterRoom)
    && typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof AudioContext === 'function' && typeof AudioWorkletNode === 'function'
  const micAction = enterRoom ? t.joinAudio : t.dictate
  const micHint = enterRoom
    ? (canTranscribe ? (stream ? t.joinedHint : t.callHint) : t.callOnlyHint)
    : (stream ? t.listening : t.dictateHint)

  async function startMic() {
    if (mic.current || !canUseMic || pending.current.length >= 6) return
    const seat = role === 'staff' ? staffMicrophoneSeat(view) : undefined
    if (role === 'staff' && !seat?.current(latest.current)) return
    const attempt = ++micGeneration.current
    microphoneStaff.current = seat
    microphoneCall.current = callId
    const controller = new AbortController()
    micOpening.current = controller
    const stillCurrent = () => (!micBoundToCall || latest.current?.callId === callId) &&
      (!seat || seat.current(latest.current)) && (!guestChat || latest.current?.phase !== 'assistant')
    const requirePeer = standardCaseCall && enterRoom && httpsAudio
    peerConnected.current = false
    setAudioAccessLost(false)
    const captureCurrent = () => audioCaptureEnabled.current && stillCurrent() && (!requirePeer || peerConnected.current)
    setOpening(true); setMicError(false); setQueuePaused(false)
    try {
      const device = await openCallMicrophone((blob, consentRevision, spoken) => {
        if (captureCurrent()) enqueue(blob, { consentRevision, spoken, ownerId: requirePeer ? seat?.ownerId : undefined })
      }, () => {
        if (!active.current || attempt !== micGeneration.current) return
        setMicError(true); void stopMic()
      }, undefined, captureCurrent, controller.signal, () => latest.current?.audio?.consentRevision)
      if (!active.current || attempt !== micGeneration.current || !stillCurrent()) { await device.stop(false); return }
      mic.current = device; setStream(device.stream)
    } catch {
      if (active.current && attempt === micGeneration.current) setMicError(true)
    } finally {
      if (micOpening.current === controller) micOpening.current = undefined
      if (active.current && attempt === micGeneration.current) setOpening(false)
    }
  }

  useEffect(() => {
    active.current = true
    void refresh()
    // A slow read shouldn't be superseded forever by the next timer.
    let polling = false
    const timer = setInterval(async () => {
      if (polling || !active.current) return
      polling = true
      try { await refresh() } finally { polling = false }
    }, 1600)
    const onExit = () => { void stopMic(false) }
    window.addEventListener('pagehide', onExit)
    return () => {
      active.current = false
      clearInterval(timer)
      window.removeEventListener('pagehide', onExit)
      pending.current = []
      turnRequest.current?.abort()
      void stopMic(false)
    }
  }, [base, role])

  useEffect(() => {
    if (guestChat?.attachmentOpen) void stopMic()
  }, [guestChat?.attachmentOpen])

  useEffect(() => {
    const context = stream && mic.current?.context
    const observe = () => setCaptureInterrupted(!!context && context.state !== 'running')
    observe()
    context?.addEventListener('statechange', observe)
    return () => context?.removeEventListener('statechange', observe)
  }, [stream])

  useEffect(() => {
    if (!canUseMic || (micBoundToCall && microphoneCall.current !== callId)) {
      void stopMic(false)
    }
  }, [canUseMic, callId, micBoundToCall])

  useEffect(() => {
    const seat = microphoneStaff.current
    if (!enterRoom || !stream || !callId || (micBoundToCall && microphoneCall.current !== callId) || (seat && !seat.current(latest.current))) { setPeerState(undefined); return }
    let current = true
    const controller = new AbortController()
    const el = audio.current
    setPeerState('connecting'); setAutoplayBlocked(false)
    const endpoint = base + '/signal'
    void connectHandoverAudio({
      role, endpoint, stream, signal: controller.signal, iceServers: latest.current?.iceServers, httpsAudio, audioContext:mic.current?.context,
      flushRemoteTurns: finishTurns,
      fetch: (url, init = {}) => {
        const headers = new Headers(init.headers)
        headers.set('x-call-id', callId)
        if (role === 'staff') {
          headers.set('x-requested-with', 'backoffice')
          if (standardCaseCall && httpsAudio && seat) headers.set('x-call-owner', seat.ownerId)
        }
        return fetch(url, { ...init, headers, credentials })
      },
      onState(value) {
        if (!current) return
        peerConnected.current = value === 'connected'
        setPeerState(value)
      },
      onAccessLost() {
        if (!standardCaseCall || !current || latest.current?.callId !== callId || mic.current?.stream !== stream) return
        setAudioAccessLost(true)
        void stopMic(false)
        void refresh()
      },
      onRemoteStream(remote) {
        if (!current || !el) return
        el.srcObject = remote
        void el.play().catch(() => { if (current) setAutoplayBlocked(true) })
      },
    }).then(connection => { if (!current) connection.close() })
      .catch(() => { if (current) setPeerState('failed') })
    return () => {
      current = false; controller.abort()
      if (el) { el.pause(); el.srcObject = null }
    }
  }, [base, role, callId, enterRoom, stream, peerAttempt, httpsAudio, micBoundToCall, standardCaseCall, ownerId])

  async function command(which: 'join' | 'return', expected = callId, discardUnsent = false) {
    if (!expected || busyRef.current) return
    busyRef.current = true; setBusy(true); setCommandError(false)
    try {
      if (which === 'return' && !await finishTurns(discardUnsent)) return
      const response = await request('/' + which, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ callId: expected }) })
      await applyResponse(response)
      onCallChange?.()
    } catch {
      if (active.current) setCommandError(true)
      await refresh()
    } finally {
      busyRef.current = false
      if (active.current) setBusy(false)
    }
  }

  async function decideProposal(decision: 'approve' | 'decline') {
    const proposal = latest.current?.proposal
    if (role !== 'staff' || !proposal || proposal.status !== 'review' || busyRef.current) return
    busyRef.current = true; setBusy(true); setCommandError(false)
    try {
      const response = await request('/' + decision, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ callId: proposal.callId, revision: proposal.revision }) })
      await applyResponse(response)
      onCallChange?.()
    } catch {
      if (active.current) setCommandError(true)
      await refresh()
    } finally {
      busyRef.current = false
      if (active.current) setBusy(false)
    }
  }

  function sendText(e: FormEvent, questionId?: string) {
    e.preventDefault()
    const value = (questionId ? answers[questionId] ?? '' : message).trim()
    if (!value || busyRef.current || pending.current.length >= 6) return
    if (!enqueue(value, { questionId })) return
    if (questionId) setAnswers(old => ({ ...old, [questionId]: '' }))
    else setMessage('')
  }

  function label(value: string) { return t[value as keyof typeof t] ?? value }
  const title = role === 'staff' ? t.staffTitle : t.guestTitle
  const responsible = view?.ownerId ?? (view?.proposal?.status === 'review' ? view.proposal.reviewerId : undefined)
  const staffSession = role === 'staff' && responsible?.startsWith('session-') ? t.staffSession + ' ' + responsible.slice(8, 16) : undefined
  const status = role === 'staff' && view?.phase === 'assistant' ? (view.proposal ? t.postCall : t.noCall) : view && (caseWithTeam && !teamCall ? t.caseWithTeam : t[view.phase])
  const chat = role === 'guest' ? guestChat : undefined
  const endingDropsTurns = count > 0 && (sendError || pending.current.some(turn => turn.composer === 'retry'))
  return <section className={chat ? 'gc-controls' : 'voice-handover'} aria-label={title}>
    {chat ? <GuestChatComposer humanCall={view?.phase === 'waiting' || view?.phase === 'staff' ? view.phase : undefined} t={(de, en) => t === strings.de ? de : en}
      message={message} change={setMessage} send={e => sendText(e)} attach={chat.attach}
      phoneSlot={chat.phoneSlot} teamCallOnHold={view?.teamCallOnHold} ringDisabled={!view || busy || count > 0 || statusError} ring={() => {
        if (latest.current?.phase === 'assistant' && !latest.current.teamCallOnHold && !pending.current.length && !busyRef.current)
          enqueue(t === strings.de ? guestCallRequest.de : guestCallRequest.en)
      }}
      disabled={!view || busy || count >= 6} microphone={!!stream} opening={opening}
      micAction={canUseMic ? micAction : undefined} micHint={captureInterrupted && canTranscribe ? t.capturePaused : micHint}
      suspend={chat.attachmentOpen} start={() => void startMic()} stop={() => void stopMic()} /> : <>
    <h2>{title}</h2>
    {status && <p role="status">{status}{staffSession && <small title={responsible}> · {staffSession}</small>}</p>}</>}
    {mainTeamCall && view && !canUseMic && <p role="status">{t.audioUnavailable}</p>}
    {statusError && <p role="alert">{t.getFailed} <button type="button" onClick={() => void refresh()}>{t.retry}</button></p>}
    {commandError && <p role="alert">{t.updateFailed}</p>}
    {role === 'staff' && view?.proposal && <section className="call-work-plan" aria-label={t.proposal}>
      <h3>{t.proposal}</h3>
      {view.proposal.steps.length ? <ol>{view.proposal.steps.map((step, i) => <li key={view.proposal!.revision + i}>
        <strong>{step.title}</strong> · {step.kind === 'task' ? t.task : t.clarification}{step.team && ' · ' + label(step.team)}
        {step.evidence && <p>{t.evidence} · <q>{step.evidence}</q></p>}
      </li>)}</ol> : <p>{t.emptyPlan}</p>}
      {view.proposal.status === 'review' && view.proposal.mayDecide === false ? (
        view.proposal.mayClaim
          ? <button type="button" disabled={busy} onClick={() => void command('join', view.proposal?.callId)}>{t.claimReview}</button>
          : <p role="status">{t.reviewElsewhere}</p>
      ) : view.proposal.status === 'review' ? <>
        {view.phase === 'assistant' && view.proposal.speechAvailable && !stream && !opening && <ProposalAudio
          base={base} revision={view.proposal.revision} label={t.hearProposal} />}
        {view.proposal.steps.length > 0 && <p><strong>{t.approveQuestion}</strong></p>}
        <button type="button" disabled={busy || !view.proposal.steps.length} onClick={() => void decideProposal('approve')}>{t.approve}</button>
        <button type="button" disabled={busy} onClick={() => void decideProposal('decline')}>{t.decline}</button>
      </> : <p role="status">{t[view.proposal.status]}</p>}
    </section>}
    {role === 'staff' && maySpeak && !statusError && callId && view?.copilot && <LiveDeskCoach key={callId}
      coach={view.copilot} german={language.toLowerCase().startsWith('de')} canInsert={!busy && (onInsert ? canInsert : !message.trim())}
      onInsert={onInsert ?? (text => { setMessage(text); composer.current?.focus() })}
      onLookup={async (group, signal) => {
        const response = await request('/lookup', {method: 'POST', signal,
          headers: {'content-type': 'application/json'}, body: JSON.stringify({callId, group})})
        return (await response.json()).records
      }} />}
    {role === 'staff' && !!view?.context?.length && <details open={view.phase === 'waiting'}><summary>{t.review}</summary><ul>{view.context.map((line, i) => <li key={i}>{line}</li>)}</ul></details>}
    {role === 'staff' && callId && view?.mayJoin !== false && !maySpeak && <button type="button" disabled={busy} onClick={() => void command('join')}>{t.join}</button>}
    {maySpeak && view && <>
      {!chat && canUseMic && <><p>{captureInterrupted && canTranscribe ? t.capturePaused : micHint}</p>
      {stream || opening
        ? <button type="button" onClick={() => void stopMic()}>{opening ? t.opening + ' · ' + t.stop : enterRoom ? t.leaveAudio : t.stop}</button>
        : <button type="button" disabled={busy || count >= 6} onClick={() => void startMic()}>{micAction}</button>}</>}
      {queuePaused && <p role="status">{t.paused}</p>}
      {micError && <p role="alert">{t.micFailed}</p>}
      {captureInterrupted && canTranscribe && !httpsAudio && <button type="button" onClick={() => {
        void mic.current?.context.resume().catch(() => setMicError(true))
      }}>{t.resumeCapture}</button>}
      {audioAccessLost && enterRoom && !stream && <span role="status">{t.offline}</span>}
      {peerState === 'connecting' && <span role="status">{t.connecting}</span>}
      {peerState === 'connected' && <span role="status">{t.connected}</span>}
      {peerState && ['closed', 'disconnected', 'failed'].includes(peerState) && <span role="status">{t.offline} {peerState !== 'disconnected' && <button type="button" onClick={() => void retryAudio()}>{t.retryAudio}</button>}</span>}
      {!chat && !onInsert && transcriptionAllowed && !(compact && role === 'guest') && <form onSubmit={e => sendText(e)}>
        <label>{t.text}<textarea ref={composer} maxLength={2000} value={message} onChange={e => setMessage(e.target.value)} /></label>
        <button disabled={busy || count >= 6 || !message.trim()}>{t.send}</button>
      </form>}
    </>}
    {role === 'staff' && !!view?.tasks?.length && <section><h3>{t.tasks}</h3><ul>
      {view.tasks.map(task => <li key={task.taskId}>{task.title} · {label(task.owner)} · {label(task.status)}</li>)}
    </ul></section>}
    {role === 'staff' && (!view?.callId || maySpeak) && !!view?.questions?.length && <section><h3>{t.prompts}</h3>
      {view.questions.map(q => <form key={q.id} onSubmit={e => sendText(e, q.id)}>
        <p>{q.question}</p><blockquote>{q.instruction}</blockquote>
        <label>{t.answer}<input disabled={!transcriptionAllowed} maxLength={2000} value={answers[q.id] ?? ''} onChange={e => setAnswers(old => ({ ...old, [q.id]: e.target.value }))} /></label>
        <button disabled={!transcriptionAllowed || busy || count >= 6 || !answers[q.id]?.trim()}>{t.send}</button>
      </form>)}
    </section>}
    {role === 'guest' && onGuestHangup && <button type="button" disabled={busy} onClick={async()=>{
      if (busyRef.current) return
      busyRef.current=true;setBusy(true)
      try { if (await finishTurns(endingDropsTurns)) await onGuestHangup() }
      finally { busyRef.current=false; if (active.current) setBusy(false) }
    }}>{endingDropsTurns ? t.discardAndEnd : (language.startsWith('de')?'Auflegen':'Hang up')}</button>}
    {role === 'staff' && maySpeak && !statusError && <form id={returnFormId} ref={returnFormRef} onSubmit={e => {
      e.preventDefault()
      // Only the explicit discard button may abandon unsent speech.
      if (endingDropsTurns && !e.currentTarget.contains((e.nativeEvent as SubmitEvent).submitter)) return
      void command('return', callId, endingDropsTurns)
    }}>
      <button type="submit" disabled={busy}>
        {endingDropsTurns ? t.discardAndEnd : automaticFollowUp ? (language.startsWith('de')?'Gespräch beenden':'End call') : t.handback}
      </button>
    </form>}
    {count > 0 && pending.current[0]?.composer !== 'retry' && (sendError
      ? <p role="alert">{t.sendFailed} <button type="button" onClick={() => void drain()}>{t.retry}</button>
        <button type="button" onClick={() => { if (!inFlight.current) void discardPending() }}>{t.discard}</button></p>
      : <p role="status">{t.pending}</p>)}
    <audio ref={audio} autoPlay playsInline />
    {autoplayBlocked && <button type="button" onClick={() => { void audio.current?.play().then(() => setAutoplayBlocked(false)).catch(() => {}) }}>{t.hear}</button>}
  </section>
}
