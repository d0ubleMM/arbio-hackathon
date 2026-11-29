import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { Outlet, useLocation } from 'react-router'
import type { StaffInboxView } from '@core/contracts'
import { urls } from '../api/client'
import { MediaProvider, useDemoName } from '../app/context'
import { fixtureMediaUrl } from '../fixtures/media'
import type { TeamFilter } from '../staff-voice-nav/client'
import { releaseContactSession } from './contact-session'
import { StaffShell } from './StaffShell'
import { useInbox, useStaffSession } from './useStaff'

type Inbox = ReturnType<typeof useInbox>

interface StaffWorkspace {
  demo: string | null
  inbox: Inbox
  signedOut: () => void
  mutationVersion: number
  voicePending: boolean
  team: TeamFilter
  setTeam: (team: TeamFilter) => void
  reportQueueSelection: (questionId: string | null, counts?: StaffInboxView['counts']) => void
  recordManualSelection: (questionId: string | null) => void
}

const Workspace = createContext<StaffWorkspace | null>(null)

export function useStaffWorkspace() {
  const workspace = useContext(Workspace)
  if (!workspace) throw new Error('Staff page requires the staff layout')
  return workspace
}

export function StaffLayout() {
  const demo = useDemoName()
  const scope = demo === null ? 'live' : `fixture:${demo}`
  return <StaffSessionLayout key={scope} demo={demo} />
}

function StaffSessionLayout({ demo }: { demo: string | null }) {
  const { pathname } = useLocation()
  const inboxRoute = pathname.replace(/\/$/, '') === (demo ? '/demo/staff' : '/staff')
  const session = useStaffSession(demo)
  const signedIn = session.state.status === 'signed_in'
  useEffect(() => {
    if (session.state.status === 'signed_out') releaseContactSession()
  }, [session.state.status])
  const kind = !demo ? 'staffInbox' :
    pathname.startsWith('/demo/staff/tickets') ? 'staffTickets' :
    pathname.startsWith('/demo/staff/chats') ? 'staffChats' :
    pathname.startsWith('/demo/staff/calls') ? 'staffCalls' : 'staffInbox'
  const inbox = useInbox(demo, signedIn, kind, session.expired)
  const [team, setTeam] = useState<TeamFilter>('all')
  const [queueSelection, setQueueSelection] = useState<{ id: string | null; counts?: StaffInboxView['counts'] }>()
  const [manualSelection, setManualSelection] = useState<{ questionId: string | null }>()
  const [mutationVersion, setMutationVersion] = useState(0)
  const [voicePending, setVoicePending] = useState(false)
  const reportQueueSelection = useCallback((id: string | null, counts?: StaffInboxView['counts']) => {
    setQueueSelection({ id, counts })
  }, [])

  useEffect(() => {
    document.title = 'Arbio · Back Office'
  }, [])

  useEffect(() => {
    if (signedIn) return
    setTeam('all')
    setQueueSelection(undefined)
    setManualSelection(undefined)
    setMutationVersion(0)
    setVoicePending(false)
  }, [signedIn])

  return (
    <StaffShell
      demo={demo}
      session={session.state}
      counts={(inboxRoute ? queueSelection?.counts : undefined) ?? inbox.view?.counts}
      calls={inbox.view?.calls}
      onLogin={session.login}
      onLogout={() => {
        releaseContactSession()
        void session.logout()
      }}
      onRetry={session.recheck}
      voice={demo || !signedIn ? undefined : {
        inbox: inbox.view,
        selectedQuestionId: inboxRoute ? queueSelection?.id ?? null : null,
        team: inboxRoute ? team : 'all',
        manualSelection,
        onSelectQuestion: (id) => {
          const question = inbox.view?.questions.find((item) => item.questionId === id)
          if (question && team !== 'all' && team !== question.team) setTeam('all')
        },
        onFilterTeam: setTeam,
        onPendingChange: setVoicePending,
        onMutated: () => {
          inbox.reload()
          setMutationVersion((version) => version + 1)
        },
        onSessionLost: (status) => status === 401 ? session.expired() : session.recheck(),
      }}
    >
      <Workspace.Provider value={{
        demo,
        inbox,
        signedOut: session.expired,
        mutationVersion,
        voicePending,
        team,
        setTeam,
        reportQueueSelection,
        recordManualSelection: (questionId) => setManualSelection({ questionId }),
      }}>
        <Outlet />
      </Workspace.Provider>
    </StaffShell>
  )
}

export function StaffMedia({ demo, children }: { demo: boolean; children: ReactNode }) {
  return <MediaProvider resolve={demo ? fixtureMediaUrl : urls.staffMedia}>{children}</MediaProvider>
}
