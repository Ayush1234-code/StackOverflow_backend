import { Router } from 'express'

import { isDatabaseConnected, getDbName } from '../config/db.js'

const router = Router()

router.get('/health', (_req, res) => {
  const connected = isDatabaseConnected()
  res.status(connected ? 200 : 503).json({
    status: connected ? 'ok' : 'degraded',
    database: connected ? getDbName() : 'disconnected',
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  })
})

export default router