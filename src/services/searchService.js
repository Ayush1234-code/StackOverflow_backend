import { Answer } from '../models/Answer.js'
import { Question } from '../models/Question.js'
import { User } from '../models/User.js'
import { getBookmarkedQuestionIds } from './bookmarkService.js'
import { getUserVotes } from './voteService.js'
import { notFoundError } from '../utils/AppError.js'
import { pageMeta, singleValue, termRegex } from '../utils/helpers.js'
import { serializeAnswer, serializeQuestion, serializeUser } from '../utils/serializers.js'

/**
 * Backend-powered search across questions (title, body, tags) and users
 * (display name or username), with the filters the search page exposes.
 *
 * Every term is escaped before it becomes a regex, so search input can never be
 * used to inject a pattern or to stall the query with catastrophic backtracking.
 */

export const QUESTION_SORTS = {
  newest: { createdAt: -1 },
  active: { lastActiveAt: -1, createdAt: -1 },
  votes: { voteScore: -1, createdAt: -1 },
  answers: { answerCount: -1, createdAt: -1 },
}

const VALID_FILTERS = new Set(['newest', 'active', 'votes', 'unanswered', 'answered'])

/** Normalizes and clamps whatever arrived in the query string. */
export function parseSearchQuery(query = {}) {
  const q = String(singleValue(query.q) ?? '').trim()
  const user = String(singleValue(query.user) ?? '').trim()
  const tag = String(singleValue(query.tag) ?? '').trim().toLowerCase()

  let sort = String(singleValue(query.sort) ?? '').trim() || 'relevance'
  if (sort === 'relevance') {
    // Relevance is an explicit fallback for the default view; without a text
    // term it means "newest", because relevance has nothing to rank on.
    sort = q ? 'relevance' : 'newest'
  }

  const hasFlag = (value) => {
    const raw = singleValue(query[value])
    return raw === '1' || raw === 'true' || raw === true
  }

  // "sort=unanswered|answered" is a filter carried on the sort parameter, and it
  // must work even with no text term (a tag-only or plain browse search).
  const filter = VALID_FILTERS.has(sort) ? sort : null

  return {
    q,
    user,
    tag,
    sort,
    filter,
    unanswered: hasFlag('unanswered'),
    answered: hasFlag('answered'),
    page: Math.max(1, Number.parseInt(query.page, 10) || 1),
    limit: Math.min(Math.max(1, Number.parseInt(query.limit, 10) || 10), 50),
  }
}

/**
 * Builds the Mongo filter for a parsed query.
 *
 * Text is matched across title, body and tags. `user` narrows to a specific
 * display name, which is a separate concern from free text and is therefore a
 * separate parameter.
 */
async function buildQuestionFilter({ q, user, tag, unanswered, answered, filter }) {
  const where = {}

  if (q) {
    // Tags are matched exactly (they are lowercase slugs) while title/body are
    // matched as substrings, so a partial word still finds the question.
    const text = termRegex(q)
    const tagExact = String(q).trim().toLowerCase()
    where.$or = [{ title: text }, { body: text }, { tags: tagExact }, { tags: text }]
  }

  if (user) {
    const userPattern = termRegex(user)
    const match = await User.find({ $or: [{ name: userPattern }, { username: userPattern }] }).select('_id').lean()
    // No matching author must yield zero results, not every question.
    where.author = match.length ? { $in: match.map((row) => row._id) } : { $in: [] }
  }

  if (tag) where.tags = tag

  // "unanswered"/"answered" are mutually exclusive; asking for both would be
  // contradictory, so the explicit flag wins and the other is dropped.
  const wantUnanswered = unanswered || filter === 'unanswered'
  const wantAnswered = answered || filter === 'answered'
  if (wantUnanswered) where.answerCount = 0
  else if (wantAnswered) where.answerCount = { $gt: 0 }

  return where
}

