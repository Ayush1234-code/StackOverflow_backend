import { Answer } from '../models/Answer.js'
import { Comment } from '../models/Comment.js'
import { Question } from '../models/Question.js'
import { Report } from '../models/Report.js'
import { notFoundError } from '../utils/AppError.js'

/**
 * Moderation queue helpers.
 *
 * Everything here is read-only enrichment for the admin UI: the queue needs to
 * show what was actually reported (title, body, author, and — for an answer — the
 * question it belongs to) even though the report row itself only stores a frozen
 * summary. Nothing in this module mutates moderation state; that lives in the
 * admin route so the authorization checks and the audit writes stay together.
 */

/**
 * Loads the reported content for a list of reports in a fixed number of queries,
 * so a queue page of 20 reports costs 3 reads instead of 60.
 */
export async function attachReportedContent(reports) {
  const questionIds = new Set()
  const answerIds = new Set()
  const commentIds = new Set()

  for (const report of reports) {
    if (!report.contentId) continue
    if (report.contentType === 'question') questionIds.add(String(report.contentId))
    if (report.contentType === 'answer') answerIds.add(String(report.contentId))
    if (report.contentType === 'comment') commentIds.add(String(report.contentId))
  }

  const [questions, answers, comments] = await Promise.all([
    questionIds.size
      ? Question.find({ _id: { $in: [...questionIds] } })
          .select('title body author voteScore answerCount')
          .populate('author', 'name reputation role isSuspended')
          .lean()
      : [],
    answerIds.size
      ? Answer.find({ _id: { $in: [...answerIds] } })
          .select('body author voteScore question')
          .populate('author', 'name reputation role isSuspended')
          .populate('question', 'title')
          .lean()
      : [],
    commentIds.size
      ? Comment.find({ _id: { $in: [...commentIds] } })
          .select('body author question answer')
          .populate('author', 'name reputation role isSuspended')
          .lean()
      : [],
  ])

  const index = (rows) => new Map(rows.map((row) => [String(row._id), row]))
  const byQuestion = index(questions)
  const byAnswer = index(answers)
  const byComment = index(comments)

  return reports.map((report) => {
    const contentId = String(report.contentId ?? '')
    if (report.contentType === 'question') return { ...report, target: byQuestion.get(contentId) ?? null }
    if (report.contentType === 'answer') return { ...report, target: byAnswer.get(contentId) ?? null }
    return { ...report, target: byComment.get(contentId) ?? null }
  })
}

/** Counts how many open reports point at one piece of content. */
export async function openReportCounts(contentType, contentIds) {
  if (!contentIds?.length) return new Map()
  const rows = await Report.aggregate([
    { $match: { contentType, contentId: { $in: contentIds }, status: 'open' } },
    { $group: { _id: '$contentId', count: { $sum: 1 } } },
  ])
  return new Map(rows.map((row) => [String(row._id), row.count]))
}

/** The author's identity for one piece of reported content, for suspension checks. */
export async function contentAuthor(contentType, contentId) {
  const projection = { author: 1 }
  if (contentType === 'question') {
    const row = await Question.findById(contentId).select(projection).lean()
    return row ? { authorId: row.author, exists: true } : { authorId: null, exists: false }
  }
  if (contentType === 'answer') {
    const row = await Answer.findById(contentId).select(projection).lean()
    return row ? { authorId: row.author, exists: true } : { authorId: null, exists: false }
  }
  const row = await Comment.findById(contentId).select(projection).lean()
  return row ? { authorId: row.author, exists: true } : { authorId: null, exists: false }
}

/** Throws unless the reported content still exists, so "remove" cannot 500. */
export async function assertContentExists(contentType, contentId) {
  const { exists } = await contentAuthor(contentType, contentId)
  if (!exists) {
    throw notFoundError(
      `That ${contentType} no longer exists, so there is nothing to remove.`,
    )
  }
}
