import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes, useLocation, useParams } from 'react-router'
import { GuestCasePage } from '../guest/GuestCasePage'
import { GuestHomePage } from '../guest/GuestHomePage'
import { AnalyticsPage } from '../staff/AnalyticsPage'
import { InboxPage } from '../staff/InboxPage'
import { KnowledgePage } from '../staff/KnowledgePage'
import { StaffCasePage } from '../staff/StaffCasePage'
import { TicketsPage } from '../staff/TicketsPage'
import { DemoIndex } from './DemoIndex'
import { useI18n } from './i18n'

// The pilot prototype brings its own stylesheet; load it only on /pilot so it cannot restyle this app.
const PilotMount = lazy(() => import('./PilotMount'))

/** The pilot's guest links are "/g/:token/:caseId"; they live under /pilot here. */
function PilotGuestRedirect() {
  const { token = '', id = '' } = useParams()
  const { search } = useLocation()
  return <Navigate replace to={`/pilot/g/${encodeURIComponent(token)}/${encodeURIComponent(id)}${search}`} />
}

function NotFound() {
  const { t } = useI18n()
  return (
    <main className="staff-center">
      <p className="wordmark">arbio</p>
      <p>{t('err.not_found')}</p>
    </main>
  )
}

export function App() {
  return (
    <Routes>
      <Route path="/" element={<Navigate replace to="/demo" />} />
      <Route path="/demo" element={<DemoIndex />} />
      <Route path="/c/:token" element={<GuestHomePage />} />
      <Route path="/c/:token/case/:caseId" element={<GuestCasePage />} />
      <Route path="/staff" element={<InboxPage />} />
      <Route path="/staff/tickets" element={<TicketsPage />} />
      <Route path="/staff/knowledge" element={<KnowledgePage />} />
      <Route path="/staff/analytics" element={<AnalyticsPage />} />
      <Route path="/staff/case/:caseId" element={<StaffCasePage />} />
      <Route
        path="/pilot/*"
        element={
          <Suspense fallback={null}>
            <PilotMount />
          </Suspense>
        }
      />
      <Route path="/g/:token/:id" element={<PilotGuestRedirect />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  )
}
