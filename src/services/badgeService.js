import { Answer } from '../models/Answer.js'
import { Badge } from '../models/Badge.js'
import { Question } from '../models/Question.js'
import { UserBadge } from '../models/UserBadge.js'

/**
 * Badges are awarded from real database counters, never from anything a client
 * sends. `ensureBadgeCatalogue` seeds the definition collection and
 * `evaluateBadges` re-checks a user's thresholds after every activity event.
 *
 * Awarding is idempotent via the unique (user, badge) index: re-evaluating is
 * cheap and always safe to call, and a badge that is already held keeps its
 * original earnedAt.
 */

export const BADGE_DEFINITIONS = [
  {
    key: 'first-question',
    name: 'First Question',
    description: 'Asked your first question.',
    tier: 'bronze',
    order: 10,
    criteria: { questions: 1 },
  },
  {
    key: 'first-answer',
    name: 'First Answer',
    description: 'Posted your first answer.',
    tier: 'bronze',
    order: 20,
    criteria: { answers: 1 },
  },
  {
    key: 'accepted-answer',
    name: 'Accepted Answer',
    description: 'Wrote an answer that the asker accepted.',
    tier: 'bronze',
    order: 30,
    criteria: { acceptedAnswers: 1 },
  },
  {
    key: 'curious',
    name: 'Curious',
    description: 'Asked 5 questions.',
    tier: 'bronze',
    order: 40,
    criteria: { questions: 5 },
  },
  {
    key: 'good-answer',
    name: 'Good Answer',
    description: 'Posted an answer that scored 5 or more votes.',
    tier: 'silver',
    order: 50,
    criteria: { answersWithScore: 1 },
  },
  {
    key: 'helpful-developer',
    name: 'Helpful Developer',
    description: 'Earned 25 total votes across your questions and answers.',
    tier: 'silver',
    order: 60,
    criteria: { totalScore: 25 },
  },
  {
    key: 'accepted-three',
    name: 'Accepted x3',
    description: 'Wrote three answers that were accepted.',
    tier: 'silver',
    order: 70,
    criteria: { acceptedAnswers: 3 },
  },
  {
    key: 'popular-question',
    name: 'Popular Question',
    description: 'Wrote a question that reached 10 votes.',
    tier: 'silver',
    order: 80,
    criteria: { questionScore: 10 },
  },
  {
    key: 'active-contributor',
    name: 'Active Contributor',
    description: 'Asked 5 questions and posted 10 answers.',
    tier: 'gold',
    order: 90,
    criteria: { questions: 5, answers: 10 },
  },
  {
    key: 'trusted-voice',
    name: 'Trusted Voice',
    description: 'Earned 100 total votes across your questions and answers.',
    tier: 'gold',
    order: 100,
    criteria: { totalScore: 100 },
  },
]

let catalogueSeed = null

/**
 * Inserts any badge definitions that are missing. Safe to call repeatedly.
 *
 * Everything that reads the catalogue goes through here, so a fresh database
 * (first run, or a test suite that wipes collections) is always seeded, while a
 * warm database costs a single cheap count instead of ten upserts.
 */
export async function ensureBadgeCatalogue() {
  if (catalogueSeed) return catalogueSeed

  catalogueSeed = (async () => {
    const present = await Badge.countDocuments({ key: { $in: BADGE_DEFINITIONS.map((b) => b.key) } })
    if (present >= BADGE_DEFINITIONS.length) return
    await Promise.all(
      BADGE_DEFINITIONS.map((badge) =>
        Badge.updateOne(
          { key: badge.key },
          { $setOnInsert: badge },
          { upsert: true },
        ),
      ),
    )
  })().catch((error) => {
    // Allow a later call to retry instead of caching the failure forever.
    catalogueSeed = null
    throw error
  })

  return catalogueSeed
}

/**
 * The badge definitions, always sorted for display. Seeds on first use so no
 * caller has to remember to seed before evaluating or listing badges.
 */
async function readCatalogue() {
  await ensureBadgeCatalogue()
  return Badge.find().sort({ order: 1 }).lean()
}

/**
 * Counts everything the badge criteria need, in one round trip per collection.
 * These are live database totals, so a deleted question or answer correctly
 * stops counting.
 */
