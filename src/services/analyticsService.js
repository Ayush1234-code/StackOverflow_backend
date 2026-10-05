import { Answer } from '../models/Answer.js'
import { Badge } from '../models/Badge.js'
import { Bookmark } from '../models/Bookmark.js'
import { Comment } from '../models/Comment.js'
import { Question } from '../models/Question.js'
import { ReputationEvent } from '../models/ReputationEvent.js'
import { Report } from '../models/Report.js'
import { User } from '../models/User.js'
import { UserBadge } from '../models/UserBadge.js'
import { Vote } from '../models/Vote.js'
import { questionTagCounts, topQuestionTags } from '../services/tagService.js'
import { toIso } from '../utils/helpers.js'
import { serializeUser } from '../utils/serializers.js'

/**
 * Analytics.
 *
 * Every number below is computed by a MongoDB aggregation over the collections
 * that actually hold the data. There is no sampling, no seeded series and no
 * random jitter: an empty database returns zeroes and empty arrays, which is the
 * honest answer rather than a nicer-looking fabrication.
 *
 * Three deliberate choices worth calling out:
 *
 *   - Daily series are *dense*. Mongo only returns buckets that contain rows, so
 *     days with no activity would simply be missing and a chart would either
 *     mis-space them or plot a straight line through them. `denseDaySeries`
 *     materialises every calendar day in the window with its real count — zero
 *     where there genuinely was none.
 *   - Rates are derived from the same totals that are returned alongside them, so
 *     a percentage can never disagree with the counts it was computed from.
 *   - This module contains no Express code. It is pure data assembly so the same
 *     functions back the HTTP routes, the admin dashboard and any future export.
 */

const DAY = 86_400_000

export function startOfDay(date) {
  const value = new Date(date)
  value.setHours(0, 0, 0, 0)
  return value
}

/**
 * Formats a date as `YYYY-MM-DD` in **local** time.
 *
 * `toISOString()` must not be used here. It converts to UTC first, so on any
 * server east of Greenwich a local midnight becomes the *previous* day and every
 * bucket is silently mislabelled — `startOfDay(2026-10-01T00:00+05:30)`
 * formatted as UTC is `2026-09-30`. Mongo's `$dateToString` runs in UTC by
 * default, so the aggregation side converts for us; this keeps the client-side
 * bucket labels on the same days the server computed.
 */
/**
 * The server's IANA timezone, e.g. `Asia/Kolkata`.
 *
 * `$dateToString` buckets in UTC unless told otherwise, while `localDateKey`
 * above formats in local time. Handing Mongo the same zone keeps the two sides
 * of the bucket key in agreement, so a day never splits across two buckets or
 * gets two labels. Falls back to UTC if the runtime cannot resolve a zone.
 */
const SERVER_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

/** `$dateToString` options shared by every day-grouped aggregation. */
function dateToDay() {
  return { format: '%Y-%m-%d', date: '$createdAt', timezone: SERVER_TIMEZONE }
}

function localDateKey(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** Every calendar day in the window as `YYYY-MM-DD`, oldest first. */
export function dayKeys(days) {
  const keys = []
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    keys.push(localDateKey(startOfDay(Date.now() - offset * DAY)))
  }
  return keys
}

/**
 * Turns `{ date, kind, count }` aggregation rows into a dense, ordered series.
 * Rows outside the window are dropped rather than appended, and `kinds` fixes the
 * key order so the chart legend cannot change between requests.
 */
export function denseDaySeries({ days, rows, kinds }) {
  const template = Object.fromEntries(kinds.map((kind) => [kind, 0]))
  const byDate = new Map(dayKeys(days).map((date) => [date, { date, ...template }]))

  for (const row of rows) {
    const bucket = byDate.get(row.date)
    if (bucket && row.kind in bucket) bucket[row.kind] = row.count
  }
  return [...byDate.values()]
}

/**
 * Per-day counts for any collection. `kind` labels the bucket so several models
 * can be merged into one series, and `extraMatch` narrows to a single author.
 */
export function countByDay(model, since, kind, extraMatch = {}) {
  return model
    .aggregate([
      { $match: { ...extraMatch, createdAt: { $gte: since } } },
      { $group: { _id: { $dateToString: dateToDay() }, count: { $sum: 1 } } },
      { $project: { _id: 0, date: '$_id', count: 1, kind: { $literal: kind } } },
    ])
    .exec()
}

/** `countByDay` for users, whose bucket is signups rather than posts. */
function signupsByDay(since) {
  return User.aggregate([
    { $match: { createdAt: { $gte: since } } },
    { $group: { _id: { $dateToString: dateToDay() }, count: { $sum: 1 } } },
    { $project: { _id: 0, date: '$_id', count: 1, kind: { $literal: 'users' } } },
  ]).exec()
}

