import jwt from 'jsonwebtoken'

import { env } from '../config/env.js'
import { User } from '../models/User.js'
import { TokenBlacklist } from '../models/TokenBlacklist.js'
import { forbiddenError, unauthorizedError } from '../utils/AppError.js'
import { asyncHandler } from '../utils/helpers.js'

function readBearerToken(req) {
  const header = req.get('authorization') ?? ''
  const match = header.match(/^Bearer\s+(.+)$/i)
  const token = match ? match[1].trim() : null
  return token && token.length > 0 ? token : null
}

async function resolvePayload(req) {
  const token = readBearerToken(req)
  if (!token) {
    req.auth = { user: null, token: null }
    return
  }

  try {
    const payload = jwt.verify(token, env.jwt.secret)
    const blacklisted = await TokenBlacklist.exists({ tokenHash: TokenBlacklist.hashToken(token) })
    if (blacklisted) {
      req.auth = { user: null, token }
      return
    }

    const user = await User.findById(payload.sub).lean()
    req.auth = { user, token, payload }
  } catch {
    req.auth = { user: null, token }
  }
}

/**
 * Attaches req.auth without rejecting the request. Useful for routes that
 * personalize responses (e.g. userVote) but are also public.
 */
export const optionalAuth = asyncHandler(async function optionalAuth(req, _res, next) {
  await resolvePayload(req)
  next()
})

/** Requires a valid, non-revoked session and loads the current user. */
export const requireAuth = asyncHandler(async function requireAuth(req, _res, next) {
  await resolvePayload(req)
  if (!req.auth?.user) {
    return next(unauthorizedError())
  }
  next()
})

/** requireAuth + admin role. */
export const requireAdmin = [
  requireAuth,
  function requireAdminRole(req, _res, next) {
    if (req.auth?.user?.role !== 'admin') {
      return next(forbiddenError('Admin access required.'))
    }
    next()
  },
]

/** requireAuth + active (non-suspended) account. */
export const requireActive = [
  requireAuth,
  function requireActiveAccount(req, _res, next) {
    if (req.auth?.user?.isSuspended) {
      return next(forbiddenError('Your account is suspended.'))
    }
    next()
  },
]

export function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      jti: `j-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    },
    env.jwt.secret,
    { expiresIn: env.jwt.expiresIn },
  )
}