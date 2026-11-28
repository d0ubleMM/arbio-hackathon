import { useCallback, useEffect, useRef, useState } from 'react'
import { attachPreview, hasGetUserMedia, hasMediaRecorder, openStream, stopStream, streamAlive, type CaptureResult } from './devices'
import { baseMime, chooseVideoMime, secondsLeft, type CameraErrorKind } from './mime'

export type VideoState = 'idle' | 'starting' | 'ready' | 'recording' | 'recorded' | 'interrupted' | 'error' | 'unsupported'

const VIDEO_BITRATE = 2_500_000
const AUDIO_BITRATE = 128_000
/** iOS MP4 recordings freeze after 13-16 s without a timeslice (WebKit bug 315091). */
const TIMESLICE_MS = 1000

/**
 * Short video with sound. A take is discarded when the camera or microphone is muted or unmuted, a
 * track ends, or the page is hidden while recording (WebKit delivers black frames and silence in that
 * case, so the file would look complete and be empty). The duration is measured with a clock.
 */
export function useVideoCapture(maxSeconds: number) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const startedRef = useRef(0)
  const interruptedRef = useRef(false)
  const timersRef = useRef<{ cap?: ReturnType<typeof setTimeout>; tick?: ReturnType<typeof setInterval> }>({})
  const detachRef = useRef<(() => void) | null>(null)
  /** Bumped by stop() and unmount, so a camera that opens after the sheet closed is shut at once. */
  const generationRef = useRef(0)
  const [state, setState] = useState<VideoState>(() => (hasGetUserMedia() && hasMediaRecorder() ? 'idle' : 'unsupported'))
  const [error, setError] = useState<CameraErrorKind | null>(null)
  const [left, setLeft] = useState(maxSeconds)
  const [result, setResult] = useState<CaptureResult | null>(null)

  const clearTimers = () => {
    clearTimeout(timersRef.current.cap)
    clearInterval(timersRef.current.tick)
    timersRef.current = {}
    detachRef.current?.()
    detachRef.current = null
  }

  const start = useCallback(async () => {
    if (!hasGetUserMedia() || !hasMediaRecorder()) {
      setState('unsupported')
      return
    }
    setState('starting')
    setError(null)
    setResult(null)
    const generation = generationRef.current
    const opened = await openStream({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: { echoCancellation: true, noiseSuppression: true },
    })
    if (generation !== generationRef.current) {
      // Closed while the permission prompt or the camera was still opening.
      if ('stream' in opened) stopStream(opened.stream)
      return
    }
    if ('error' in opened) {
      setError(opened.error)
      setState(opened.error === 'unsupported' || opened.error === 'insecure' ? 'unsupported' : 'error')
      return
    }
    stopStream(streamRef.current)
    streamRef.current = opened.stream
    if (videoRef.current) await attachPreview(videoRef.current, opened.stream)
    setLeft(maxSeconds)
    setState('ready')
  }, [maxSeconds])

  const interrupt = useCallback(() => {
    const recorder = recorderRef.current
    if (!recorder || recorder.state === 'inactive') return
    interruptedRef.current = true
    recorder.stop()
  }, [])

  const finish = useCallback(() => {
    const recorder = recorderRef.current
    if (recorder && recorder.state !== 'inactive') recorder.stop()
  }, [])

  const record = useCallback(() => {
    const stream = streamRef.current
    if (!stream || !streamAlive(stream)) return
    const mimeType = chooseVideoMime((mime) => MediaRecorder.isTypeSupported(mime))
    let recorder: MediaRecorder
    try {
      recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: VIDEO_BITRATE, audioBitsPerSecond: AUDIO_BITRATE })
    } catch {
      setState('unsupported')
      return
    }
    chunksRef.current = []
    interruptedRef.current = false
    recorderRef.current = recorder
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunksRef.current.push(event.data)
    }
    recorder.onstop = () => {
      const elapsed = (performance.now() - startedRef.current) / 1000
      clearTimers()
      recorderRef.current = null
      if (interruptedRef.current) {
        chunksRef.current = []
        setState('interrupted')
        return
      }
      const type = baseMime(recorder.mimeType || mimeType || 'video/mp4')
      const blob = new Blob(chunksRef.current, { type })
      chunksRef.current = []
      if (blob.size === 0) {
        setState('interrupted')
        return
      }
      setResult({ blob, kind: 'video', capturedLive: true, durationSeconds: Math.min(elapsed, maxSeconds) })
      setState('recorded')
    }

    // Interruptions: mute/unmute (another app took the camera, a call), a track ending, the page hiding.
    const tracks = stream.getTracks()
    const onTrackChange = () => interrupt()
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') interrupt()
    }
    for (const track of tracks) {
      track.addEventListener('mute', onTrackChange)
      track.addEventListener('unmute', onTrackChange)
      track.addEventListener('ended', onTrackChange)
    }
    document.addEventListener('visibilitychange', onVisibility)
    detachRef.current = () => {
      for (const track of tracks) {
        track.removeEventListener('mute', onTrackChange)
        track.removeEventListener('unmute', onTrackChange)
        track.removeEventListener('ended', onTrackChange)
      }
      document.removeEventListener('visibilitychange', onVisibility)
    }

    startedRef.current = performance.now()
    recorder.start(TIMESLICE_MS)
    setLeft(maxSeconds)
    setState('recording')
    timersRef.current.cap = setTimeout(() => finish(), maxSeconds * 1000)
    timersRef.current.tick = setInterval(() => setLeft(secondsLeft(performance.now() - startedRef.current, maxSeconds)), 250)
  }, [finish, interrupt, maxSeconds])

  /** Back to the live preview for another take; reopens the camera if the interruption ended it. */
  const retake = useCallback(async () => {
    setResult(null)
    if (streamAlive(streamRef.current) && videoRef.current) {
      await attachPreview(videoRef.current, streamRef.current!)
      setLeft(maxSeconds)
      setState('ready')
    } else {
      await start()
    }
  }, [maxSeconds, start])

  const stop = useCallback(() => {
    generationRef.current += 1
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      interruptedRef.current = true
      recorderRef.current.stop()
    }
    clearTimers()
    stopStream(streamRef.current)
    streamRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    setState((current) => (current === 'unsupported' ? current : 'idle'))
  }, [])

  useEffect(
    () => () => {
      generationRef.current += 1
      interruptedRef.current = true
      if (recorderRef.current && recorderRef.current.state !== 'inactive') recorderRef.current.stop()
      clearTimers()
      stopStream(streamRef.current)
    },
    [],
  )

  return { videoRef, state, error, secondsLeft: left, result, start, record, finish, retake, stop }
}
