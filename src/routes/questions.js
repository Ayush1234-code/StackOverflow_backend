import { Router } from 'express'
import { body } from 'express-validator'

import { optionalAuth, requireActive, requireAuth } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { Answer } from '../models/Answer.js'
import { Question } from '../models/Question.js'
import { User } from '../models/User.js'
import { getBookmarkedQuestionIds } from '../services/bookmarkService.js'
import { evaluateBadges } from '../services/badgeService.js'
import { acceptAnswer, deleteQuestionCascade, syncTags } from '../services/contentService.js'
import { notifyAnswerPosted } from '../services/notificationService.js'
import { findRelatedQuestions } from '../services/relatedService.js'
import { recordInitialVersion, recordRevisionForEdit } from '../services/revisionService.js'
import { castVote, getUserVotes } from '../services/voteService.js'
import { badRequestError, forbiddenError, notFoundError } from '../utils/AppError.js'
import { LIMITS, TAG_PATTERN } from '../utils/constants.js'
import { asyncHandler, escapeRegExp, pageMeta, pagination, singleValue, termRegex } from '../utils/helpers.js'
import { serializeAnswer, serializeQuestion } from '../utils/serializers.js'
import { normalizeTags } from '../utils/tags.js'

const router = Router()

const TITLE_RULES = [
  body('title')
    .trim()
    .isLength({ min: LIMITS.questionTitle.min, max: LIMITS.questionTitle.max })
    .withMessage(`Please write a title of at least ${LIMITS.questionTitle.min} characters.`),
  body('body')
    .trim()
    .isLength({ min: LIMITS.questionBody.min, max: LIMITS.questionBody.max })
    .withMessage(`Please describe the problem in at least ${LIMITS.questionBody.min} characters.`),
  body('tags')
    .isArray({ min: LIMITS.tagsPerQuestion.min, max: LIMITS.tagsPerQuestion.max })
    .withMessage('Add 1 to 5 tags.')
    .customSanitizer((tags) => normalizeTags(tags))
    .custom((tags) =>
      Array.isArray(tags) &&
      tags.every(
        (tag) => typeof tag === 'string' && tag.length >= LIMITS.tag.min && tag.length <= LIMITS.tag.max && TAG_PATTERN.test(tag),
      ),
    )
    .withMessage('Use 1-5 valid tags (letters, numbers, -, +, #, .).'),
]

// Same rules but every field is optional, for edits that touch only some fields.
const questionUpdateRules = TITLE_RULES.map((rule) => rule.optional())

const SORT_ORDERS = {
  newest: { createdAt: -1 },
  active: { lastActiveAt: -1, createdAt: -1 },
  unanswered: { createdAt: -1 },
  votes: { voteScore: -1, createdAt: -1 },
  answers: { answerCount: -1, createdAt: -1 },
}

const SORT_KEYS = Object.keys(SORT_ORDERS)

function buildSearchFilter({ q, tag }) {
  const filter = {}
  const or = []
  const term = singleValue(q)
  const tagTerm = singleValue(tag)
  if (term) {
    const trimmed = String(term).trim()
    if (trimmed) {
      or.push({ title: termRegex(trimmed) }, { body: termRegex(trimmed) }, { tags: termRegex(trimmed) })
    }
  }
  if (tagTerm) {
    const trimmedTag = String(tagTerm).trim()
    if (trimmedTag) filter.tags = new RegExp(`^${escapeRegExp(trimmedTag)}$`, 'i')
  }
  if (or.length) filter.$or = or
  return filter
}

router.get(
  '/',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req.query, { defaultLimit: 20, maxLimit: 100 })
    let sortKey = req.query.sort
    if (!SORT_ORDERS[sortKey]) sortKey = 'newest'
    const filter = buildSearchFilter({ q: req.query.q, tag: req.query.tag })

    const term = singleValue(req.query.q)
    if (term) {
      const trimmed = String(term).trim()
      const matchingUsers = trimmed ? await User.find({ name: termRegex(trimmed) }).select('_id').lean() : []
      if (matchingUsers.length) {
        filter.$or = [...(filter.$or ?? []), { author: { $in: matchingUsers.map((u) => u._id) } }]
      }
    }

    const isUnanswered = sortKey === 'unanswered'
    const baseFilter = isUnanswered ? { ...filter, answerCount: 0 } : filter

    const total = await Question.countDocuments(baseFilter)
    const { currentPage, totalPages } = pageMeta(total, page, limit)
    const rows = await Question.find(baseFilter)
      .sort(SORT_ORDERS[sortKey])
      .skip(skip)
      .limit(limit)
      .populate('author')

    const ids = rows.map((row) => row._id)
    const votes = await getUserVotes({ targetType: 'question', ids, userId: req.auth?.user?._id })
    const bookmarks = await getBookmarkedQuestionIds({
      userId: req.auth?.user?._id,
      questionIds: ids,
    })
    const questions = rows.map((row) =>
      serializeQuestion(row, {
        userVote: votes.get(String(row._id)) ?? 0,
        isBookmarked: bookmarks.has(String(row._id)),
      }),
    )

    return res.json({ questions, page: currentPage, pageSize: limit, total, totalPages, sort: sortKey, sorts: SORT_KEYS })
  }),
)

