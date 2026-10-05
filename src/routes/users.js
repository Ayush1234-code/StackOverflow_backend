import { Router } from 'express'
import { body } from 'express-validator'

import { optionalAuth, requireActive, requireAdmin, requireAuth } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { Answer } from '../models/Answer.js'
import { Question } from '../models/Question.js'
import { User } from '../models/User.js'
import { listEarnedBadges } from '../services/badgeService.js'
import { countUnread } from '../services/notificationService.js'
import { listReputationEvents } from '../services/reputationService.js'
import { getUserVotes } from '../services/voteService.js'
import { forbiddenError, notFoundError } from '../utils/AppError.js'
import { LIMITS } from '../utils/constants.js'
import { asyncHandler, pageMeta, pagination, singleValue, termRegex, toIso } from '../utils/helpers.js'
import { serializeAnswer, serializeQuestion, serializeUser } from '../utils/serializers.js'

const router = Router()

/**
 * Resolves question/answer counts for a set of users in two aggregate queries
 * instead of two count queries per user.
 */
async function activityCounts(userIds) {
  const ids = userIds.map((id) => String(id))
  if (!ids.length) return { questions: new Map(), answers: new Map() }

  const [questionRows, answerRows] = await Promise.all([
    Question.aggregate([
      { $match: { author: { $in: userIds } } },
      { $group: { _id: '$author', count: { $sum: 1 } } },
    ]),
    Answer.aggregate([
      { $match: { author: { $in: userIds } } },
      { $group: { _id: '$author', count: { $sum: 1 } } },
    ]),
  ])

  return {
    questions: new Map(questionRows.map((row) => [String(row._id), row.count])),
    answers: new Map(answerRows.map((row) => [String(row._id), row.count])),
  }
}

function attachActivity(users, counts, options = {}) {
  return users.map((user) => ({
    ...serializeUser(user, options),
    questionCount: counts.questions.get(String(user._id ?? user.id)) ?? 0,
    answerCount: counts.answers.get(String(user._id ?? user.id)) ?? 0,
    isSuspended: Boolean(user.isSuspended),
  }))
}

async function withActivity(user, options = {}) {
  const counts = await activityCounts([user._id])
  return attachActivity([user], counts, options)[0]
}

// Matches the User schema index.
const SORT_ORDERS = {
  reputation: { reputation: -1, createdAt: -1 },
  newest: { createdAt: -1 },
  name: { name: 1 },
  questions: { questionCount: -1, reputation: -1 },
  answers: { answerCount: -1, reputation: -1 },
}

/** Sorts that need aggregated counters, so they cannot use a plain index. */
const AGGREGATED_SORTS = new Set(['questions', 'answers'])

/**
 * GET /api/users
 *
 * Real search (?q=), sorting (?sort=) and pagination. The email field is only
 * searchable for admins so the member directory cannot be used to enumerate
 * registered addresses.
 */
