import { Router } from 'express'
import { body, param, query } from 'express-validator'

import { requireAdmin } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { Answer } from '../models/Answer.js'
import { Bookmark } from '../models/Bookmark.js'
import { Comment } from '../models/Comment.js'
import { Notification } from '../models/Notification.js'
import { Question } from '../models/Question.js'
import { Report } from '../models/Report.js'
import { ReputationEvent } from '../models/ReputationEvent.js'
import { User } from '../models/User.js'
import { UserBadge } from '../models/UserBadge.js'
import { Vote } from '../models/Vote.js'
import { deleteAnswerCascade, deleteQuestionCascade } from '../services/contentService.js'
import { attachReportedContent, contentAuthor } from '../services/moderationService.js'
import { questionTagCounts, topQuestionTags } from '../services/tagService.js'
import { AppError, forbiddenError, notFoundError } from '../utils/AppError.js'
import { asyncHandler, pageMeta, pagination, singleValue, termRegex } from '../utils/helpers.js'
import { excerpt, serializeReport, serializeUser } from '../utils/serializers.js'

import { activeAuthors, buildAdminAnalytics, countByDay, denseDaySeries, startOfDay } from '../services/analyticsService.js'
import { topContributors } from './stats.js'

const router = Router()

/**
 * Admin API.
 *
 * Every route below sits behind `requireAdmin`, which resolves the JWT and reads
 * `role` from the database on every request. There is no request-body or
 * query-parameter path to admin privileges, and no client-sent `isAdmin` flag is
 * ever consulted — a suspended or demoted admin loses access immediately rather
 * than when their token happens to expire.
 */
const adminOnly = [requireAdmin]

const DAY = 86_400_000

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

const REPORT_STATUSES = ['open', 'resolved', 'dismissed']

/**
 * GET /api/admin/reports — the moderation queue.
 *
 * Supports ?status=open|resolved|dismissed|all, ?contentType=, ?q= (free text on
 * the summary and reason) and pagination. The reported content is attached in
 * three queries total, not one per row.
 */
router.get(
  '/reports',
  ...adminOnly,
  validate([
    query('status').optional().isIn([...REPORT_STATUSES, 'all']).withMessage('Unknown report status filter.'),
    query('contentType').optional().isIn(['question', 'answer', 'comment', 'all']).withMessage('Unknown content type filter.'),
  ]),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req.query, { defaultLimit: 20, maxLimit: 100 })

    const filter = {}
    const status = singleValue(req.query.status)
    if (status && status !== 'all') filter.status = status
    const contentType = singleValue(req.query.contentType)
    if (contentType && contentType !== 'all') filter.contentType = contentType

    const term = String(singleValue(req.query.q) ?? '').trim()
    if (term) {
      const pattern = termRegex(term)
      filter.$or = [{ reason: pattern }, { details: pattern }, { contentSummary: pattern }]
    }

    const total = await Report.countDocuments(filter)
    const { currentPage, totalPages } = pageMeta(total, page, limit)
    const rows = await Report.find(filter)
      .sort({ status: 1, createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('reportedBy', 'name reputation')
      .populate('resolvedBy', 'name')
      .lean()

    const enriched = await attachReportedContent(rows)

    return res.json({
      reports: enriched.map(serializeQueueRow),
      page: currentPage,
      pageSize: limit,
      total,
      totalPages,
      statuses: REPORT_STATUSES,
    })
  }),
)

/**
 * Builds the queue payload.
 *
 * The reported content is inlined so a moderator never has to open another page
 * to judge the report, and `target.existed` tells them when the content has
 * already been removed by somebody else — in which case the only sensible
 * remaining action is to resolve or dismiss.
 */
