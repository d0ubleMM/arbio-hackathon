import { Link } from 'react-router'
import { EntryPhoto, WorkspaceBrand } from '../app/WorkspaceBrand'
import { LanguageToggle, useI18n } from '../app/i18n'
import { IconChevron, IconHome, IconTickets, IconTools, IconMic } from '../app/icons'

export function WorkspaceChooser() {
  const {lang} = useI18n()
  const de = lang === 'de'
  const roles = [
    {to:'/staff/tickets', icon:IconTickets, title:de ? 'Backoffice' : 'Back office', detail:de ? 'Tickets, Gästefälle und Einsatzplanung' : 'Tickets, guest cases and dispatch'},
    {to:'/crew/maintenance', icon:IconTools, title:de ? 'Haustechnik' : 'Maintenance', detail:de ? 'Reparaturen und Vor-Ort-Termine' : 'Repairs and on-site visits'},
    {to:'/crew/cleaning', icon:IconHome, title:de ? 'Reinigung' : 'Housekeeping', detail:de ? 'Reinigungsaufträge und Rückmeldungen' : 'Cleaning jobs and reports'},
  ]
  return <main lang={lang} className="workspace-chooser workspace-theme">
    <div className="entry-layout">
      <div className="entry-column">
        <header className="entry-header"><WorkspaceBrand/><LanguageToggle/></header>
        <div className="chooser-content">
          <h1>{de ? 'Arbeitsbereich wählen' : 'Choose a workspace'}</h1>
          <nav className="chooser-roles" aria-label={de ? 'Arbeitsbereiche' : 'Workspaces'}>
            {roles.map(item => <Link to={item.to} key={item.to}>
              <span className="chooser-icon"><item.icon size={19}/></span>
              <span><strong>{item.title}</strong><small>{item.detail}</small></span><IconChevron size={17}/>
            </Link>)}
          </nav>
        </div>
        <Link className="entry-return" to="/practice"><IconMic size={16}/>{de ? 'Trainingsanruf starten' : 'Start a practice call'}</Link>
      </div>
      <div className="entry-visual"><EntryPhoto/></div>
    </div>
  </main>
}