router.get(
  '/',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req.query, { defaultLimit: 24, maxLimit: 100 })
    const sortKey = SORT_ORDERS[req.query.sort] ? req.query.sort : 'reputation'
    const isAdmin = req.auth?.user?.role === 'admin'

    const term = String(singleValue(req.query.q) ?? '').trim()
    const or = term
      ? [{ name: termRegex(term) }, { username: termRegex(term) }, { location: termRegex(term) }]
      : []
    if (term && isAdmin) or.push({ email: termRegex(term) })

    const filter = or.length ? { $or: or } : {}
    const total = await User.countDocuments(filter)
    const { currentPage, totalPages } = pageMeta(total, page, limit)

    let users
    if (AGGREGATED_SORTS.has(sortKey)) {
      const [questionRows, answerRows] = await Promise.all([
        Question.aggregate([{ $group: { _id: '$author', questionCount: { $sum: 1 } } }]),
        Answer.aggregate([{ $group: { _id: '$author', answerCount: { $sum: 1 } } }]),
      ])
      const questionTotals = new Map(questionRows.map((row) => [String(row._id), row.questionCount]))
      const answerTotals = new Map(answerRows.map((row) => [String(row._id), row.answerCount]))

      const enriched = await User.find(filter)
        .then((rows) =>
          rows.map((user) => ({
            user,
            questionCount: questionTotals.get(String(user._id)) ?? 0,
            answerCount: answerTotals.get(String(user._id)) ?? 0,
          })),
        )
        .then((rows) =>
          [...rows].sort((a, b) => {
            const key = sortKey
            if (b[key] !== a[key]) return b[key] - a[key]
            if (b.user.reputation !== a.user.reputation) return b.user.reputation - a.user.reputation
            return b.user.createdAt - a.user.createdAt
          }),
        )

      users = enriched.slice(skip, skip + limit).map((entry) => entry.user)
    } else {
      users = await User.find(filter).sort(SORT_ORDERS[sortKey]).skip(skip).limit(limit)
    }

    const counts = await activityCounts(users.map((user) => user._id))

    return res.json({
      users: attachActivity(users, counts, { includeEmail: req.auth?.user?.role === 'admin' }),
      page: currentPage,
      pageSize: limit,
      total,
      totalPages,
      sort: sortKey,
      query: term,
    })
  }),
)

// GET /users/me must be registered before /:userId or Express would
// treat "me" as a user id and try (and fail) to resolve it.
router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.auth.user._id)
    if (!user) throw notFoundError('User not found.')
    const [badges, unreadCount] = await Promise.all([
      listEarnedBadges(user._id),
      countUnread(user._id),
    ])
    return res.json({
      user: await withActivity(user, { includeEmail: true }),
      badges,
      unreadCount,
    })
  }),
)

/**
 * GET /users/me/reputation — the append-only reputation ledger.
 *
 * This is why reputation cannot be forged: every point the UI shows has a row
 * here recording what caused it, when, and by whom.
 */
router.get(
  '/me/reputation',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req.query, { defaultLimit: 20, maxLimit: 50 })
    const { rows, total } = await listReputationEvents({
      userId: req.auth.user._id,
      page,
      limit,
      skip,
    })
    const { currentPage, totalPages } = pageMeta(total, page, limit)

    return res.json({
      events: rows.map((row) => ({
        id: String(row._id),
        delta: row.delta,
        reason: row.reason,
        reputationBefore: row.reputationBefore,
        reputationAfter: row.reputationAfter,
        targetType: row.targetType,
        targetId: row.targetId ? String(row.targetId) : null,
        actor: row.actor ? { id: String(row.actor._id ?? row.actor), name: row.actor.name } : null,
        createdAt: toIso(row.createdAt),
      })),
      page: currentPage,
      pageSize: limit,
      total,
      totalPages,
    })
  }),
)

/** GET /users/:userId/badges — earned badges with their earned dates. */
router.get(
  '/:userId/badges',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.userId)
    if (!user) throw notFoundError('User not found.')
    const badges = await listEarnedBadges(user._id)
    return res.json({ badges })
  }),
)

