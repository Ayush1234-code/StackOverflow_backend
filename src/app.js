import cors from 'cors'
import express from 'express'
import helmet from 'helmet'

import { env } from './config/env.js'
import { isDatabaseConnected } from './config/db.js'
import { apiLimiter, authLimiter } from './middlewares/rateLimiters.js'
import { errorHandler, notFoundHandler } from './middlewares/errorHandlers.js'
import adminRoutes from './routes/admin.js'
import analyticsRoutes from './routes/analytics.js'
import answersRoutes from './routes/answers.js'
import authRoutes from './routes/auth.js'
import badgesRoutes from './routes/badges.js'
import bookmarksRoutes from './routes/bookmarks.js'
import commentsRoutes from './routes/comments.js'
import healthRoutes from './routes/health.js'
import notificationsRoutes from './routes/notifications.js'
import questionsRoutes from './routes/questions.js'
import reportsRoutes from './routes/reports.js'
import revisionsRoutes from './routes/revisions.js'
import searchRoutes from './routes/search.js'
import statsRoutes from './routes/stats.js'
import tagsRoutes from './routes/tags.js'
import usersRoutes from './routes/users.js'

export function createApp() {
  const app = express()

  app.disable('x-powered-by')

  if (env.isProduction) {
    app.set('trust proxy', env.trustProxy)
  }

  app.use(helmet())

  const allowedOrigins = new Set(env.corsOrigins)
  app.use(
    cors({
      origin(origin, callback) {
        // Requests without an Origin header (curl, tests, same-origin) pass.
        if (!origin || allowedOrigins.has(origin)) return callback(null, true)
        // Not in the allowlist: send no CORS headers so the browser rejects
        // the response (and returns null). Cross-origin request is blocked.
        return callback(null, false)
      },
      credentials: false,
      methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    }),
  )

  app.use(express.json({ limit: '1mb' }))
  app.use(express.urlencoded({ extended: false }))

  // Keep the API process reachable while MongoDB is reconnecting. Health stays
  // observable, and data routes fail explicitly instead of buffering queries
  // until the frontend proxy drops the connection.
  app.use('/api', (req, res, next) => {
    if (req.path === '/health' || isDatabaseConnected()) return next()
    return res.status(503).json({ message: 'The API is online, but its database is unavailable.' })
  })

  app.use('/api', apiLimiter)
  app.use('/api/auth', authLimiter)

  app.use('/api/auth', authRoutes)
  app.use('/api/users', usersRoutes)
  app.use('/api/questions', questionsRoutes)
  app.use('/api/answers', answersRoutes)
  app.use('/api/bookmarks', bookmarksRoutes)
  app.use('/api/comments', commentsRoutes)
  app.use('/api/notifications', notificationsRoutes)
  app.use('/api/reports', reportsRoutes)
  app.use('/api/tags', tagsRoutes)
  app.use('/api/badges', badgesRoutes)
  app.use('/api/search', searchRoutes)
  app.use('/api/stats', statsRoutes)
  app.use('/api/analytics', analyticsRoutes)
  app.use('/api/admin', adminRoutes)
  app.use('/api', healthRoutes)
  // Mounted last so its `/:contentId` style paths cannot shadow the routers
  // above; it only ever matches /questions/:id/history and /answers/:id/history.
  app.use('/api', revisionsRoutes)

  app.use(notFoundHandler)
  app.use(errorHandler)

  return app
}