/** Daily question/answer/comment counts for the whole site. */
function contentSeries(since, extraMatch = {}) {
  return Promise.all([
    countByDay(Question, since, 'questions', extraMatch),
    countByDay(Answer, since, 'answers', extraMatch),
    countByDay(Comment, since, 'comments', extraMatch),
  ]).then((groups) => groups.flat())
}

/**
 * Distinct actor ids across every collection that records a contribution.
 * Counting distinct authors is the honest definition of "active" — a lifetime
 * user total alone says nothing about whether the community is still alive.
 */
export async function activeAuthors(since) {
  const [questions, answers, comments, votes] = await Promise.all([
    Question.distinct('author', { createdAt: { $gte: since } }),
    Answer.distinct('author', { createdAt: { $gte: since } }),
    Comment.distinct('author', { createdAt: { $gte: since } }),
    Vote.distinct('user', { createdAt: { $gte: since } }),
  ])
  return new Set([...questions, ...answers, ...comments, ...votes].map(String)).size
}

/** Vote totals split by direction. */
function voteTotals() {
  return Vote.aggregate([
    { $group: { _id: '$value', count: { $sum: 1 } } },
  ]).exec()
}

/**
 * The counters badgeService evaluates criteria against. Kept here so the badge
 * progress endpoint and the award logic can never drift apart.
 */
export async function computeUserStats(userId) {
  const [questions, answers] = await Promise.all([
    Question.aggregate([
      { $match: { author: userId } },
      {
        $group: {
          _id: null,
          questions: { $sum: 1 },
          questionScore: { $max: '$voteScore' },
          questionScoreTotal: { $sum: '$voteScore' },
          questionsAnswered: { $sum: { $cond: [{ $gt: ['$answerCount', 0] }, 1, 0] } },
          totalViews: { $sum: '$viewCount' },
        },
      },
    ]),
    Answer.aggregate([
      { $match: { author: userId } },
      {
        $group: {
          _id: null,
          answers: { $sum: 1 },
          acceptedAnswers: { $sum: { $cond: ['$isAccepted', 1, 0] } },
          answersWithScore: { $sum: { $cond: [{ $gte: ['$voteScore', 5] }, 1, 0] } },
          answerScore: { $sum: '$voteScore' },
          bestAnswerScore: { $max: '$voteScore' },
        },
      },
    ]),
  ])

  const questionRow = questions[0] ?? {}
  const answerRow = answers[0] ?? {}
  const questionScoreTotal = questionRow.questionScoreTotal ?? 0
  const answerScore = answerRow.answerScore ?? 0

  return {
    questions: questionRow.questions ?? 0,
    questionScore: questionRow.questionScore ?? 0,
    questionScoreTotal,
    questionsAnswered: questionRow.questionsAnswered ?? 0,
    totalViews: questionRow.totalViews ?? 0,
    answers: answerRow.answers ?? 0,
    acceptedAnswers: answerRow.acceptedAnswers ?? 0,
    answersWithScore: answerRow.answersWithScore ?? 0,
    answerScore,
    bestAnswerScore: answerRow.bestAnswerScore ?? 0,
    totalScore: questionScoreTotal + answerScore,
  }
}