export async function computeBadgeStats(userId) {
  const uid = userId._id ?? userId
  const [questionRow, answerRow] = await Promise.all([
    Question.aggregate([
      { $match: { author: uid } },
      {
        $group: {
          _id: null,
          questions: { $sum: 1 },
          // Max single-question score, so "Popular Question" means one hit
          // question, not the sum of everything ever asked.
          questionScore: { $max: '$voteScore' },
          // Total across all questions, for the aggregate score badges.
          questionScoreTotal: { $sum: '$voteScore' },
        },
      },
    ]),
    Answer.aggregate([
      { $match: { author: uid } },
      {
        $group: {
          _id: null,
          answers: { $sum: 1 },
          acceptedAnswers: { $sum: { $cond: ['$isAccepted', 1, 0] } },
          // Answers that ever crossed the score threshold (voteScore >= 5).
          answersWithScore: { $sum: { $cond: [{ $gte: ['$voteScore', 5] }, 1, 0] } },
          answerScore: { $sum: '$voteScore' },
        },
      },
    ]),
  ])

  const q = questionRow[0] ?? {}
  const a = answerRow[0] ?? {}
  const questionScoreTotal = q.questionScoreTotal ?? 0

  return {
    questions: q.questions ?? 0,
    questionScore: q.questionScore ?? 0,
    questionScoreTotal,
    answers: a.answers ?? 0,
    acceptedAnswers: a.acceptedAnswers ?? 0,
    answersWithScore: a.answersWithScore ?? 0,
    answerScore: a.answerScore ?? 0,
    totalScore: questionScoreTotal + (a.answerScore ?? 0),
  }
}

/** True when every threshold in a badge's criteria is met. */
export function meetsCriteria(criteria, stats) {
  return Object.entries(criteria ?? {}).every(([key, threshold]) => {
    if (!threshold) return true
    return (stats[key] ?? 0) >= threshold
  })
}

/**
 * Re-evaluates every badge for one user and awards any newly earned ones.
 *
 * @returns {Promise<Badge[]>} badges awarded by this particular call.
 */
export async function evaluateBadges(userId) {
  const uid = userId?._id ?? userId
  if (!uid) return []

  const [badges, stats] = await Promise.all([
    readCatalogue(),
    computeBadgeStats(uid),
  ])

  const earned = badges.filter((badge) => meetsCriteria(badge.criteria, stats))
  if (earned.length === 0) return []

  const newlyAwarded = []
  await Promise.all(
    earned.map(async (badge) => {
      try {
        // upsert + setOnInsert means an existing award keeps its original
        // earnedAt and its original progress snapshot.
        await UserBadge.updateOne(
          { user: uid, badge: badge._id },
          { $setOnInsert: { user: uid, badge: badge._id, earnedAt: new Date(), progress: stats } },
          { upsert: true },
        )
      } catch (error) {
        if (error?.code !== 11000) throw error
      }
    }),
  )

  // Awarded badges, for callers that want to tell the user they earned one.
  return earned
}

/** Every badge with whether the user has earned it and when. */
export async function listBadgesForUser(userId) {
  const uid = userId?._id ?? userId ?? null
  const [badges, held] = await Promise.all([
    readCatalogue(),
    // No viewer means no earned state; querying with a null user would be a
    // pointless round trip that can never match.
    uid ? UserBadge.find({ user: uid }).lean() : [],
  ])
  const heldByBadge = new Map(held.map((row) => [String(row.badge), row]))
  return badges.map((badge) => {
    const row = heldByBadge.get(String(badge._id))
    return {
      key: badge.key,
      name: badge.name,
      description: badge.description,
      tier: badge.tier,
      criteria: badge.criteria,
      earned: Boolean(row),
      earnedAt: row ? row.earnedAt : null,
    }
  })
}

/** Just the badges a user has earned, newest first (for profile display). */
export async function listEarnedBadges(userId) {
  const rows = await UserBadge.find({ user: userId })
    .sort({ earnedAt: -1, _id: -1 })
    .populate('badge')
    .lean()
  return rows
    .filter((row) => row.badge)
    .map((row) => ({
      key: row.badge.key,
      name: row.badge.name,
      description: row.badge.description,
      tier: row.badge.tier,
      earnedAt: row.earnedAt,
    }))
}
