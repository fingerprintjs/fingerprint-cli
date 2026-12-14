import { useVisitorData } from '@fingerprint/react'

function App() {
  // immediate: false → identify only when getData() is called (each call is a billable event)
  const { getData, isLoading } = useVisitorData({ immediate: false })

  async function handleIdentify() {
    try {
      const { visitor_id, event_id } = await getData()
      console.log('visitor_id:', visitor_id, 'event_id:', event_id)

      const response = await fetch('http://localhost:3001/api/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event_id }),
      })
      console.log('server verification:', await response.json())
    } catch (error) {
      console.warn('Fingerprint failed:', error)
    }
  }

  return (
    <main style={{ fontFamily: 'system-ui', padding: '2rem' }}>
      <h1>react-express / web</h1>
      <p>Bare React frontend for get-started and enhancement skill testing.</p>
      <button onClick={handleIdentify} disabled={isLoading}>
        Identify this browser
      </button>
    </main>
  )
}

export default App
