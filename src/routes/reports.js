import { Router } from 'express'
import { body } from 'express-validator'

import { requireActive, requireAdmin, requireAuth } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { Answer } from '../models/Answer.js'
import { Comment } from '../models/Comment.js'
import { Question } from '../models/Question.js'
import { Report } from '../models/Report.js'
import { notFoundError } from '../utils/AppError.js'
import { asyncHandler } from '../utils/helpers.js'
import { excerpt, serializeReport } from '../utils/serializers.js'

const router = Router()

async function fetchTarget(contentType, contentId) {
  if (contentType === 'question') {
    const question = await Question.findById(contentId).select('title').lean()
    return question ? { title: question.title } : null
  }
  if (contentType === 'answer') {
    const answer = await Answer.findById(contentId).select('body').lean()
    return answer ? { title: excerpt(answer.body, 160) } : null
  }
  if (contentType === 'comment') {
    const comment = await Comment.findById(contentId).select('body').lean()
    return comment ? { title: excerpt(comment.body, 160) } : null
  }
  return null
}

router.post(
  '/',
  requireAuth,
  requireActive,
  validate([
    body('contentType').isIn(['question', 'answer', 'comment']).withMessage('Unknown content type.'),
    body('contentId').notEmpty().withMessage('contentId is required.'),
    body('reason').trim().isLength({ min: 3, max: 100 }).withMessage('Please choose a reason before reporting.'),
    body('details').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }).withMessage('Details must be at most 1000 characters.'),
  ]),
  asyncHandler(async (req, res) => {
    const { contentType, contentId, reason, details } = req.body
    const target = await fetchTarget(contentType, contentId)
    if (!target) throw notFoundError('The reported content does not exist.')

    const report = await Report.create({
      contentType,
      contentId,
      contentSummary: target.title,
      reason,
      details: String(details ?? '').trim(),
      reportedBy: req.auth.user._id,
    })
    const populated = await report.populate('reportedBy')
    return res.status(201).json({ report: serializeReport(populated) })
  }),
)

router.get(
  '/',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const status = req.query.status === 'all' ? undefined : 'open'
    const filter = status ? { status } : {}
    const rows = await Report.find(filter).sort({ createdAt: -1 }).populate('reportedBy')
    return res.json({ reports: rows.map((row) => serializeReport(row)) })
  }),
)

router.post(
  '/:reportId/resolve',
  requireAdmin,
  asyncHandler(async (req, res) => {
    const report = await Report.findById(req.params.reportId).populate('reportedBy')
    if (!report) throw notFoundError('Report not found.')

    if (report.status !== 'resolved') {
      report.status = 'resolved'
      report.resolvedAt = new Date()
      report.resolvedBy = req.auth.user._id
      await report.save()
    }

    return res.json({ report: serializeReport(report) })
  }),
)

export default router