import { ContactCallActivity } from '../staff/ContactCallActivity'
import { CrewLanding } from '../crew/CrewLanding'
import { lazy, Suspense } from 'react'
import { Link, Navigate, Outlet, Route, Routes, useLocation, useParams } from 'react-router'
import { CrewPortal, CrewInvites, RoleHome } from '../crew/Portal'
import { GuestCasePage } from '../guest/GuestCasePage'
import { GuestHomePage } from '../guest/GuestHomePage'
import { AnalyticsPage } from '../staff/AnalyticsPage'
import { CallsPage } from '../staff/CallsPage'
import { InboxPage } from '../staff/InboxPage'
import { ResidentChatsPage } from '../staff/ResidentChatsPage'
import { KnowledgePage } from '../staff/KnowledgePage'
import { StaffCasePage } from '../staff/StaffCasePage'
import { StaffLayout } from '../staff/StaffPage'
import { TicketsPage } from '../staff/TicketsPage'
import { scopeOf } from '../api/scope'
import { findFixture, fixturePath } from '../fixtures'
import { ExampleContext } from './context'
import { DemoIndex } from './DemoIndex'
import { useI18n } from './i18n'

// The pilot prototype brings its own stylesheet; load it only on /pilot so it cannot restyle this app.
const WhatsAppDesk = lazy(() => import('../voice/WhatsAppAgentDesk'))
const WhatsAppOutput = lazy(() => import('../voice/WhatsAppCallOutput'))
const GuestPhone = lazy(() => import('../voice/PhoneHandoff').then(m=>({default:m.GuestPhone})))
const PracticeCall = lazy(() => import('../practice/PracticeCall'))
const PilotMount = lazy(() => import('./PilotMount'))
const PilotWorkload = lazy(() => import('./PilotMount').then((m) => ({ default: m.PilotWorkload })))
const PilotTechnician = lazy(() => import('./PilotMount').then((m) => ({ default: m.PilotTechnician })))

/*
 * Private pages are keyed by their scope (guest link, case id): moving from one guest link or case to another
 * mounts a fresh page, so no state of the previous guest or case survives the switch. The hooks additionally
 * bind their state to the scope (api/scope.ts).
 */
function CrewRoleRoute() {
  const { role } = useParams()
  return <CrewPortal key={role} />
}

function GuestHomeRoute() {
  const { token = '' } = useParams()
  return <GuestHomePage key={scopeOf(token)} />
}

function GuestCaseRoute() {
  const { token = '', caseId = '' } = useParams()
  return <GuestCasePage key={scopeOf(token, caseId)} />
}

function WhatsAppCallRoute() {
  const {caseId=''} = useParams()
  return <Suspense fallback={null}><WhatsAppDesk key={caseId}/></Suspense>
}

function StaffCaseRoute() {
  const { caseId = '' } = useParams()
  return <StaffCasePage key={scopeOf(caseId)} />
}

function OperationalWorkspace() {
  const location = useLocation()
  const { token } = useParams()
  const { t } = useI18n()
  const params = new URLSearchParams(location.search)
  if (params.has('demo')) {
    params.delete('demo')
    return <Navigate replace to={{ pathname: location.pathname, search: params.toString(), hash: location.hash }}
      state={location.state} />
  }
  if (token === 'demo') return <main className="staff-center">
    <h1 className="column-title">{t('guest.personalLinkNeeded')}</h1>
    <p>{t('guest.openBookingLink')}</p>
    <Link className="link" to="/staff/tickets">{t('demo.openWorkspace')}</Link>
  </main>
  return <Outlet />
}

function ExampleWorkspace() {
  const { pathname, search } = useLocation()
  const fixture = findFixture(new URLSearchParams(search).get('demo') ?? '')
  if (!fixture || fixturePath(fixture).split('?')[0] !== pathname.replace(/\/$/, '')) {
    return <Navigate replace to="/demo" />
  }
  return <ExampleContext.Provider value={fixture.name}><Outlet /></ExampleContext.Provider>
}

function MissingExample() {
  const { t, lang } = useI18n()
  return <main className="staff-center">
    <p>{lang === 'de' ? 'Für diesen Fall gibt es keine Beispielansicht.' : 'There is no example view for this case.'}</p>
    <Link className="link" to="/demo">{t('demo.title')}</Link>
  </main>
}

const workspacePages = <>
  <Route path="c/:token" element={<GuestHomeRoute />} />
  <Route path="c/:token/case/:caseId" element={<GuestCaseRoute />} />
  <Route path="staff" element={<StaffLayout />}>
    <Route index element={<InboxPage />} />
    <Route path="chats" element={<ResidentChatsPage />} />
    <Route path="tickets" element={<TicketsPage />} />
    <Route path="calls" element={<CallsPage />} />
    <Route path="knowledge" element={<KnowledgePage />} />
    <Route path="analytics" element={<AnalyticsPage />} />
    <Route path="crew" element={<CrewInvites />} />
    <Route path="case/:caseId" element={<StaffCaseRoute />} />
  </Route>
</>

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
    <><ContactCallActivity/><Routes>
      <Route path="/" element={<RoleHome />} />
      <Route path="/phone/:grant" element={<Suspense fallback={null}><GuestPhone /></Suspense>} />
      <Route path="/crew" element={<CrewLanding />} />
      <Route path="/crew/:role" element={<CrewRoleRoute />} />
      <Route path="/practice" element={<Suspense fallback={null}><PracticeCall /></Suspense>} />
      <Route element={<OperationalWorkspace />}>{workspacePages}</Route>
      <Route path="/demo">
        <Route index element={<DemoIndex />} />
        <Route path="unavailable" element={<MissingExample />} />
        <Route element={<ExampleWorkspace />}>{workspacePages}</Route>
      </Route>
      <Route path="/staff/case/:caseId/whatsapp-call" element={<WhatsAppCallRoute/>}/>
      <Route path="/whatsapp-call-audio" element={<Suspense fallback={null}><WhatsAppOutput/></Suspense>}/>
      <Route
        path="/pilot/*"
        element={
          <Suspense fallback={null}>
            <PilotMount />
          </Suspense>
        }
      />
      <Route path="/g/:token/:id" element={<PilotGuestRedirect />} />
      <Route
        path="/workload"
        element={
          <Suspense fallback={null}>
            <PilotWorkload />
          </Suspense>
        }
      />
      <Route
        path="/t/:token"
        element={
          <Suspense fallback={null}>
            <PilotTechnician />
          </Suspense>
        }
      />
      <Route path="*" element={<NotFound />} />
    </Routes></>
  )
}
