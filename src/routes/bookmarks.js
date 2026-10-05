import { Router } from 'express'

import { requireActive, requireAuth } from '../middlewares/auth.js'
import { Question } from '../models/Question.js'
import {
  addBookmark,
  listBookmarkedQuestions,
  removeBookmark,
} from '../services/bookmarkService.js'
import { getUserVotes } from '../services/voteService.js'
import { notFoundError } from '../utils/AppError.js'
import { asyncHandler, pageMeta, pagination } from '../utils/helpers.js'
import { serializeQuestion } from '../utils/serializers.js'

const router = Router()

/** Guards against attaching a bookmark to a question that does not exist. */
async function requireQuestion(questionId) {
  const exists = await Question.exists({ _id: questionId })
  if (!exists) throw notFoundError('Question not found.')
}

// Every route here is about "my" bookmarks, so the viewer is always the owner.
router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req.query, { defaultLimit: 20, maxLimit: 100 })
    const { questions, total } = await listBookmarkedQuestions({
      userId: req.auth.user._id,
      skip,
      limit,
    })

    const ids = questions.map((question) => question._id)
    const votes = await getUserVotes({ targetType: 'question', ids, userId: req.auth.user._id })
    const { currentPage, totalPages } = pageMeta(total, page, limit)

    return res.json({
      questions: questions.map((question) =>
        // Every question in this list is bookmarked by definition, which is
        // what the card needs to render its filled bookmark control.
        serializeQuestion(question, { userVote: votes.get(String(question._id)) ?? 0, isBookmarked: true }),
      ),
      page: currentPage,
      pageSize: limit,
      total,
      totalPages,
    })
  }),
)

// POST /api/bookmarks/:questionId — bookmark (idempotent).
router.post(
  '/:questionId',
  requireAuth,
  requireActive,
  asyncHandler(async (req, res) => {
    await requireQuestion(req.params.questionId)
    const result = await addBookmark({ userId: req.auth.user._id, questionId: req.params.questionId })
    return res.status(201).json(result)
  }),
)

// DELETE /api/bookmarks/:questionId — unbookmark (idempotent).
router.delete(
  '/:questionId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const result = await removeBookmark({ userId: req.auth.user._id, questionId: req.params.questionId })
    return res.json(result)
  }),
)

export default router