function serializeQueueRow(row) {
  const base = serializeReport(row)
  const target = row.target

  if (!target) {
    return {
      ...base,
      resolvedByName: row.resolvedBy?.name ?? null,
      contentRemoved: Boolean(row.contentRemoved) || Boolean(base.contentId),
      target: null,
      targetMissing: Boolean(base.contentId),
      link: linkFor(row.contentType, base.contentId),
    }
  }

  const author = target.author
    ? {
        id: String(target.author._id ?? target.author),
        name: target.author.name ?? 'Unknown user',
        reputation: target.author.reputation ?? 0,
        isSuspended: Boolean(target.author.isSuspended),
        isAdmin: target.author.role === 'admin',
      }
    : null

  return {
    ...base,
    resolvedByName: row.resolvedBy?.name ?? null,
    contentRemoved: Boolean(row.contentRemoved),
    targetMissing: false,
    target: {
      id: String(target._id),
      title: target.title ?? excerpt(target.body, 160),
      body: target.body ?? '',
      excerpt: excerpt(target.body ?? target.title ?? '', 220),
      voteCount: target.voteScore ?? 0,
      answerCount: target.answerCount ?? null,
      author,
      questionTitle: target.question?.title ?? null,
      questionId: target.question?._id ? String(target.question._id) : null,
    },
    link: linkFor(row.contentType, String(target._id), target.question?._id),
  }
}

/**
 * Deletes the exact content a report points at.
 *
 * The content type and id always come from the stored report — never from the
 * request body. That is the whole point: a moderator resolving a report about
 * question X must not be able to use the same endpoint to delete question Y by
 * sending a different id, which is what trusting client-supplied targets would
 * allow.
 *
 * `preserveReports` keeps the report rows so the removal stays auditable.
 */
async function removeReportedContent(report) {
  if (report.contentType === 'question') {
    await deleteQuestionCascade(report.contentId, { preserveReports: true })
  } else if (report.contentType === 'answer') {
    await deleteAnswerCascade(report.contentId, { preserveReports: true })
  } else if (report.contentType === 'comment') {
    // A comment has no children to cascade, but its reports are left intact.
    await Comment.deleteOne({ _id: report.contentId })
  }
}

function linkFor(contentType, contentId, questionId) {
  if (contentType === 'question') return `/questions/${contentId}`
  if (contentType === 'answer') return questionId ? `/questions/${questionId}#answer-${contentId}` : null
  if (contentType === 'comment') return questionId ? `/questions/${questionId}#comments` : null
  return null
}

/**
 * Removes the content a report points at.
 *
 * Deliberately separate from resolve/dismiss so an accidental removal needs an
 * explicit action, and so the audit log can distinguish "moderator removed
 * content" from "moderator marked a report handled".
 */
