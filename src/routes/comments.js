import { Router } from 'express'
import { body } from 'express-validator'

import { requireActive, requireAuth } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { Answer } from '../models/Answer.js'
import { Comment } from '../models/Comment.js'
import { Question } from '../models/Question.js'
import { Report } from '../models/Report.js'
import { notifyCommentPosted } from '../services/notificationService.js'
import { forbiddenError, notFoundError } from '../utils/AppError.js'
import { asyncHandler } from '../utils/helpers.js'
import { serializeComment } from '../utils/serializers.js'

const router = Router()

// Strict boolean coercion guards against ?questionId[]=x, ?questionId=1&questionId=2.
function singleId(value) {
  return Array.isArray(value) ? value[0] : value
}

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const questionId = singleId(req.query.questionId)
    const answerId = singleId(req.query.answerId)

    const filter = {}
    if (questionId) filter.question = questionId
    if (answerId) filter.answer = answerId

    if (!filter.question) {
      throw notFoundError('Please provide a questionId to list comments.')
    }

    const rows = await Comment.find(filter).sort({ createdAt: 1 }).populate('author')
    return res.json({ comments: rows.map((row) => serializeComment(row)) })
  }),
)

/**
 * Verify the target exists and is correct before allowing a comment, returning
 * the author of whichever content is being commented on so the notifier needs
 * no second query.
 */
async function resolveTarget({ questionId, answerId }) {
  const question = await Question.findById(questionId).select('_id author').lean()
  if (!question) throw notFoundError('Question not found.')

  let answer = null
  if (answerId) {
    answer = await Answer.findOne({ _id: answerId, question: questionId }).select('_id author').lean()
    if (!answer) throw notFoundError('Answer not found on this question.')
  }
  return { question, answer }
}

/**
 * Notifies whoever owns the commented-on content. Deliberately best-effort: the
 * comment is saved first and must succeed even if the notification cannot be
 * written, so a transient problem never costs someone their comment.
 */
async function notifyCommentTarget({ question, answer, comment, actor }) {
  try {
    await notifyCommentPosted({ question, answer, comment, actor })
  } catch (error) {
    console.error('[comments] Failed to record a comment notification:', error)
  }
}

router.post(
  '/',
  requireAuth,
  requireActive,
  validate([
    body('questionId').notEmpty().withMessage('questionId is required.'),
    body('body').trim().isLength({ min: 2, max: 600 }).withMessage('Comment must be at least 2 characters.'),
  ]),
  asyncHandler(async (req, res) => {
    const { question, answer } = await resolveTarget(req.body)
    const comment = await Comment.create({
      question: question._id,
      answer: answer?._id ?? null,
      author: req.auth.user._id,
      body: req.body.body,
    })
    await Question.updateOne({ _id: question._id }, { $set: { lastActiveAt: new Date() } })
    // resolveTarget already loaded the author, so notifying costs no query.
    await notifyCommentTarget({ question, answer, comment, actor: req.auth.user._id })

    const populated = await comment.populate('author')
    return res.status(201).json({ comment: serializeComment(populated) })
  }),
)

function isOwnerOrAdmin(req, comment) {
  return req.auth.user.role === 'admin' || String(comment.author) === String(req.auth.user._id)
}

// PATCH /api/comments/:commentId — edit your own comment (or admin).
router.patch(
  '/:commentId',
  requireAuth,
  requireActive,
  validate([
    body('body')
      .optional()
      .trim()
      .isLength({ min: 2, max: 600 })
      .withMessage('Comment must be at least 2 characters.'),
  ]),
  asyncHandler(async (req, res) => {
    const comment = await Comment.findById(req.params.commentId)
    if (!comment) throw notFoundError('Comment not found.')
    if (!isOwnerOrAdmin(req, comment)) {
      throw forbiddenError('Only the author or an admin can edit this comment.')
    }

    if (req.body.body !== undefined) comment.body = req.body.body
    await comment.save()
    const populated = await comment.populate('author')
    return res.json({ comment: serializeComment(populated) })
  }),
)

// DELETE /api/comments/:commentId — delete your own comment (or admin).
router.delete(
  '/:commentId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const comment = await Comment.findById(req.params.commentId).select('author')
    if (!comment) throw notFoundError('Comment not found.')
    if (!isOwnerOrAdmin(req, comment)) {
      throw forbiddenError('Only the author or an admin can delete this comment.')
    }

    await Comment.deleteOne({ _id: comment._id })
    await Report.deleteMany({ contentType: 'comment', contentId: comment._id })
    return res.json({ ok: true })
  }),
)

export default router