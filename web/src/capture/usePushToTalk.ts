import { useCallback, useEffect, useRef, useState } from 'react'
import { hasGetUserMedia, hasMediaRecorder, openStream, stopStream, type CaptureResult } from './devices'
import { baseMime, chooseAudioMime, type CameraErrorKind } from './mime'

export type PushToTalkState = 'idle' | 'opening' | 'recording' | 'too_short' | 'error' | 'unsupported'
export type OnRecordingStart = (signal: AbortSignal, source?: MediaStreamAudioSourceNode) => void

const MIN_SECONDS = 0.6
const MAX_SECONDS = 120

/**
 * Hold to talk: the microphone is opened on press and closed on release, so nothing stays open between
 * takes. Exposes a 0..1 voice level for the meter while recording.
 */
export function usePushToTalk(onRecorded: (result: CaptureResult) => void, onStartOrLimit?: OnRecordingStart | number) {
  const onRecordingStart = typeof onStartOrLimit === 'function' ? onStartOrLimit : undefined
  const maxSeconds = typeof onStartOrLimit === 'number' ? onStartOrLimit : MAX_SECONDS
  const [state, setState] = useState<PushToTalkState>(() => (hasGetUserMedia() && hasMediaRecorder() ? 'idle' : 'unsupported'))
  const [error, setError] = useState<CameraErrorKind | null>(null)
  const [level, setLevel] = useState(0)
  const streamRef = useRef<MediaStream | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const startedRef = useRef(0)
  const releasedRef = useRef(false)
  const discardRef = useRef(false)
  const session = useRef<AbortController | null>(null)
  const meterRef = useRef<{ context?: AudioContext; frame?: number }>({})
  const capRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const callbacks = useRef({ onRecorded, onRecordingStart })
  callbacks.current = { onRecorded, onRecordingStart }

  const teardown = useCallback(() => {
    session.current?.abort()
    session.current = null
    clearTimeout(capRef.current)
    if (meterRef.current.frame) cancelAnimationFrame(meterRef.current.frame)
    void meterRef.current.context?.close().catch(() => {})
    meterRef.current = {}
    stopStream(streamRef.current)
    streamRef.current = null
    setLevel(0)
  }, [])

  const release = useCallback(() => {
    releasedRef.current = true
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') recorder.stop()
    if (!recorder && session.current) {
      teardown()
      setState('too_short')
    }
  }, [teardown])

  const cancel = useCallback(() => {
    discardRef.current = true
    release()
    teardown()
    setState((current) => (current === 'unsupported' ? current : 'idle'))
  }, [release, teardown])

  const press = useCallback(async () => {
    if (!hasGetUserMedia() || !hasMediaRecorder()) {
      setState('unsupported')
      return
    }
    if (recorderRef.current || session.current) return
    const take = new AbortController()
    session.current = take
    releasedRef.current = false
    discardRef.current = false
    setError(null)
    setState('opening')
    // Resume from the original gesture so Safari can supply live frames when permission resolves.
    if (callbacks.current.onRecordingStart) {
      try {
        const context = new AudioContext()
        meterRef.current = { context }
        void context.resume().catch(() => {})
      } catch { /* The complete MediaRecorder take also works without a live meter. */ }
    }
    const opened = await openStream({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false })
    if (take.signal.aborted) {
      if ('stream' in opened) stopStream(opened.stream)
      return
    }
    if ('error' in opened) {
      teardown()
      setError(opened.error)
      setState('error')
      return
    }
    const stream = opened.stream
    streamRef.current = stream
    if (releasedRef.current) {
      // Released before the microphone was ready (or the permission prompt was answered).
      teardown()
      setState('too_short')
      return
    }
    const mimeType = chooseAudioMime((mime) => MediaRecorder.isTypeSupported(mime))
    let recorder: MediaRecorder
    try {
      recorder = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 64_000 } : { audioBitsPerSecond: 64_000 })
    } catch {
      teardown()
      setState('unsupported')
      return
    }
    recorderRef.current = recorder
    chunksRef.current = []
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunksRef.current.push(event.data)
    }
    recorder.onstop = () => {
      const seconds = (performance.now() - startedRef.current) / 1000
      recorderRef.current = null
      const chunks = chunksRef.current
      chunksRef.current = []
      teardown()
      if (discardRef.current) {
        setState('idle')
        return
      }
      if (seconds < MIN_SECONDS || chunks.length === 0) {
        setState('too_short')
        return
      }
      setState('idle')
      callbacks.current.onRecorded({ blob: new Blob(chunks, { type: baseMime(recorder.mimeType || mimeType || 'audio/webm') }), kind: 'audio', capturedLive: true, durationSeconds: seconds })
    }

    let source: MediaStreamAudioSourceNode | undefined
    try {
      const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (AudioCtx) {
        const context = meterRef.current.context ?? new AudioCtx()
        meterRef.current.context = context
        const analyser = context.createAnalyser()
        analyser.fftSize = 512
        source = context.createMediaStreamSource(stream)
        source.connect(analyser)
        const data = new Uint8Array(analyser.fftSize)
        const tick = () => {
          analyser.getByteTimeDomainData(data)
          let sum = 0
          for (const value of data) sum += ((value - 128) / 128) ** 2
          setLevel(Math.min(1, Math.sqrt(sum / data.length) * 4))
          meterRef.current.frame = requestAnimationFrame(tick)
        }
        meterRef.current = { context, frame: requestAnimationFrame(tick) }
      }
    } catch {
      // The meter is decoration; recording works without it.
    }

    startedRef.current = performance.now()
    try {
      recorder.start(1000)
    } catch {
      recorderRef.current = null
      teardown()
      setState('error')
      return
    }
    setState('recording')
    callbacks.current.onRecordingStart?.(take.signal, source)
    capRef.current = setTimeout(() => release(), maxSeconds * 1000)
  }, [release, teardown, maxSeconds])

  useEffect(
    () => () => {
      // Also counts as a release, so a microphone still opening when the page goes away is closed at once.
      releasedRef.current = true
      discardRef.current = true
      if (recorderRef.current && recorderRef.current.state !== 'inactive') recorderRef.current.stop()
      teardown()
    },
    [teardown],
  )

  return { state, error, level, press, release, cancel }
}