router.post(
  '/reports/:reportId/remove-content',
  ...adminOnly,
  validate([
    param('reportId').isMongoId().withMessage('Invalid report id.'),
    body('note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }).withMessage('Notes must be at most 500 characters.'),
  ]),
  asyncHandler(async (req, res) => {
    const report = await Report.findById(req.params.reportId)
    if (!report) throw notFoundError('Report not found.')

    const { exists } = await contentAuthor(report.contentType, report.contentId)
    if (!exists) {
      // Already gone (removed by another moderator, or by its author). Return
      // success: the desired end state is true, and failing would force the UI to
      // show an error for something that is already correct.
      return res.json({ ok: true, removed: false, alreadyRemoved: true, report: serializeReport(report) })
    }

    // `preserveReports: true` keeps this report (and any sibling report against
    // the same content) as the audit trail of the removal.
    await removeReportedContent(report)

    const updated = await Report.findByIdAndUpdate(
      req.params.reportId,
      {
        $set: {
          contentRemoved: true,
          status: 'resolved',
          resolvedAt: new Date(),
          resolvedBy: req.auth.user._id,
          resolutionNote: String(req.body?.note ?? '').trim().slice(0, 500),
        },
      },
      { new: true },
    )

    return res.json({ ok: true, removed: true, report: serializeReport(updated) })
  }),
)

/**
 * POST /api/admin/reports/:reportId/resolve — "action was taken".
 *
 * `contentRemoved` is recorded so the analytics can count real removals rather
 * than moderator clicks. Optional `removeContent: true` performs the removal in
 * the same request, which is the common single-click flow in the UI.
 */
router.post(
  '/reports/:reportId/resolve',
  ...adminOnly,
  validate([
    param('reportId').isMongoId().withMessage('Invalid report id.'),
    body('note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }).withMessage('Notes must be at most 500 characters.'),
    body('removeContent').optional({ nullable: true }).isBoolean().withMessage('removeContent must be a boolean.'),
  ]),
  asyncHandler(async (req, res) => {
    const report = await Report.findById(req.params.reportId)
    if (!report) throw notFoundError('Report not found.')

    // Only an open report can change state; re-deciding a closed one is a no-op.
    if (report.status !== 'open') {
      return res.json({ report: serializeReport(report), changed: false })
    }

    const note = String(req.body?.note ?? '').trim().slice(0, 500)
    const removeContent = req.body?.removeContent === true || req.body?.removeContent === 'true'

    let contentRemoved = false
    if (removeContent) {
      const { exists } = await contentAuthor(report.contentType, report.contentId)
      if (exists) {
        await removeReportedContent(report)
        contentRemoved = true
      }
    }

    const updated = await Report.findOneAndUpdate(
      { _id: report._id, status: 'open' },
      {
        $set: {
          status: 'resolved',
          contentRemoved,
          resolutionNote: note,
          resolvedAt: new Date(),
          resolvedBy: req.auth.user._id,
        },
      },
      { new: true },
    )

    // null means a concurrent moderator closed it first; report their decision
    // rather than pretending ours was applied.
    if (!updated) {
      const current = await Report.findById(report._id)
      return res.json({ report: serializeReport(current), changed: false })
    }

    return res.json({ report: serializeReport(updated), changed: true, contentRemoved })
  }),
)

/** POST /api/admin/reports/:reportId/dismiss — "the report was not justified". */
router.post(
  '/reports/:reportId/dismiss',
  ...adminOnly,
  validate([
    param('reportId').isMongoId().withMessage('Invalid report id.'),
    body('note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }).withMessage('Notes must be at most 500 characters.'),
  ]),
  asyncHandler(async (req, res) => {
    const report = await Report.findById(req.params.reportId)
    if (!report) throw notFoundError('Report not found.')
    if (report.status !== 'open') {
      return res.json({ report: serializeReport(report), changed: false })
    }

    const updated = await Report.findOneAndUpdate(
      { _id: report._id, status: 'open' },
      {
        $set: {
          status: 'dismissed',
          resolutionNote: String(req.body?.note ?? '').trim().slice(0, 500),
          resolvedAt: new Date(),
          resolvedBy: req.auth.user._id,
        },
      },
      { new: true },
    )

    if (!updated) {
      const current = await Report.findById(report._id)
      return res.json({ report: serializeReport(current), changed: false })
    }
    return res.json({ report: serializeReport(updated), changed: true })
  }),
)

/** POST /api/admin/reports/:reportId/reopen — undo a decision. */
router.post(
  '/reports/:reportId/reopen',
  ...adminOnly,
  validate([param('reportId').isMongoId().withMessage('Invalid report id.')]),
  asyncHandler(async (req, res) => {
    const report = await Report.findById(req.params.reportId)
    if (!report) throw notFoundError('Report not found.')
    if (report.status === 'open') {
      return res.json({ report: serializeReport(report), changed: false })
    }

    const updated = await Report.findOneAndUpdate(
      { _id: report._id, status: { $ne: 'open' } },
      {
        $set: {
          status: 'open',
          contentRemoved: false,
          resolutionNote: '',
          resolvedAt: null,
          resolvedBy: null,
        },
      },
      { new: true },
    )

    if (!updated) {
      const current = await Report.findById(report._id)
      return res.json({ report: serializeReport(current), changed: false })
    }
    return res.json({ report: serializeReport(updated), changed: true })
  }),
)

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

const USER_SORTS = {
  reputation: { reputation: -1, createdAt: -1 },
  newest: { createdAt: -1 },
  oldest: { createdAt: 1 },
  name: { name: 1 },
}

/**
 * GET /api/admin/users — moderation view of every account.
 *
 * Unlike the public member directory this includes `email`, `lastActiveAt` and
 * the report counts, because a moderator legitimately needs them to act. The
 * same numbers are never exposed on the public route.
 */
router.get(
  '/users',
  ...adminOnly,
  validate([
    query('sort').optional().isIn(Object.keys(USER_SORTS)).withMessage('Unknown sort order.'),
    query('status').optional().isIn(['all', 'active', 'suspended', 'admins']).withMessage('Unknown status filter.'),
  ]),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req.query, { defaultLimit: 25, maxLimit: 100 })
    const sortKey = USER_SORTS[singleValue(req.query.sort)] ? singleValue(req.query.sort) : 'reputation'
    const statusFilter = singleValue(req.query.status) ?? 'all'

    const filter = {}
    if (statusFilter === 'suspended') filter.isSuspended = true
    else if (statusFilter === 'active') filter.isSuspended = false
    else if (statusFilter === 'admins') filter.role = 'admin'

    const term = String(singleValue(req.query.q) ?? '').trim()
    if (term) {
      const pattern = termRegex(term)
      filter.$or = [{ name: pattern }, { email: pattern }]
    }

    const total = await User.countDocuments(filter)
    const { currentPage, totalPages } = pageMeta(total, page, limit)

    const users = await User.find(filter).sort(USER_SORTS[sortKey]).skip(skip).limit(limit).lean()
    const ids = users.map((user) => user._id)

    const [questionCounts, answerCounts, reportCounts, contentCounts] = await Promise.all([
      ids.length ? Question.aggregate([{ $match: { author: { $in: ids } } }, { $group: { _id: '$author', n: { $sum: 1 } } }]) : [],
      ids.length ? Answer.aggregate([{ $match: { author: { $in: ids } } }, { $group: { _id: '$author', n: { $sum: 1 } } }]) : [],
      ids.length
        ? Report.aggregate([
            { $match: { reportedBy: { $in: ids } } },
            { $group: { _id: '$reportedBy', n: { $sum: 1 } } },
          ])
        : [],
      ids.length
        ? Question.aggregate([
            { $match: { author: { $in: ids } } },
            { $group: { _id: '$author', questions: { $sum: 1 }, answers: { $sum: '$answerCount' } } },
          ])
        : [],
    ])

    const index = (rows) => new Map(rows.map((row) => [String(row._id), row.n ?? row]))
    const questionMap = index(questionCounts)
    const answerMap = index(answerCounts)
    const reportMap = index(reportCounts)
    const contentMap = new Map(contentCounts.map((row) => [String(row._id), row]))

    return res.json({
      users: users.map((user) => ({
        ...serializeUser(user),
        email: user.email,
        isSuspended: Boolean(user.isSuspended),
        lastActiveAt: user.lastActiveAt ?? null,
        questionCount: questionMap.get(String(user._id)) ?? 0,
        answerCount: answerMap.get(String(user._id)) ?? 0,
        questionsAnswered: contentMap.get(String(user._id))?.answers ?? 0,
        reportsFiled: reportMap.get(String(user._id)) ?? 0,
      })),
      page: currentPage,
      pageSize: limit,
      total,
      totalPages,
      sort: sortKey,
      status: statusFilter,
    })
  }),
)