/** Tag usage for one author, most used first. */
function topTagsByAuthor(userId, limit = 8) {
  return Question.aggregate([
    { $match: { author: userId } },
    { $unwind: '$tags' },
    { $group: { _id: '$tags', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: limit },
  ]).exec()
}

/**
 * GET /api/analytics/me — everything a member can see about their own activity.
 *
 * Always scoped to the authenticated user id passed in by the route; there is no
 * parameter that could point this at somebody else's account.
 */
export async function buildUserAnalytics(userId, { days = 30 } = {}) {
  const since = startOfDay(Date.now() - (days - 1) * DAY)
  const thirtyDaysAgo = new Date(Date.now() - 30 * DAY)

  const [
    user,
    stats,
    comments,
    bookmarks,
    badges,
    reputationTotal,
    reputationRecent,
    reputationDaily,
    activity,
    topTags,
  ] = await Promise.all([
    User.findById(userId).lean(),
    computeUserStats(userId),
    Comment.countDocuments({ author: userId }),
    Bookmark.countDocuments({ user: userId }),
    UserBadge.countDocuments({ user: userId }),
    ReputationEvent.aggregate([
      { $match: { user: userId } },
      { $group: { _id: null, gained: { $sum: '$delta' } } },
    ]).exec(),
    ReputationEvent.find({ user: userId }).sort({ createdAt: -1 }).limit(50).lean(),
    ReputationEvent.aggregate([
      { $match: { user: userId, createdAt: { $gte: since } } },
      { $group: { _id: { $dateToString: dateToDay() }, delta: { $sum: '$delta' } } },
      { $project: { _id: 0, date: '$_id', delta: 1 } },
    ]).exec(),
    Promise.all([
      countByDay(Question, since, 'questions', { author: userId }),
      countByDay(Answer, since, 'answers', { author: userId }),
      countByDay(Comment, since, 'comments', { author: userId }),
      countByDay(Vote, since, 'votes', { user: userId }),
    ]).then((groups) => groups.flat()),
    topTagsByAuthor(userId),
  ])

  // Votes cast come from the member's own Vote rows, kept separate from the
  // score their content received so the two can never be conflated.
  const [myVoteRows, questionScoreRow] = await Promise.all([
    Vote.aggregate([
      { $match: { user: userId } },
      { $group: { _id: '$value', count: { $sum: 1 } } },
    ]).exec(),
    Question.aggregate([
      { $match: { author: userId } },
      { $group: { _id: null, upvotes: { $sum: { $cond: [{ $gt: ['$voteScore', 0] }, '$voteScore', 0] } } } },
    ]).exec(),
  ])

  const votesCast = myVoteRows.reduce((sum, row) => sum + row.count, 0)
  const up = myVoteRows.find((row) => row._id === 1)?.count ?? 0
  const down = myVoteRows.find((row) => row._id === -1)?.count ?? 0
  const { totalScore } = stats

  return {
    user: user
      ? {
          ...serializeUser(user),
          isSuspended: Boolean(user.isSuspended),
          lastActiveAt: user.lastActiveAt ? toIso(user.lastActiveAt) : null,
        }
      : null,
    totals: {
      questions: stats.questions,
      answers: stats.answers,
      acceptedAnswers: stats.acceptedAnswers,
      comments,
      questionsAnswered: stats.questionsAnswered,
      bookmarks,
      badges,
      votesReceived: totalScore,
      reputation: user?.reputation ?? 0,
      viewsReceived: stats.totalViews,
    },
    votes: {
      cast: votesCast,
      up,
      down,
      received: {
        total: totalScore,
        onQuestions: stats.questionScoreTotal,
        onAnswers: stats.answerScore,
        upvotes: questionScoreRow[0]?.upvotes ?? 0,
      },
      bestQuestionScore: stats.questionScore,
      bestAnswerScore: stats.bestAnswerScore,
    },
    rates: {
      // Share of this member's answers that askers kept.
      acceptanceRate: stats.answers ? Math.round((stats.acceptedAnswers / stats.answers) * 100) : 0,
      // Share of their questions that got at least one answer.
      answerRate: stats.questions ? Math.round((stats.questionsAnswered / stats.questions) * 100) : 0,
    },
    reputation: {
      current: user?.reputation ?? 0,
      // Net movement recorded in the append-only ledger. Differs from `current`
      // because registration grants a starting point that is not a ledger row.
      netGained: reputationTotal[0]?.gained ?? 0,
      recent: reputationRecent.map((row) => ({
        id: String(row._id),
        delta: row.delta,
        reason: row.reason,
        reputationAfter: row.reputationAfter,
        createdAt: toIso(row.createdAt),
      })),
    },
    activity: {
      days,
      series: denseDaySeries({
        days,
        rows: activity,
        kinds: ['questions', 'answers', 'comments', 'votes'],
      }),
    },
    reputationSeries: denseDaySeries({ days, rows: reputationDaily, kinds: ['delta'] }),
    topTags: topTags.map((row) => ({ name: row._id, count: row.count })),
    generatedAt: new Date().toISOString(),
  }
}

/**
 * Badge progress: every badge in the catalogue, earned or not, with the live
 * counters behind it. Showing the unearned badges with their criteria is what
 * turns a badge wall into something a member can act on.
 */
export async function buildBadgeProgress(userId) {
  const [definitions, held, stats] = await Promise.all([
    Badge.find().sort({ order: 1 }).lean(),
    UserBadge.find({ user: userId }).lean(),
    computeUserStats(userId),
  ])

  const heldByBadge = new Map(held.map((row) => [String(row.badge), row]))

  return {
    stats,
    badges: definitions.map((badge) => {
      const row = heldByBadge.get(String(badge._id))
      const criteria = badge.criteria ?? {}
      // "closest" is the highest threshold still unmet, which is the useful
      // number to show next to an unearned badge.
      const progress = Object.entries(criteria)
        .filter(([, threshold]) => threshold > 0)
        .map(([key, threshold]) => ({ key, threshold, current: stats[key] ?? 0, met: (stats[key] ?? 0) >= threshold }))
        .sort((a, b) => {
          if (a.met !== b.met) return a.met ? 1 : -1
          return (b.current / b.threshold) - (a.current / a.threshold)
        })

      return {
        key: badge.key,
        name: badge.name,
        description: badge.description,
        tier: badge.tier,
        criteria,
        earned: Boolean(row),
        earnedAt: row ? toIso(row.earnedAt) : null,
        progress: row?.progress ?? null,
        nextGoal: progress.find((item) => !item.met) ?? null,
      }
    }),
  }
}

/**
 * Site-wide public figures for the home page and footer. Safe for anonymous
 * callers: it contains only aggregate counts, never a user row.
 */
export async function buildOverviewAnalytics({ days = 30 } = {}) {
  const since = startOfDay(Date.now() - (days - 1) * DAY)

  const [
    questionCount,
    answerCount,
    commentCount,
    userCount,
    tagCounts,
    voteCount,
    acceptedAnswers,
    answeredQuestions,
    totalViews,
    activeUsers,
    activity,
    topTags,
  ] = await Promise.all([
    Question.countDocuments({}),
    Answer.countDocuments({}),
    Comment.countDocuments({}),
    User.countDocuments({}),
    questionTagCounts(),
    Vote.countDocuments({}),
    Answer.countDocuments({ isAccepted: true }),
    Question.countDocuments({ answerCount: { $gt: 0 } }),
    Question.aggregate([{ $group: { _id: null, total: { $sum: '$viewCount' } } }]).exec(),
    activeAuthors(new Date(Date.now() - 30 * DAY)),
    contentSeries(since),
    topQuestionTags(8),
  ])

  return {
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
      unanswered: Math.max(0, questionCount - answeredQuestions),
      accepted: acceptedAnswers,
      totalViews: totalViews[0]?.total ?? 0,
      answerRate: questionCount ? Math.round((answeredQuestions / questionCount) * 100) : 0,
    },
    engagement: { activeUsers, windowDays: 30 },
    activity: denseDaySeries({ days, rows: activity, kinds: ['questions', 'answers', 'comments'] }),
    topTags: topTags.map((tag) => ({ name: tag.name, count: tag.count })),
    generatedAt: new Date().toISOString(),
  }
}

