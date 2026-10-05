import { Router } from 'express'
import { body } from 'express-validator'

import { requireActive, requireAuth } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { Answer } from '../models/Answer.js'
import { deleteAnswerCascade } from '../services/contentService.js'
import { recordRevisionForEdit } from '../services/revisionService.js'
import { forbiddenError, notFoundError } from '../utils/AppError.js'
import { LIMITS } from '../utils/constants.js'
import { asyncHandler } from '../utils/helpers.js'
import { serializeAnswer } from '../utils/serializers.js'

const router = Router()

const answerUpdateRules = [
  body('body')
    .optional()
    .trim()
    .isLength({ min: LIMITS.answerBody.min, max: LIMITS.answerBody.max })
    .withMessage(`Please write an answer of at least ${LIMITS.answerBody.min} characters.`),
]

function isOwnerOrAdmin(req, target) {
  return req.auth.user.role === 'admin' || String(target.author) === String(req.auth.user._id)
}

// PATCH /api/answers/:answerId — edit your own answer (or admin).
router.patch(
  '/:answerId',
  requireAuth,
  requireActive,
  validate(answerUpdateRules),
  asyncHandler(async (req, res) => {
    const answer = await Answer.findById(req.params.answerId)
    if (!answer) throw notFoundError('Answer not found.')
    if (!isOwnerOrAdmin(req, answer)) {
      throw forbiddenError('Only the author or an admin can edit this answer.')
    }

    // Used only to detect a real edit; the version row stores the new body, so
    // the newest history entry always matches the live answer.
    const before = { body: answer.body }

    if (req.body.body !== undefined) answer.body = req.body.body
    await answer.save()
    await recordRevisionForEdit({
      contentType: 'answer',
      contentId: answer._id,
      before,
      after: { body: answer.body },
      editor: req.auth.user._id,
    })

    const populated = await answer.populate('author')
    return res.json({ answer: serializeAnswer(populated) })
  }),
)

// DELETE /api/answers/:answerId — delete your own answer (or admin).
router.delete(
  '/:answerId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const answer = await Answer.findById(req.params.answerId).select('author')
    if (!answer) throw notFoundError('Answer not found.')
    if (!isOwnerOrAdmin(req, answer)) {
      throw forbiddenError('Only the author or an admin can delete this answer.')
    }

    await deleteAnswerCascade(req.params.answerId)
    return res.json({ ok: true })
  }),
)

export default router