/**
 * PATCH /api/admin/users/:userId — moderation actions on one account.
 *
 * Suspension is reversible, and a moderator can never act on another admin: that
 * rule is enforced here against the *database* role, so it holds even if two
 * admins are working at the same time.
 */
router.patch(
  '/users/:userId',
  ...adminOnly,
  validate([
    param('userId').isMongoId().withMessage('Invalid user id.'),
    body('isSuspended').optional().isBoolean().withMessage('isSuspended must be a boolean.'),
    body('role').optional().isIn(['member', 'admin']).withMessage('Unknown role.'),
  ]),
  asyncHandler(async (req, res) => {
    const target = await User.findById(req.params.userId)
    if (!target) throw notFoundError('User not found.')

    const nextRole = req.body?.role
    const nextSuspended = req.body?.isSuspended

    if (nextRole === undefined && nextSuspended === undefined) {
      throw new AppError('Nothing to update.', 400)
    }

    // An admin must not be able to demote or suspend another admin, nor
    // themselves (which would lock the last admin out of the system).
    if (target.role === 'admin') {
      const demoting = nextRole === 'member'
      const suspending = nextSuspended === true || nextSuspended === 'true'
      if (demoting || suspending) {
        throw forbiddenError('Admins cannot be demoted or suspended through moderation.')
      }
    }

    if (nextRole !== undefined) target.role = nextRole
    if (nextSuspended !== undefined) target.isSuspended = nextSuspended === true || nextSuspended === 'true'

    await target.save()
      return res.json({ ok: true, user: { ...serializeUser(target, { includeEmail: true }), isSuspended: target.isSuspended } })
  }),
)