/**
 * The full admin dataset.
 *
 * Exposed as a service rather than inlined in the route so the dashboard, an
 * export job and a future public status page all read identical numbers.
 */
export async function buildAdminAnalytics({ days = 30 } = {}) {
  const since = startOfDay(Date.now() - (days - 1) * DAY)
  const thirtyDaysAgo = new Date(Date.now() - 30 * DAY)
  const sevenDaysAgo = new Date(Date.now() - 7 * DAY)

  const [
    userCount,
    newUsers,
    suspendedUsers,
    adminUsers,
    questionCount,
    answerCount,
    commentCount,
    voteCount,
    bookmarkCount,
    reportCount,
    openReports,
    resolvedReports,
    dismissedReports,
    removals,
    totalViews,
    answeredQuestions,
    acceptedAnswers,
    votesThisWeek,
    activity,
    signups,
    votes,
    topTags,
    topContributors,
    activeUsers30,
    activeUsers7,
    mostActive,
  ] = await Promise.all([
    User.countDocuments({}),
    User.countDocuments({ createdAt: { $gte: thirtyDaysAgo } }),
    User.countDocuments({ isSuspended: true }),
    User.countDocuments({ role: 'admin' }),
    Question.countDocuments({}),
    Answer.countDocuments({}),
    Comment.countDocuments({}),
    Vote.countDocuments({}),
    Bookmark.countDocuments({}),
    Report.countDocuments({}),
    Report.countDocuments({ status: 'open' }),
    Report.countDocuments({ status: 'resolved' }),
    Report.countDocuments({ status: 'dismissed' }),
    Report.countDocuments({ contentRemoved: true }),
    Question.aggregate([{ $group: { _id: null, total: { $sum: '$viewCount' } } }]).exec(),
    Question.countDocuments({ answerCount: { $gt: 0 } }),
    Answer.countDocuments({ isAccepted: true }),
    Promise.all([
      Question.countDocuments({ createdAt: { $gte: sevenDaysAgo } }),
      Answer.countDocuments({ createdAt: { $gte: sevenDaysAgo } }),
      Comment.countDocuments({ createdAt: { $gte: sevenDaysAgo } }),
      Vote.countDocuments({ createdAt: { $gte: sevenDaysAgo } }),
    ]).then((counts) => counts.reduce((sum, count) => sum + count, 0)),
    contentSeries(since),
    signupsByDay(since),
    voteTotals(),
    topQuestionTags(12),
    Question.aggregate([
      { $group: { _id: '$author', questions: { $sum: 1 }, score: { $sum: '$voteScore' }, views: { $sum: '$viewCount' } } },
      { $sort: { score: -1, questions: -1 } },
      { $limit: 10 },
    ]).exec(),
    activeAuthors(thirtyDaysAgo),
    activeAuthors(sevenDaysAgo),
    // Total actions per user, summed across the four collections, so "most
    // active" reflects everything members do rather than posting alone.
    rankUsersByActions(10),
  ])

  const actionTotals = new Map(mostActive.map((row) => [String(row._id), row.actions]))

  const [
    contributorUsers,
    activeUsers,
    newUserSeries,
  ] = await Promise.all([
    User.find({ _id: { $in: topContributors.map((row) => row._id) } })
      .select('name reputation role isSuspended')
      .lean(),
    User.find({ _id: { $in: [...actionTotals.keys()] } })
      .select('name reputation')
      .lean(),
    Promise.resolve(signups),
  ])

  const contributorById = new Map(contributorUsers.map((user) => [String(user._id), user]))
  const activeById = new Map(activeUsers.map((user) => [String(user._id), user]))

  const voteByDirection = new Map(votes.map((row) => [String(row._id), row.count]))
  const series = denseDaySeries({
    days,
    rows: [...activity, ...signups],
    kinds: ['questions', 'answers', 'comments', 'users'],
  })

  return {
    window: { days, since: toIso(since) },
    totals: {
      users: userCount,
      newUsers,
      questions: questionCount,
      answers: answerCount,
      comments: commentCount,
      votes: voteCount,
      bookmarks: bookmarkCount,
      reports: reportCount,
      totalViews: totalViews[0]?.total ?? 0,
    },
    engagement: {
      activeUsers30,
      activeUsers7,
      actionsThisWeek: votesThisWeek,
      // Share of members who contributed something in the last 30 days.
      participationRate: userCount ? Math.round((activeUsers30 / userCount) * 100) : 0,
    },
    moderation: {
      openReports,
      resolvedReports,
      dismissedReports,
      removals,
      suspendedUsers,
      admins: adminUsers,
    },
    quality: {
      answeredQuestions,
      unansweredQuestions: Math.max(0, questionCount - answeredQuestions),
      acceptedAnswers,
      answerRate: questionCount ? Math.round((answeredQuestions / questionCount) * 100) : 0,
      acceptanceRate: answerCount ? Math.round((acceptedAnswers / answerCount) * 100) : 0,
    },
    votes: {
      total: voteCount,
      upvotes: voteByDirection.get('1') ?? 0,
      downvotes: voteByDirection.get('-1') ?? 0,
    },
    activity: series,
    usersOverTime: newUserSeries,
    topTags: topTags.map((row) => ({ name: row.name, count: row.count })),
    topContributors: topContributors
      .filter((row) => row._id)
      .map((row) => {
        const user = contributorById.get(String(row._id))
        return {
          id: String(row._id),
          name: user?.name ?? 'Unknown user',
          reputation: user?.reputation ?? 0,
          questions: row.questions,
          score: row.score,
          views: row.views,
        }
      }),
    mostActiveUsers: [...actionTotals.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([id, actions]) => ({
        id,
        name: activeById.get(id)?.name ?? 'Unknown user',
        reputation: activeById.get(id)?.reputation ?? 0,
        actions,
      })),
    generatedAt: new Date().toISOString(),
  }
}

/** Sums question/answer/comment/vote counts per author into one ranking. */
async function rankUsersByActions(limit) {
  const groups = await Promise.all([
    Question.aggregate([{ $group: { _id: '$author', n: { $sum: 1 } } }]).exec(),
    Answer.aggregate([{ $group: { _id: '$author', n: { $sum: 1 } } }]).exec(),
    Comment.aggregate([{ $group: { _id: '$author', n: { $sum: 1 } } }]).exec(),
    Vote.aggregate([{ $group: { _id: '$user', n: { $sum: 1 } } }]).exec(),
  ])

  const totals = new Map()
  for (const group of groups) {
    for (const row of group) {
      if (!row._id) continue
      const key = String(row._id)
      totals.set(key, (totals.get(key) ?? 0) + row.n)
    }
  }

  return [...totals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id, actions]) => ({ _id: id, actions }))
}
