import { useEffect, useState } from 'react'
import type { Text } from './api'

/** Playback uses only the job link, including when a staff session also exists on this browser. */
export function ScopedVideo({ blob, url, t }: { blob?: Blob; url: string; t: Text }) {
  const [src, setSrc] = useState('')
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let objectUrl = ''
    const controller = new AbortController()
    setFailed(false)
    setSrc('')
    async function load() {
      const endpoint = new URL(url, location.href)
      if (endpoint.origin !== location.origin || !endpoint.pathname.startsWith('/api/t/'))
        throw new Error('Invalid video URL')
      let clip = blob
      if (!clip) {
        const response = await fetch(endpoint, {
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!response.ok) throw new Error('Unavailable')
        clip = await response.blob()
      }
      if (controller.signal.aborted) return
      objectUrl = URL.createObjectURL(clip)
      setSrc(objectUrl)
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setFailed(true)
    })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [blob, url, attempt])
  return failed ? (
    <p className="pl-notice" role="alert">
      {t('Das Video konnte nicht geladen werden.', 'The video could not be loaded.')}{' '}
      <button type="button" className="pl-text-button" onClick={() => setAttempt((count) => count + 1)}>
        {t('Erneut versuchen', 'Try again')}
      </button>
    </p>
  ) : src ? (
    <video
      className="pl-repair-video"
      src={src}
      controls
      playsInline
      preload="metadata"
      onError={() => setFailed(true)}
      aria-label={t('Reparaturvideo ansehen', 'Watch repair video')}
    />
  ) : (
    <p role="status" className="pl-muted">
      {t('Video wird geladen …', 'Loading video …')}
    </p>
  )
}
