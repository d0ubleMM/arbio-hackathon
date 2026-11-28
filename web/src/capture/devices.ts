import { classifyMediaError, isInAppBrowser, type CameraErrorKind } from './mime'

export interface CaptureResult {
  blob: Blob
  kind: 'photo' | 'video' | 'audio'
  /** Recorded inside the page (true) or picked from the camera app or the library (false). */
  capturedLive: boolean
  durationSeconds?: number
  width?: number
  height?: number
}

export function hasGetUserMedia(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function'
}

export function hasMediaRecorder(): boolean {
  return typeof window !== 'undefined' && typeof window.MediaRecorder === 'function'
}

export function inAppBrowser(): boolean {
  return typeof navigator !== 'undefined' && isInAppBrowser(navigator.userAgent)
}

export function stopStream(stream: MediaStream | null | undefined): void {
  if (!stream) return
  for (const track of stream.getTracks()) {
    try {
      track.stop()
    } catch {
      // already stopped
    }
  }
}

export function streamAlive(stream: MediaStream | null | undefined): boolean {
  return !!stream && stream.getTracks().length > 0 && stream.getTracks().every((track) => track.readyState === 'live')
}

export async function openStream(constraints: MediaStreamConstraints): Promise<{ stream: MediaStream } | { error: CameraErrorKind }> {
  if (!hasGetUserMedia()) return { error: typeof window !== 'undefined' && !window.isSecureContext ? 'insecure' : 'unsupported' }
  try {
    return { stream: await navigator.mediaDevices.getUserMedia(constraints) }
  } catch (error) {
    return { error: classifyMediaError(error) }
  }
}

/** Attaches a stream to a preview element (muted, inline: iPhone otherwise forces fullscreen). */
export async function attachPreview(video: HTMLVideoElement, stream: MediaStream): Promise<void> {
  video.muted = true
  video.playsInline = true
  video.setAttribute('playsinline', '')
  video.srcObject = stream
  if (video.readyState < HTMLMediaElement.HAVE_METADATA) {
    await new Promise<void>((resolve) => {
      const done = () => {
        video.removeEventListener('loadedmetadata', done)
        resolve()
      }
      video.addEventListener('loadedmetadata', done)
      setTimeout(done, 3000)
    })
  }
  try {
    await video.play()
  } catch {
    // Autoplay of a muted preview is allowed everywhere we care about; a failure leaves a still frame.
  }
}

/** Reads the duration of a picked video file (best effort; MediaRecorder files often lack it). */
export function readVideoDuration(file: Blob): Promise<number | undefined> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const video = document.createElement('video')
    video.preload = 'metadata'
    const finish = (value: number | undefined) => {
      URL.revokeObjectURL(url)
      resolve(value)
    }
    video.onloadedmetadata = () => finish(Number.isFinite(video.duration) ? video.duration : undefined)
    video.onerror = () => finish(undefined)
    setTimeout(() => finish(undefined), 4000)
    video.src = url
  })
}
