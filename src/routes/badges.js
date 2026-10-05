import { Router } from 'express'

import { optionalAuth } from '../middlewares/auth.js'
import { listBadgesForUser } from '../services/badgeService.js'
import { asyncHandler, toIso } from '../utils/helpers.js'

const router = Router()

/**
 * GET /api/badges — the public badge catalogue with earned state for the
 * signed-in viewer. Unauthenticated callers still get the full catalogue with
 * every badge marked unearned, which is what a logged-out profile page needs.
 */
router.get(
  '/',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const userId = req.auth?.user?._id ?? null
    const badges = await listBadgesForUser(userId)
    return res.json({
      badges: badges.map((badge) => ({
        ...badge,
        earned: Boolean(userId && badge.earned),
        earnedAt: badge.earnedAt ? toIso(badge.earnedAt) : null,
      })),
    })
  }),
)

export default router
