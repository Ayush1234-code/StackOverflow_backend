import { Bookmark } from '../models/Bookmark.js'

/**
 * Batch lookup used to decorate a list of questions with `isBookmarked`.
 * Returns a Set of the question ids this user has bookmarked, so a list view
 * costs one query instead of one per row. Anonymous viewers get an empty Set.
 */
export async function getBookmarkedQuestionIds({ userId, questionIds }) {
  if (!userId || !Array.isArray(questionIds) || questionIds.length === 0) {
    return new Set()
  }

  const rows = await Bookmark.find({
    user: userId,
    question: { $in: questionIds },
  })
    .select('question')
    .lean()

  return new Set(rows.map((row) => String(row.question)))
}

/**
 * Bookmarks a question. Idempotent: bookmarking twice is a no-op rather than
 * a duplicate row or a 409, because the unique index is the real guarantee
 * and `upsert` already collapses the race.
 */
export async function addBookmark({ userId, questionId }) {
  await Bookmark.updateOne(
    { user: userId, question: questionId },
    { $setOnInsert: { user: userId, question: questionId } },
    { upsert: true },
  )
  return { bookmarked: true }
}

/** Removes a bookmark. Idempotent, so unbookmarking twice is also a no-op. */
export async function removeBookmark({ userId, questionId }) {
  await Bookmark.deleteOne({ user: userId, question: questionId })
  return { bookmarked: false }
}

/** Newest-first page of the questions a user has bookmarked. */
export async function listBookmarkedQuestions({ userId, skip, limit }) {
  const filter = { user: userId }
  const [rows, total] = await Promise.all([
    Bookmark.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate({ path: 'question', populate: { path: 'author' } }),
    Bookmark.countDocuments(filter),
  ])

  // A bookmark whose question was deleted should never reach the client.
  // deleteQuestionCascade clears these, but a defensive filter keeps a
  // half-finished cascade from rendering a broken card.
  const questions = rows.map((row) => row.question).filter(Boolean)

  return { questions, total }
}
