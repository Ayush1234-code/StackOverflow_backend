import { Router } from 'express'
import { param } from 'express-validator'

import { requireAuth } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { Notification } from '../models/Notification.js'
import {
  countUnread,
  listNotifications,
  markAllRead,
  markRead,
} from '../services/notificationService.js'
import { notFoundError } from '../utils/AppError.js'
import { asyncHandler, pageMeta, pagination } from '../utils/helpers.js'

const router = Router()

// Every notification route is about the signed-in user's own inbox, so all of
// them require a session and none of them accept a recipient from the client.

/** GET /api/notifications — the bell's dropdown list, newest first. */
router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req.query, { defaultLimit: 20, maxLimit: 50 })
    const onlyUnread = req.query.unread === '1' || req.query.unread === 'true'

    const { rows, total } = await listNotifications({
      userId: req.auth.user._id,
      page,
      limit,
      skip,
      onlyUnread,
    })
    const { currentPage, totalPages } = pageMeta(total, page, limit)
    const unreadCount = await countUnread(req.auth.user._id)

    return res.json({
      notifications: rows,
      page: currentPage,
      pageSize: limit,
      total,
      totalPages,
      unreadCount,
    })
  }),
)

/** GET /api/notifications/unread-count — cheap poll for the bell badge. */
router.get(
  '/unread-count',
  requireAuth,
  asyncHandler(async (req, res) => {
    const unreadCount = await countUnread(req.auth.user._id)
    return res.json({ unreadCount })
  }),
)

/** POST /api/notifications/:id/read — mark one as read. */
router.post(
  '/:notificationId/read',
  requireAuth,
  validate([param('notificationId').isMongoId().withMessage('Invalid notification id.')]),
  asyncHandler(async (req, res) => {
    const existing = await Notification.exists({
      _id: req.params.notificationId,
      recipient: req.auth.user._id,
    })
    if (!existing) throw notFoundError('Notification not found.')

    // Already read is a successful no-op, so a double-click is harmless.
    const row = await markRead({
      notificationId: req.params.notificationId,
      userId: req.auth.user._id,
    })

    // `markRead` only matches an unread row, so it returns null on a repeat
    // call. Re-read the stored timestamp rather than inventing "now": a second
    // request must not appear to change when the notification was first read.
    const readAt =
      row?.readAt ??
      (await Notification.findById(req.params.notificationId).select('readAt').lean())?.readAt ??
      new Date()

    const unreadCount = await countUnread(req.auth.user._id)
    return res.json({
      ok: true,
      notification: { id: String(req.params.notificationId), readAt: new Date(readAt).toISOString() },
      unreadCount,
    })
  }),
)

/** POST /api/notifications/read-all — clear the bell in one tap. */
router.post(
  '/read-all',
  requireAuth,
  asyncHandler(async (req, res) => {
    const marked = await markAllRead({ userId: req.auth.user._id })
    return res.json({ ok: true, marked, unreadCount: 0 })
  }),
)

export default router
