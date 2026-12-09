import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { SessionProvider } from './hooks/useSession'
// Source Serif 4 for quotes from papers: Latin + Latin Extended only, so
// Spanish and Romanian diacritics render without shipping every script.
import '@fontsource/source-serif-4/latin-400.css'
import '@fontsource/source-serif-4/latin-ext-400.css'
import '@fontsource/source-serif-4/latin-600.css'
import '@fontsource/source-serif-4/latin-ext-600.css'
import './index.css'
import App from './App.tsx'

// Apply theme before React renders to prevent flash of wrong theme
const stored = localStorage.getItem('research-journal-theme') || 'system';
const resolved = stored === 'system'
  ? (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
  : stored;
document.documentElement.setAttribute('data-theme', resolved);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SessionProvider>
      <App />
    </SessionProvider>
  </StrictMode>,
)
