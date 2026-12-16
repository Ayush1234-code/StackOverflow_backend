import { createServer } from 'node:http'

import { createApp } from './app.js'
import { connectDatabase, registerConnectionListeners } from './config/db.js'
import { env } from './config/env.js'

/**
 * `node --watch` (used by `npm run dev`) restarts the process on every file
 * change. The replacement process is spawned immediately, so it can reach
 * listen() while the previous generation is still tearing down and has not yet
 * released the port. The old process would abort with a bare EADDRINUSE
 * stack trace and the dev server would appear to crash at random.
 *
 * Retrying briefly absorbs that race: by the time a handful of attempts have
 * elapsed, the socket is free and the new generation binds successfully. A
 * genuinely occupied port (another app, or a stray server from an earlier run)
 * still fails — it just fails with an explanation instead of a stack trace.
 */
const PORT_RETRY_ATTEMPTS = 20
const PORT_RETRY_DELAY_MS = 250

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function onListening(server) {
  return new Promise((resolve, reject) => {
    const handleError = (error) => {
      server.removeListener('listening', handleListening)
      reject(error)
    }
    const handleListening = () => {
      server.removeListener('error', handleError)
      resolve()
    }
    server.once('error', handleError)
    server.once('listening', handleListening)
    server.listen(env.port)
  })
}

/**
 * Binds the API, creating a fresh server for each attempt. A server whose
 * listen() failed is not guaranteed to be reusable, so we never reuse one.
 */
async function listenWithRetry(app) {
  for (let attempt = 1; attempt <= PORT_RETRY_ATTEMPTS; attempt += 1) {
    const server = createServer(app)
    try {
      await onListening(server)
      return server
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt === PORT_RETRY_ATTEMPTS) throw error
      if (attempt === 1) {
        console.warn(
          `[http] Port ${env.port} is still in use. Waiting for the previous process to exit…`,
        )
      }
      await delay(PORT_RETRY_DELAY_MS)
    }
  }
  throw new Error('Unreachable: listenWithRetry exhausted its attempts without returning.')
}

function explainPortInUse() {
  return [
    '',
    `  Port ${env.port} is already in use, so the API could not start.`,
    '',
    '  This usually means another copy of this backend is already running.',
    '',
    '  Check what is holding the port:',
    `    Get-NetTCPConnection -LocalPort ${env.port} -State Listen`,
    '',
    '  Stop the other process, then start this one:',
    `    Stop-Process -Id <PID> -Force`,
    '',
    '  Or run the backend on a different port by setting PORT before starting:',
    `    $env:PORT=4100; npm run dev`,
    '',
  ].join('\n')
}

async function main() {
  registerConnectionListeners()
  const app = createApp()

  let server
  try {
    server = await listenWithRetry(app)
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      console.error(explainPortInUse())
    } else {
      console.error('[http] Failed to bind:', error)
    }
    process.exit(1)
  }

  console.info(`[http] API listening on http://localhost:${env.port}`)
  if (env.corsOrigins.length) {
    console.info(`[http] CORS allowlist: ${env.corsOrigins.join(', ')}`)
  }

  let shuttingDown = false

  async function connectDatabaseWithRetry() {
    let attempt = 0
    while (!shuttingDown) {
      try {
        await connectDatabase(env.mongodbUri)
        return
      } catch (error) {
        attempt += 1
        console.error(
          `[db] Initial connection attempt ${attempt} failed: ${error.message}. Retrying in 5 seconds.`,
        )
        await delay(5000)
      }
    }
  }

  void connectDatabaseWithRetry()

  function shutdown(signal) {
    if (shuttingDown) return
    shuttingDown = true
    console.info(`[http] ${signal} received: shutting down gracefully.`)

    const hardTimeout = setTimeout(() => {
      console.error('[http] Graceful shutdown timed out, forcing exit.')
      process.exit(1)
    }, 10_000)
    hardTimeout.unref()

    server.close(async () => {
      try {
        const { disconnectDatabase } = await import('./config/db.js')
        await disconnectDatabase()
      } catch {
        // Best-effort cleanup.
      }
      clearTimeout(hardTimeout)
      process.exit(0)
    })

    // Keep-alive sockets otherwise hold the listener open past the timeout and
    // the next watch generation loses the race for the port.
    server.closeIdleConnections?.()
  }

  process.once('SIGTERM', () => shutdown('SIGTERM'))
  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGHUP', () => shutdown('SIGHUP'))
}

main().catch((error) => {
  console.error('[http] Failed to start:', error)
  process.exit(1)
})
