import cors from 'cors'
import express from 'express'
import { verifyEvent } from './fingerprint.js'

const app = express()
const port = process.env.PORT || 3001

app.use(cors())
app.use(express.json())

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' })
})

app.post('/api/verify', async (req, res) => {
  const check = await verifyEvent(req.body?.event_id)
  if (!check.ok) return res.status(403).json({ error: 'blocked', reason: check.reason })
  res.json({ verified: true, visitor_id: check.visitor_id })
})

app.listen(port, () => {
  console.log(`api listening on http://localhost:${port}`)
})
