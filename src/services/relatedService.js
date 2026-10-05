import { Question } from '../models/Question.js'
import { notFoundError } from '../utils/AppError.js'

/**
 * Related questions, ranked by how many tags they share with the source
 * question, then by votes, then by recency.
 *
 * Uses the `{ tags: 1, createdAt: -1 }` index on Question for the tag match
 * instead of a text search, so the result stays cheap as the collection
 * grows. When *nothing* overlaps, it falls back to the most recent questions
 * so the section is never mysteriously empty. Questions that share no tag are
 * otherwise excluded entirely — an unrelated question is worse than no
 * suggestion at all.
 */
export async function findRelatedQuestions({ questionId, limit = 5 }) {
  const source = await Question.findById(questionId).select('tags').lean()
  if (!source) throw notFoundError('Question not found.')

  const tags = source.tags ?? []
  let questions = []

  if (tags.length > 0) {
    questions = await Question.aggregate([
      { $match: { _id: { $ne: source._id }, tags: { $in: tags } } },
      {
        $addFields: {
          sharedTags: {
            $size: { $setIntersection: ['$tags', tags] },
          },
        },
      },
      // Most shared tags first, then most upvoted, then newest.
      { $sort: { sharedTags: -1, voteScore: -1, createdAt: -1 } },
      { $limit: limit },
      {
        $lookup: {
          from: 'users',
          localField: 'author',
          foreignField: '_id',
          as: 'author',
        },
      },
      { $unwind: { path: '$author', preserveNullAndEmptyArrays: true } },
    ])
  }

  if (questions.length === 0) {
    questions = await Question.aggregate([
      { $match: { _id: { $ne: source._id } } },
      { $sort: { createdAt: -1 } },
      { $limit: limit },
      {
        $lookup: {
          from: 'users',
          localField: 'author',
          foreignField: '_id',
          as: 'author',
        },
      },
      { $unwind: { path: '$author', preserveNullAndEmptyArrays: true } },
    ])
  }

  return questions.map(withVirtualId)
}

/**
 * Aggregation pipelines return plain objects, so they miss the `id` virtual
 * that serializeQuestion reads. Re-attach it rather than teaching the
 * serializer about two different shapes. (The nested `author` needs the same
 * treatment, but serializeUser already falls back to `_id` for that.)
 */
function withVirtualId(row) {
  return { ...row, id: String(row._id) }
}