router.get(
  '/:userId',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.userId)
    if (!user) throw notFoundError('User not found.')

    const [questions, answers, acceptedQuestionRows, questionVotes, answerVotes] =
      await Promise.all([
        Question.find({ author: user._id }).sort({ createdAt: -1 }).populate('author'),
        Answer.find({ author: user._id }).sort({ createdAt: -1 }).populate('author').populate('question'),
        Question.countDocuments({ author: user._id, acceptedAnswerId: { $ne: null } }),
        Question.aggregate([
          { $match: { author: user._id } },
          { $group: { _id: null, total: { $sum: '$voteScore' } } },
        ]),
        Answer.aggregate([
          { $match: { author: user._id } },
          { $group: { _id: null, total: { $sum: '$voteScore' } } },
        ]),
      ])

    const acceptedAnswers = answers.filter((answer) => answer.isAccepted).length
    const acceptedQuestions = acceptedQuestionRows

    // The viewer's own vote state, so a question list on a profile renders the
    // same upvoted/downed treatment as everywhere else. Previously this was
    // hardcoded to 0, which made every question on a profile look unvoted.
    const viewerId = req.auth?.user?._id

    // Badges for the profile page, straight from the earned-badge rows.
    const [badges, unreadCount] = await Promise.all([
      listEarnedBadges(user._id),
      countUnread(viewerId),
    ])

    const [questionVoteMap, answerVoteMap] = await Promise.all([
      getUserVotes({
        targetType: 'question',
        ids: questions.map((question) => question._id),
        userId: viewerId,
      }),
      getUserVotes({
        targetType: 'answer',
        ids: answers.map((answer) => answer._id),
        userId: viewerId,
      }),
    ])

    const votesReceived =
      (questionVotes[0]?.total ?? 0) + (answerVotes[0]?.total ?? 0)

    const userBody = await withActivity(user)
    return res.json({
      user: { ...userBody, acceptedAnswers, acceptedQuestions, votesReceived },
      badges,
      questions: questions.map((question) =>
        serializeQuestion(question, {
          userVote: questionVoteMap.get(String(question._id)) ?? 0,
        }),
      ),
      answers: answers.map((answer) => {
        const serialized = serializeAnswer(answer, {
          userVote: answerVoteMap.get(String(answer._id)) ?? 0,
        })
        const parent = answer.question
        return {
          ...serialized,
          question: parent ? serializeQuestion(parent) : null,
        }
      }),
      totals: {
        questions: userBody.questionCount,
        answers: userBody.answerCount,
        acceptedAnswers,
        acceptedQuestions,
        votesReceived,
      },
      unreadCount,
    })
  }),
)

const profileRules = [
  body('name').optional().trim().isLength({ min: LIMITS.userName.min, max: LIMITS.userName.max }).withMessage('Name must be between 2 and 60 characters.'),
  body('bio').optional({ nullable: true }).isString().trim().isLength({ max: LIMITS.userBio.max }).withMessage('Bio must be at most 500 characters.'),
  body('location').optional({ nullable: true }).isString().trim().isLength({ max: LIMITS.userLocation.max }).withMessage('Location must be at most 80 characters.'),
  body('website').optional({ nullable: true }).isString().trim().isLength({ max: LIMITS.userWebsite.max }).withMessage('Website must be at most 200 characters.')
    .isURL({ require_protocol: true, protocols: ['http', 'https'], require_tld: false }).withMessage('Please provide a valid http(s) URL.')
    .customSanitizer((value) => {
      const trimmed = String(value ?? '').trim()
      if (!trimmed) return null
      return trimmed
    }),
]

// PATCH /users/me
router.patch(
  '/me',
  requireAuth,
  requireActive,
  validate(profileRules),
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.auth.user._id)
    if (!user) throw notFoundError('User not found.')

    // Only these four fields are assignable. `reputation`, `role` and
    // `isSuspended` are deliberately not read from the request body: the
    // allow-list is what guarantees a user cannot award themselves reputation
    // (or promote themselves) by crafting a PATCH, no matter what they send.
    const { name, bio, location, website } = req.body
    if (name !== undefined) user.name = name
    if (bio !== undefined) user.bio = String(bio ?? '').trim()
    if (location !== undefined) user.location = String(location ?? '').trim() || null
    if (website !== undefined) user.website = String(website ?? '').trim() || null

    await user.save()
    return res.json({ user: await withActivity(user) })
  }),
)

// PATCH /users/:userId/status — admin only
router.patch(
  '/:userId/status',
  requireAdmin,
  validate([
    body('suspended').isBoolean({ strict: true }).withMessage('suspended must be a boolean.'),
  ]),
  asyncHandler(async (req, res) => {
    const target = await User.findById(req.params.userId)
    if (!target) throw notFoundError('User not found.')
    if (target.role === 'admin') {
      throw forbiddenError('Admins cannot be suspended.')
    }

    target.isSuspended = Boolean(req.body.suspended)
    await target.save()
    return res.json({ ok: true, user: await withActivity(target) })
  }),
)

export default router
