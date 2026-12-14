import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { FingerprintProvider } from '@fingerprint/react'
import App from './App.jsx'

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <FingerprintProvider
      apiKey={import.meta.env.VITE_FINGERPRINT_PUBLIC_API_KEY}
      region={import.meta.env.VITE_FINGERPRINT_REGION}
    >
      <App />
    </FingerprintProvider>
  </StrictMode>,
)