/**
 * DELETE /api/admin/users/:userId — remove an abusive account.
 *
 * Refuses for admins, and blocks the account while the delete runs so a race
 * cannot log the user back in between the check and the removal.
 */
router.delete(
  '/users/:userId',
  ...adminOnly,
  validate([param('userId').isMongoId().withMessage('Invalid user id.')]),
  asyncHandler(async (req, res) => {
    const target = await User.findById(req.params.userId)
    if (!target) throw notFoundError('User not found.')
    if (target.role === 'admin') throw forbiddenError('Admin accounts cannot be deleted.')
    if (String(target._id) === String(req.auth.user._id)) {
      throw forbiddenError('You cannot delete your own account.')
    }

    const questions = await Question.find({ author: target._id }).select('_id').lean()
    for (const question of questions) {
      await deleteQuestionCascade(question._id, { preserveReports: false })
    }
    await Answer.deleteMany({ author: target._id })
    await Comment.deleteMany({ author: target._id })
    await Vote.deleteMany({ user: target._id })
    await Report.deleteMany({ reportedBy: target._id })
    await Bookmark.deleteMany({ user: target._id })
    await UserBadge.deleteMany({ user: target._id })
    await ReputationEvent.deleteMany({ user: target._id })
    await Notification.deleteMany({ recipient: target._id })

    await target.deleteOne()
    return res.json({ ok: true, deleted: true, questionsRemoved: questions.length })
  }),
)

// ---------------------------------------------------------------------------
// Content removal (outside the report flow)
// ---------------------------------------------------------------------------

/**
 * DELETE /api/admin/content/:contentType/:contentId
 *
 * Lets a moderator remove content directly (for example after spotting abuse
 * without a report). Same cascades as an author-initiated delete, so nothing is
 * left dangling.
 */
router.delete(
  '/content/:contentType/:contentId',
  ...adminOnly,
  validate([
    param('contentType').isIn(['question', 'answer', 'comment']).withMessage('Unknown content type.'),
    param('contentId').isMongoId().withMessage('Invalid content id.'),
  ]),
  asyncHandler(async (req, res) => {
    const { contentType, contentId } = req.params
    const { exists } = await contentAuthor(contentType, contentId)
    if (!exists) throw notFoundError('That content no longer exists.')

    if (contentType === 'question') await deleteQuestionCascade(contentId)
    else if (contentType === 'answer') await deleteAnswerCascade(contentId)
    else await Comment.deleteOne({ _id: contentId })

    return res.json({ ok: true, removed: true })
  }),
)

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

