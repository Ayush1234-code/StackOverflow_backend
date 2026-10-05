import { Router } from 'express'

import { optionalAuth } from '../middlewares/auth.js'
import { Answer } from '../models/Answer.js'
import { Comment } from '../models/Comment.js'
import { Question } from '../models/Question.js'
import { User } from '../models/User.js'
import { Vote } from '../models/Vote.js'
import { questionTagCounts, topQuestionTags } from '../services/tagService.js'
import { asyncHandler } from '../utils/helpers.js'
import { serializeTag, serializeUser } from '../utils/serializers.js'

const router = Router()

/**
 * Top contributors, ranked by answers actually written (accepted answers
 * first as a tie-break). Returns `{ user, answerCount, acceptedCount }` so the
 * UI can render real contribution numbers instead of a reputation guess.
 */
export async function topContributors(limit = 6) {
  const rows = await Answer.aggregate([
    { $group: { _id: '$author', answerCount: { $sum: 1 }, acceptedCount: { $sum: { $cond: ['$isAccepted', 1, 0] } } } },
    { $sort: { answerCount: -1, acceptedCount: -1 } },
    { $limit: limit },
  ])

  if (!rows.length) return []

  const users = await User.find({ _id: { $in: rows.map((row) => row._id) } }).lean()
  const byId = new Map(users.map((user) => [String(user._id), user]))

  return rows.flatMap((row) => {
    const user = byId.get(String(row._id))
    if (!user) return []
    return [{ user: serializeUser(user), answerCount: row.answerCount, acceptedCount: row.acceptedCount }]
  })
}

/**
 * GET /api/stats
 *
 * The single source of truth for the numbers shown in the sidebar, the home
 * page rail and the footer. Every field is aggregated from Mongo, so an empty
 * database honestly reports zeroes instead of placeholder values.
 */
router.get(
  '/',
  optionalAuth,
  asyncHandler(async (_req, res) => {
    const [
      questionCount,
      answerCount,
      commentCount,
      userCount,
      tagCounts,
      voteCount,
      acceptedAnswers,
      answeredQuestions,
      unansweredQuestions,
      acceptedQuestions,
      viewsAgg,
      topTags,
      contributors,
    ] = await Promise.all([
      Question.countDocuments({}),
      Answer.countDocuments({}),
      Comment.countDocuments({}),
      User.countDocuments({}),
      questionTagCounts(),
      Vote.countDocuments({}),
      Answer.countDocuments({ isAccepted: true }),
      Question.countDocuments({ answerCount: { $gt: 0 } }),
      Question.countDocuments({ answerCount: 0 }),
      Question.countDocuments({ acceptedAnswerId: { $ne: null } }),
      Question.aggregate([{ $group: { _id: null, total: { $sum: '$viewCount' } } }]),
      topQuestionTags(8),
      topContributors(6),
    ])

    return res.json({
      counts: {
        questions: questionCount,
        answers: answerCount,
        comments: commentCount,
        users: userCount,
        tags: tagCounts.size,
        votes: voteCount,
      },
      questions: {
        answered: answeredQuestions,
        unanswered: unansweredQuestions,
        accepted: acceptedQuestions,
        totalViews: viewsAgg?.[0]?.total ?? 0,
        answerRate: questionCount ? Math.round((answeredQuestions / questionCount) * 100) : 0,
      },
      answers: { accepted: acceptedAnswers },
      topTags: topTags.map((tag) => serializeTag(tag)),
      topUsers: contributors,
      generatedAt: new Date().toISOString(),
    })
  }),
)

export default router
