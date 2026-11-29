import { useCallback, useEffect, useRef, useState } from 'react'
import {
  StaffVoiceNavClient,
  type BriefAudioPlayer,
  type DisambiguationCandidate,
  type StaffUiContext,
  type StaffVoiceState,
  type UiNavAction,
} from './client'

export interface UseStaffVoiceNavOptions {
  uiContext: StaffUiContext
  baseUrl?: string
  speakBriefs?: boolean
  localSttAvailable: boolean
  onStateChange?: (state: StaffVoiceState) => void
  onUiAction?: (action: UiNavAction) => void
  onMutated?: (eventTypes: string[]) => void
  onSessionLost?: (status: 401 | 403) => void
}

function createBrowserAudioPlayer(): BriefAudioPlayer {
  let active: (() => void) | undefined
  return {
    play(blob) {
      active?.()
      return new Promise<void>((resolve) => {
        const url = URL.createObjectURL(blob)
        const audio = new Audio(url)
        const finish = () => {
          if (active !== finish) return
          active = undefined
          audio.onended = null
          audio.onerror = null
          audio.pause()
          audio.removeAttribute('src')
          URL.revokeObjectURL(url)
          resolve()
        }
        active = finish
        audio.onended = finish
        audio.onerror = finish
        void audio.play().catch(finish)
      })
    },
    stop() { active?.() },
  }
}

type Input = 'key' | 'pointer'
interface Capture {
  input: Input
  client: StaffVoiceNavClient
  context: StaffUiContext
  stopped: boolean
  recorder?: MediaRecorder
  stream?: MediaStream
  timer?: ReturnType<typeof setTimeout>
  chunks: Blob[]
  size: number
}

const MAX_CAPTURE_MS = 30_000
const MAX_AUDIO_BYTES = 1_900_000

export function useStaffVoiceNav(options: UseStaffVoiceNavOptions) {
  const [state, setState] = useState<StaffVoiceState>({
    status: 'idle',
    speaking: false,
    transcript: '',
    message: '',
  })
  const current = useRef(options)
  current.current = options
  const client = useRef<StaffVoiceNavClient | null>(null)
  const recording = useRef<Capture | null>(null)

  const releaseCapture = useCallback((capture: Capture, notify: boolean) => {
    if (recording.current !== capture) return
    recording.current = null
    clearTimeout(capture.timer)
    if (capture.recorder) {
      capture.recorder.onstop = null
      capture.recorder.ondataavailable = null
      capture.recorder.onerror = null
      if (capture.recorder.state !== 'inactive') {
        try { capture.recorder.stop() } catch { /* The device already stopped. */ }
      }
    }
    capture.stream?.getTracks().forEach((track) => track.stop())
    if (notify) capture.client.cancelListening()
  }, [])

  const cancelCapture = useCallback((input?: Input) => {
    const capture = recording.current
    if (capture && (!input || input === capture.input) && !capture.stopped) releaseCapture(capture, true)
  }, [releaseCapture])

  useEffect(() => {
    const next = new StaffVoiceNavClient(
      {
        onStateChange: (value) => {
          current.current.onStateChange?.(value)
          setState(value)
        },
        onUiAction: (action) => current.current.onUiAction?.(action),
        onMutated: (eventTypes) => current.current.onMutated?.(eventTypes),
        onSessionLost: (status) => current.current.onSessionLost?.(status),
      },
      { baseUrl: options.baseUrl, createAudioPlayer: createBrowserAudioPlayer },
    )
    client.current = next
    setState(next.snapshot())
    return () => {
      const capture = recording.current
      if (capture) releaseCapture(capture, false)
      next.dispose()
      client.current = null
    }
  }, [options.baseUrl, releaseCapture])

  useEffect(() => {
    client.current?.setSpeakBriefs(Boolean(options.speakBriefs))
  }, [options.speakBriefs])

  useEffect(() => {
    const abort = () => {
      const capture = recording.current
      if (capture) releaseCapture(capture, true)
    }
    const onVisibility = () => { if (document.hidden) abort() }
    window.addEventListener('blur', abort)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('blur', abort)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [releaseCapture])

  const stopRecording = useCallback((input: Input) => {
    const capture = recording.current
    if (!capture || capture.stopped || capture.input !== input) return
    if (!capture.recorder || capture.recorder.state === 'inactive') {
      releaseCapture(capture, true)
      return
    }
    capture.stopped = true
    clearTimeout(capture.timer)
    capture.timer = setTimeout(() => releaseCapture(capture, true), 1_000)
    try {
      capture.recorder.stop()
    } catch {
      releaseCapture(capture, true)
    }
  }, [releaseCapture])

  const startRecording = useCallback(async (input: Input) => {
    const voice = client.current
    if (!voice || !current.current.localSttAvailable || recording.current ||
        !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined' ||
        !voice.beginListening()) return
    const capture: Capture = {
      input, client: voice, context: current.current.uiContext, stopped: false, chunks: [], size: 0,
    }
    recording.current = capture
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      })
      if (recording.current !== capture) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      capture.stream = stream
      const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus']
        .find((type) => MediaRecorder.isTypeSupported(type))
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
      capture.recorder = recorder
      recorder.ondataavailable = ({ data }) => {
        capture.size += data.size
        if (capture.size > MAX_AUDIO_BYTES) releaseCapture(capture, true)
        else if (data.size) capture.chunks.push(data)
      }
      recorder.onerror = () => releaseCapture(capture, true)
      recorder.onstop = () => {
        if (recording.current !== capture) return
        const stopped = capture.stopped
        releaseCapture(capture, !stopped)
        if (stopped) void voice.submitAudio(new Blob(capture.chunks, { type: recorder.mimeType }), capture.context)
      }
      recorder.start(500)
      capture.timer = setTimeout(() => stopRecording(input), MAX_CAPTURE_MS)
    } catch {
      releaseCapture(capture, true)
    }
  }, [releaseCapture, stopRecording])

  const confirmPending = useCallback((passcode?: string) => {
    const capture = recording.current
    if (capture) releaseCapture(capture, true)
    return client.current?.confirmPending(passcode)
  }, [releaseCapture])

  const cancelPending = useCallback(() => {
    const capture = recording.current
    if (capture) releaseCapture(capture, true)
    return client.current?.cancelPending()
  }, [releaseCapture])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing ||
          event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.key === 'Escape') {
        const active = client.current?.snapshot()
        if (recording.current || active?.pending || active?.disambiguation) {
          event.preventDefault()
          void cancelPending()
        }
        return
      }
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space' && recording.current?.input === 'key') {
        event.preventDefault()
        stopRecording('key')
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [cancelPending, stopRecording])

  return {
    state,
    startRecording,
    stopRecording,
    cancelCapture,
    confirmPending,
    cancelPending,
    submitText: (text: string) => {
      const capture = recording.current
      if (capture) releaseCapture(capture, true)
      return client.current?.submitText(text, current.current.uiContext)
    },
    selectCandidate: (item: DisambiguationCandidate) => client.current?.selectCandidate(item, current.current.uiContext),
    stopSpeaking: () => client.current?.stopSpeaking(),
  }
}
