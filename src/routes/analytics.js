import { Router } from 'express'
import { query } from 'express-validator'

import { requireAuth } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { buildBadgeProgress, buildOverviewAnalytics, buildUserAnalytics } from '../services/analyticsService.js'
import { asyncHandler, singleValue } from '../utils/helpers.js'

/**
 * Analytics routes.
 *
 * The route handlers stay thin on purpose: all aggregation lives in
 * analyticsService, so the same numbers back these endpoints and anything else
 * that needs them. Every figure is read from MongoDB at request time.
 *
 * Authorisation is enforced here and on the backend only:
 *   - `/me` and `/me/badges` are `requireAuth` and always scoped to
 *     `req.auth.user._id`. There is no user id in the path or query, so a
 *     member cannot ask for somebody else's numbers, whatever they send.
 *   - Admin-wide figures are *not* exposed here. They live behind
 *     `requireAdmin` at `/api/admin/analytics`, which re-reads `role` from the
 *     database on every request. A client-sent `isAdmin` flag is never read.
 */
const router = Router()

const DEFAULT_WINDOW = 30
const MIN_WINDOW = 7
const MAX_WINDOW = 365

const windowValidator = validate([
  query('days')
    .optional()
    .isInt({ min: MIN_WINDOW, max: MAX_WINDOW })
    .withMessage(`days must be between ${MIN_WINDOW} and ${MAX_WINDOW}.`)
    .toInt(),
])

function requestedDays(req) {
  const parsed = Number.parseInt(singleValue(req.query.days) ?? '', 10)
  return Number.isFinite(parsed) && parsed >= MIN_WINDOW && parsed <= MAX_WINDOW ? parsed : DEFAULT_WINDOW
}

/** GET /api/analytics/me — the signed-in member's own activity and progress. */
router.get(
  '/me',
  requireAuth,
  windowValidator,
  asyncHandler(async (req, res) => {
    return res.json(await buildUserAnalytics(req.auth.user._id, { days: requestedDays(req) }))
  }),
)

/** GET /api/analytics/me/badges — badge catalogue with live progress. */
router.get(
  '/me/badges',
  requireAuth,
  asyncHandler(async (req, res) => {
    return res.json(await buildBadgeProgress(req.auth.user._id))
  }),
)

/** GET /api/analytics/overview — public site totals, safe for anonymous callers. */
router.get(
  '/overview',
  windowValidator,
  asyncHandler(async (req, res) => {
    return res.json(await buildOverviewAnalytics({ days: requestedDays(req) }))
  }),
)

/**
 * There is deliberately no admin analytics route in this file.
 *
 * The full admin dataset is served from `/api/admin/analytics` in admin.js
 * behind `requireAdmin`. Duplicating it here would create a second path to the
 * same data with weaker guards, which is exactly the kind of accidental
 * privilege escalation this split is meant to prevent.
 */

export default router
