import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { App } from './app/App'
import { CrewInstall } from './crew/CrewInstall'
import { I18nProvider } from './app/i18n'
import './styles/tokens.css'
import './styles/base.css'
import './styles/guest.css'
import './styles/capture.css'
import './styles/staff.css'
import './styles/workspace.css'

const root = document.getElementById('root')
if (!root) throw new Error('missing #root')

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <I18nProvider>
        <CrewInstall />
        <App />
      </I18nProvider>
    </BrowserRouter>
  </StrictMode>,
)
