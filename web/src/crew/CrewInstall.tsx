import { useLocation } from 'react-router'

/** The installed crew portal always opens its own authenticated queue, even if installed from a job link. */
export function CrewInstall() {
  const { pathname } = useLocation()
  if (pathname !== '/crew' && !pathname.startsWith('/crew/')) return null
  return <>
    <link rel="manifest" href="/crew.webmanifest" />
    <link rel="apple-touch-icon" href="/crew-icon-192.png" />
  </>
}