router.get(
  '/:questionId',
  optionalAuth,
  asyncHandler(async (req, res) => {
    // Atomically bumps the counter so concurrent reads cannot lose view counts
    // or trigger full-document validation.
    const question = await Question.findByIdAndUpdate(
      req.params.questionId,
      { $inc: { viewCount: 1 } },
      { new: true },
    ).populate('author')
    if (!question) throw notFoundError('Question not found.')

    const votes = await getUserVotes({
      targetType: 'question',
      ids: [question._id],
      userId: req.auth?.user?._id,
    })
    const bookmarks = await getBookmarkedQuestionIds({
      userId: req.auth?.user?._id,
      questionIds: [question._id],
    })
    return res.json({
      question: serializeQuestion(question, {
        userVote: votes.get(String(question._id)) ?? 0,
        isBookmarked: bookmarks.has(String(question._id)),
      }),
    })
  }),
)

router.post(
  '/',
  requireAuth,
  requireActive,
  validate(TITLE_RULES),
  asyncHandler(async (req, res) => {
    const { title, body: bodyText, tags } = req.body
    const question = await Question.create({
      title,
      body: bodyText,
      tags,
      author: req.auth.user._id,
      lastActiveAt: null,
    })
    await syncTags(tags, 1)
    // Version 1 is the question as first written, so history is never a
    // reconstruction.
    await recordInitialVersion({ contentType: 'question', content: question, editor: req.auth.user._id })
    // Asking a question is the user's first milestone.
    await evaluateBadges(req.auth.user._id)

    const populated = await question.populate('author')
    return res.status(201).json({ question: serializeQuestion(populated) })
  }),
)

router.patch(
  '/:questionId',
  requireAuth,
  requireActive,
  validate(questionUpdateRules),
  asyncHandler(async (req, res) => {
    const question = await Question.findById(req.params.questionId)
    if (!question) throw notFoundError('Question not found.')

    const isOwner = String(question.author) === String(req.auth.user._id)
    const isAdmin = req.auth.user.role === 'admin'
    if (!isOwner && !isAdmin) {
      throw forbiddenError('Only the author or an admin can edit this question.')
    }

    // The pre-edit content is only used to decide whether this really is an
    // edit; the version row written afterwards stores the *new* content, which
    // keeps the newest history row identical to the live document.
    const before = {
      title: question.title,
      body: question.body,
      tags: [...(question.tags ?? [])],
    }

    const { title, body: bodyText, tags } = req.body
    if (title !== undefined) question.title = title
    if (bodyText !== undefined) question.body = bodyText

    if (tags !== undefined) {
      const previousTags = question.tags ?? []
      question.tags = tags
      question.lastActiveAt = new Date()

      const next = new Set(tags)
      const added = tags.filter((tag) => !previousTags.includes(tag))
      const removed = previousTags.filter((tag) => !next.has(tag))
      await syncTags(added, 1)
      await syncTags(removed, -1)
    }

    await question.save()
    await recordRevisionForEdit({
      contentType: 'question',
      contentId: question._id,
      before,
      after: { title: question.title, body: question.body, tags: question.tags },
      editor: req.auth.user._id,
    })
    const populated = await question.populate('author')
    const votes = await getUserVotes({
      targetType: 'question',
      ids: [question._id],
      userId: req.auth.user._id,
    })
    return res.json({ question: serializeQuestion(populated, { userVote: votes.get(String(question._id)) ?? 0 }) })
  }),
)

router.delete(
  '/:questionId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const question = await Question.findById(req.params.questionId).select('author')
    if (!question) throw notFoundError('Question not found.')

    const isOwner = String(question.author) === String(req.auth.user._id)
    const isAdmin = req.auth.user.role === 'admin'
    if (!isOwner && !isAdmin) {
      throw forbiddenError('Only the author or an admin can delete this question.')
    }

    await deleteQuestionCascade(req.params.questionId)
    return res.json({ ok: true })
  }),
)

router.post(
  '/:questionId/vote',
  requireAuth,
  requireActive,
  asyncHandler(async (req, res) => {
    const raw = Number(req.body?.value)
    if (req.body?.value === undefined || ![-1, 0, 1].includes(raw)) {
      throw badRequestError('Vote value must be -1, 0 or 1.')
    }
    const result = await castVote({
      targetType: 'question',
      targetId: req.params.questionId,
      user: req.auth.user._id,
      value: raw,
    })
    const question = await Question.findById(req.params.questionId).populate('author')
    return res.json({
      question: question ? serializeQuestion(question, { userVote: result.userVote }) : null,
      voteCount: result.voteCount,
      userVote: result.userVote,
    })
  }),
)