export async function searchQuestions(parsed, viewerId) {
  const { page, limit } = { page: parsed.page, limit: parsed.limit }
  const skip = (page - 1) * limit
  const where = await buildQuestionFilter(parsed)

  const total = await Question.countDocuments(where)
  const { currentPage, totalPages } = pageMeta(total, page, limit)

  let rows

  if (parsed.sort === 'relevance') {
    // Relevance is computed by the database: a title hit outranks a body hit,
    // which outranks a tag hit, and the vote score breaks ties. Doing this in an
    // aggregation keeps the whole ranking server-side and consistent with the
    // filters, instead of sorting a page of results in the browser.
    const text = parsed.q ? termRegex(parsed.q) : null
    const tagExact = parsed.q ? String(parsed.q).trim().toLowerCase() : null

    rows = await Question.aggregate([
      { $match: where },
      {
        $addFields: {
          __relevance: {
            $add: [
              { $cond: [text ? { $regexMatch: { input: '$title', regex: text } } : false, 60, 0] },
              { $cond: [text ? { $regexMatch: { input: '$body', regex: text } } : false, 30, 0] },
              { $cond: [tagExact ? { $in: [tagExact, '$tags'] } : false, 45, 0] },
            ],
          },
        },
      },
      { $sort: { __relevance: -1, voteScore: -1, createdAt: -1 } },
      { $skip: skip },
      { $limit: limit },
      { $lookup: { from: 'users', localField: 'author', foreignField: '_id', as: 'author' } },
      { $unwind: { path: '$author', preserveNullAndEmptyArrays: true } },
    ]).then((docs) => docs.map(withVirtualId))
  } else {
    rows = await Question.find(where)
      .sort(QUESTION_SORTS[parsed.sort] ?? QUESTION_SORTS.newest)
      .skip(skip)
      .limit(limit)
      .populate('author')
  }

  const ids = rows.map((row) => row._id)
  const [votes, bookmarks] = await Promise.all([
    getUserVotes({ targetType: 'question', ids, userId: viewerId }),
    getBookmarkedQuestionIds({ userId: viewerId, questionIds: ids }),
  ])

  return {
    questions: rows.map((row) =>
      serializeQuestion(row, {
        userVote: votes.get(String(row._id)) ?? 0,
        isBookmarked: bookmarks.has(String(row._id)),
      }),
    ),
    total,
    page: currentPage,
    pageSize: limit,
    totalPages,
  }
}

/** Users matched by display name, for the "username" scope. */
export async function searchUsers(parsed) {
  const { page, limit } = { page: parsed.page, limit: parsed.limit }
  const skip = (page - 1) * limit
  const pattern = parsed.q ? termRegex(parsed.q) : null
  const where = pattern ? { $or: [{ name: pattern }, { username: pattern }] } : {}

  const total = await User.countDocuments(where)
  const { currentPage, totalPages } = pageMeta(total, page, limit)
  const rows = await User.find(where).sort({ reputation: -1, createdAt: -1 }).skip(skip).limit(limit)

  return {
    users: rows.map((row) => serializeUser(row)),
    total,
    page: currentPage,
    pageSize: limit,
    totalPages,
  }
}

/** Answers by a given author, used by the answer search scope. */
export async function searchAnswers(parsed) {
  const { page, limit } = { page: parsed.page, limit: parsed.limit }
  const skip = (page - 1) * limit

  const where = {}
  if (parsed.q) where.body = termRegex(parsed.q)
  if (parsed.user) {
    const userPattern = termRegex(parsed.user)
    const match = await User.find({ $or: [{ name: userPattern }, { username: userPattern }] }).select('_id').lean()
    where.author = match.length ? { $in: match.map((row) => row._id) } : { $in: [] }
  }

  const total = await Answer.countDocuments(where)
  const { currentPage, totalPages } = pageMeta(total, page, limit)
  const rows = await Answer.find(where).sort({ createdAt: -1 }).skip(skip).limit(limit).populate('author')

  return {
    answers: rows.map((row) => serializeAnswer(row)),
    total,
    page: currentPage,
    pageSize: limit,
    totalPages,
  }
}

/** Resolves a search that targets a specific question's answers. */
export async function answersForQuestion({ questionId }) {
  const question = await Question.findById(questionId).select('_id').lean()
  if (!question) throw notFoundError('Question not found.')
  return question
}

/**
 * Aggregation pipelines return plain objects, which lack the `id` virtual the
 * serializers read. Re-attach it so relevance-ranked and index-sorted results
 * serialize identically.
 */
function withVirtualId(row) {
  const { __relevance, ...rest } = row
  return { ...rest, id: String(rest._id) }
}
