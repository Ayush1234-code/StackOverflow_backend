import rateLimit from 'express-rate-limit'

import { env } from '../config/env.js'

const hitError = {
  message: 'Too many requests. Please slow down and try again shortly.',
}

/**
 * Applies to every /api request. A hard cap that guards the whole API from
 * accidental bursts while the auth limiter below stays tight.
 */
export const apiLimiter = rateLimit({
  windowMs: env.rateLimit.windowMs,
  limit: env.rateLimit.max,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) =>
    res.status(429).json(hitError),
})

/** Tight limiter for credential-based endpoints (login / register / logout). */
export const authLimiter = rateLimit({
  windowMs: env.rateLimit.windowMs,
  limit: env.rateLimit.authMax,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) =>
    res.status(429).json({
      message: 'Too many attempts. Wait a bit before trying again.',
    }),
})