const answerRules = [
  body('body')
    .trim()
    .isLength({ min: LIMITS.answerBody.min, max: LIMITS.answerBody.max })
    .withMessage(`Please write an answer of at least ${LIMITS.answerBody.min} characters.`),
]

/**
 * Answer ordering options. Every sort keeps the accepted answer pinned to the
 * top: it is the answer the question author endorsed, so burying it under a
 * "newest" or "most voted" ordering would be actively unhelpful.
 */
const ANSWER_SORTS = {
  votes: { isAccepted: -1, voteScore: -1, createdAt: 1 },
  newest: { isAccepted: -1, createdAt: -1 },
  oldest: { isAccepted: -1, createdAt: 1 },
  activity: { isAccepted: -1, updatedAt: -1, createdAt: 1 },
}

router.get(
  '/:questionId/answers',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const question = await Question.exists({ _id: req.params.questionId })
    if (!question) throw notFoundError('Question not found.')

    let sortKey = singleValue(req.query.sort)
    if (!ANSWER_SORTS[sortKey]) sortKey = 'votes'

    const rows = await Answer.find({ question: req.params.questionId })
      .sort(ANSWER_SORTS[sortKey])
      .populate('author')
    const ids = rows.map((row) => row._id)
    const votes = await getUserVotes({ targetType: 'answer', ids, userId: req.auth?.user?._id })
    const answers = rows.map((row) => serializeAnswer(row, { userVote: votes.get(String(row._id)) ?? 0 }))
    return res.json({ answers, sort: sortKey, sorts: Object.keys(ANSWER_SORTS) })
  }),
)

// GET /api/questions/:questionId/related — other questions sharing tags.
router.get(
  '/:questionId/related',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { limit } = pagination(req.query, { defaultLimit: 5, maxLimit: 20 })
    const rows = await findRelatedQuestions({ questionId: req.params.questionId, limit })
    if (rows.length === 0) return res.json({ questions: [] })
    const ids = rows.map((row) => row._id)
    const votes = await getUserVotes({ targetType: 'question', ids, userId: req.auth?.user?._id })
    const bookmarks = await getBookmarkedQuestionIds({ userId: req.auth?.user?._id, questionIds: ids })

    return res.json({
      questions: rows.map((row) =>
        serializeQuestion(row, {
          userVote: votes.get(String(row._id)) ?? 0,
          isBookmarked: bookmarks.has(String(row._id)),
        }),
      ),
    })
  }),
)

router.post(
  '/:questionId/answers',
  requireAuth,
  requireActive,
  validate(answerRules),
  asyncHandler(async (req, res) => {
    // Mirror the comments route: never attach content to content that does
    // not exist. Also guards against casting a malformed id to a 404. The
    // author is needed so the asker can be notified.
    const question = await Question.findById(req.params.questionId).select('_id author').lean()
    if (!question) throw notFoundError('Question not found.')

    const answer = await Answer.create({ question: req.params.questionId, author: req.auth.user._id, body: req.body.body })
    await Question.updateOne({ _id: req.params.questionId }, { $inc: { answerCount: 1 }, $set: { lastActiveAt: new Date() } })

    // Version 1 of the answer, then badges for the answerer and the asker.
    await recordInitialVersion({ contentType: 'answer', content: answer, editor: req.auth.user._id })
    await evaluateBadges(req.auth.user._id)
    await evaluateBadges(question.author)
    // Self-answers are silently skipped inside the notifier.
    await notifyAnswerPosted({ question, answer, actor: req.auth.user._id })

    const populated = await answer.populate('author')
    return res.status(201).json({ answer: serializeAnswer(populated) })
  }),
)

router.post(
  '/:questionId/answers/:answerId/accept',
  requireAuth,
  asyncHandler(async (req, res) => {
    const question = await Question.findById(req.params.questionId).populate('author')
    if (!question) throw notFoundError('Question not found.')
    await acceptAnswer({ question, answerId: req.params.answerId, user: req.auth.user })
    const answer = await Answer.findById(req.params.answerId).populate('author')
    return res.json({ answer: answer ? serializeAnswer(answer) : null, accepted: true })
  }),
)

router.post(
  '/:questionId/answers/:answerId/vote',
  requireAuth,
  requireActive,
  asyncHandler(async (req, res) => {
    const raw = Number(req.body?.value)
    if (req.body?.value === undefined || ![-1, 0, 1].includes(raw)) {
      throw badRequestError('Vote value must be -1, 0 or 1.')
    }
    const { voteCount, userVote } = await castVote({
      targetType: 'answer',
      targetId: req.params.answerId,
      user: req.auth.user._id,
      value: raw,
    })
    const answer = await Answer.findById(req.params.answerId).populate('author')
    return res.json({
      answer: answer ? serializeAnswer(answer, { userVote }) : null,
      voteCount,
      userVote,
    })
  }),
)

export default router
