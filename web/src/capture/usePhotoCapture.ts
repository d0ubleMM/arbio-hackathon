import { useCallback, useEffect, useRef, useState } from 'react'
import { attachPreview, hasGetUserMedia, openStream, stopStream, type CaptureResult } from './devices'
import type { CameraErrorKind } from './mime'

export type CameraState = 'idle' | 'starting' | 'ready' | 'error' | 'unsupported'

/**
 * Rear camera through getUserMedia; a still is drawn from the playing preview onto a canvas at the
 * stream's full resolution and exported as JPEG. All tracks stop on stop() and on unmount.
 */
export function usePhotoCapture() {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  /** Bumped by stop() and unmount, so a camera that opens after the sheet closed is shut at once. */
  const generationRef = useRef(0)
  const [state, setState] = useState<CameraState>(() => (hasGetUserMedia() ? 'idle' : 'unsupported'))
  const [error, setError] = useState<CameraErrorKind | null>(null)

  const stop = useCallback(() => {
    generationRef.current += 1
    stopStream(streamRef.current)
    streamRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    setState((current) => (current === 'unsupported' ? current : 'idle'))
  }, [])

  const start = useCallback(async () => {
    if (!hasGetUserMedia()) {
      setState('unsupported')
      return
    }
    setState('starting')
    setError(null)
    const generation = generationRef.current
    const opened = await openStream({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } },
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
    const video = videoRef.current
    if (video) await attachPreview(video, opened.stream)
    setState('ready')
  }, [])

  const capture = useCallback(async (): Promise<CaptureResult | null> => {
    const video = videoRef.current
    if (!video || !video.videoWidth || !video.videoHeight) return null
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const context = canvas.getContext('2d')
    if (!context) return null
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9))
    if (!blob) return null
    return { blob, kind: 'photo', capturedLive: true, width: canvas.width, height: canvas.height }
  }, [])

  useEffect(
    () => () => {
      generationRef.current += 1
      stopStream(streamRef.current)
      streamRef.current = null
    },
    [],
  )

  return { videoRef, state, error, start, stop, capture }
}
