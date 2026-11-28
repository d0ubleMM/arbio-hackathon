/**
 * Pure helpers for device capture (docs/research/research-capture.json, verify-capture.json):
 * - iOS Safari records MP4 (H.264 + AAC); Chrome records WebM, MP4 only with platform encoders.
 * - Pass the full codec string to isTypeSupported and to the constructor; a bare "video/mp4" can fall back
 *   to Opus audio in Chromium.
 */

export const VIDEO_MIME_CANDIDATES = [
  'video/mp4;codecs=avc1,mp4a.40.2',
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
  'video/mp4',
] as const

export const AUDIO_MIME_CANDIDATES = ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm'] as const

/** First candidate the browser can record, or undefined to let the browser choose. */
export function chooseMime(candidates: readonly string[], isSupported: (mime: string) => boolean): string | undefined {
  for (const mime of candidates) {
    try {
      if (isSupported(mime)) return mime
    } catch {
      // Some engines throw for unknown strings instead of returning false.
    }
  }
  return undefined
}

export function chooseVideoMime(isSupported: (mime: string) => boolean): string | undefined {
  return chooseMime(VIDEO_MIME_CANDIDATES, isSupported)
}

export function chooseAudioMime(isSupported: (mime: string) => boolean): string | undefined {
  return chooseMime(AUDIO_MIME_CANDIDATES, isSupported)
}

/** Container part of a mime type without codecs, e.g. "video/mp4". */
export function baseMime(mime: string): string {
  return mime.split(';')[0]!.trim().toLowerCase()
}

/**
 * In-app browsers (WhatsApp, Instagram, Facebook, booking apps, Android WebViews) often block the camera.
 * Detection is a hint for showing "open in Safari or Chrome", never a reason to refuse anything.
 */
export function isInAppBrowser(userAgent: string): boolean {
  if (/FBAN|FBAV|FB_IAB|FBIOS|Instagram|Line\/|MicroMessenger|Snapchat|TikTok|musical_ly|WhatsApp|LinkedInApp|Twitter|GSA\//i.test(userAgent)) return true
  // Android System WebView marks itself with "; wv)".
  if (/Android/i.test(userAgent) && /;\s?wv\)/i.test(userAgent)) return true
  return false
}

export type CameraErrorKind = 'denied' | 'not_found' | 'in_use' | 'insecure' | 'unsupported' | 'other'

export function classifyMediaError(error: unknown): CameraErrorKind {
  const name = error && typeof error === 'object' && 'name' in error ? String((error as { name: unknown }).name) : ''
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return 'denied'
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'not_found'
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'in_use'
  if (name === 'TypeError') return 'unsupported'
  return 'other'
}

/** Seconds left of a hard cap, never negative, rounded up so that "0 s" appears only at the very end. */
export function secondsLeft(elapsedMs: number, capSeconds: number): number {
  return Math.max(0, Math.ceil(capSeconds - elapsedMs / 1000))
}