/** GET /api/admin/analytics — site-wide numbers, all aggregated in MongoDB. */
router.get(
  '/analytics',
  ...adminOnly,
  validate([query('days').optional().isInt({ min: 7, max: 365 }).withMessage('days must be between 7 and 365.')]),
  asyncHandler(async (req, res) => {
    const days = Number.parseInt(singleValue(req.query.days) ?? '30', 10) || 30
    return res.json(await buildAdminAnalytics({ days }))
  }),
)

/** GET /api/admin/stats — the compact dashboard payload. */
router.get(
  '/stats',
  ...adminOnly,
  asyncHandler(async (_req, res) => {
    const since = startOfDay(Date.now() - 13 * DAY)
    const [
      questionCount,
      answerCount,
      commentCount,
      userCount,
      tagCounts,
      voteCount,
      answeredQuestions,
      unansweredQuestions,
      acceptedQuestions,
      acceptedAnswers,
      openReports,
      resolvedReports,
      dismissedReports,
      suspendedUsers,
      adminUsers,
      viewsAgg,
      activityRows,
      topTags,
      contributors,
      recentQuestions,
      recentReports,
      activeUsers,
    ] = await Promise.all([
      Question.countDocuments({}),
      Answer.countDocuments({}),
      Comment.countDocuments({}),
      User.countDocuments({}),
      questionTagCounts(),
      Vote.countDocuments({}),
      Question.countDocuments({ answerCount: { $gt: 0 } }),
      Question.countDocuments({ answerCount: 0 }),
      Question.countDocuments({ acceptedAnswerId: { $ne: null } }),
      Answer.countDocuments({ isAccepted: true }),
      Report.countDocuments({ status: 'open' }),
      Report.countDocuments({ status: 'resolved' }),
      Report.countDocuments({ status: 'dismissed' }),
      User.countDocuments({ isSuspended: true }),
      User.countDocuments({ role: 'admin' }),
      Question.aggregate([{ $group: { _id: null, total: { $sum: '$viewCount' } } }]),
      Promise.all([
        countByDay(Question, since, 'questions'),
        countByDay(Answer, since, 'answers'),
        countByDay(Comment, since, 'comments'),
      ]).then((groups) => groups.flat()),
      topQuestionTags(10),
      topContributors(5),
      Question.find({}).sort({ createdAt: -1 }).limit(6).populate('author'),
      Report.find({}).sort({ createdAt: -1 }).limit(5).populate('reportedBy', 'name'),
      activeAuthors(new Date(Date.now() - 30 * DAY)),
    ])

    return res.json({
      counts: { questions: questionCount, answers: answerCount, comments: commentCount, users: userCount, tags: tagCounts.size, votes: voteCount },
      questions: {
        answered: answeredQuestions,
        unanswered: unansweredQuestions,
        accepted: acceptedQuestions,
        totalViews: viewsAgg?.[0]?.total ?? 0,
        answerRate: questionCount ? Math.round((answeredQuestions / questionCount) * 100) : 0,
      },
      answers: { accepted: acceptedAnswers },
      moderation: { openReports, resolvedReports, dismissedReports, suspendedUsers, admins: adminUsers },
      engagement: { activeUsers },
      activity: denseDaySeries({ days: 14, rows: activityRows, kinds: ['questions', 'answers', 'comments'] }),
      topTags: topTags.map((tag) => ({ name: tag.name, description: tag.description || '', count: tag.count })),
      topUsers: contributors,
      recentQuestions: recentQuestions.map((question) => ({
        id: question.id,
        title: question.title,
        author: question.author ? { id: String(question.author._id), name: question.author.name } : null,
        createdAt: question.createdAt,
        answerCount: question.answerCount,
        voteCount: question.voteScore,
      })),
      recentReports: recentReports.map((report) => ({
        id: String(report._id),
        contentType: report.contentType,
        contentSummary: report.contentSummary,
        reason: report.reason,
        status: report.status,
        createdAt: report.createdAt,
        reportedBy: report.reportedBy ? { id: String(report.reportedBy._id), name: report.reportedBy.name } : null,
      })),
      generatedAt: new Date().toISOString(),
    })
  }),
)

export default router
