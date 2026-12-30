import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles/ui.css'
import './styles/auth.css'
import './styles/home.css'
import './styles/chat.css'
import './styles/settings.css'
import './styles/goals.css'
import './styles/habits.css'
import App from './App.jsx'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// The service worker shows reminders (public/sw.js). Registered on every visit so it stays up to date; browsers only
// allow it on https and localhost, and it's harmless where reminders are off.
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL }).catch(() => {});
  });
}
