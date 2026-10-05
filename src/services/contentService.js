import { Answer } from '../models/Answer.js'
import { Bookmark } from '../models/Bookmark.js'
import { Comment } from '../models/Comment.js'
import { Notification } from '../models/Notification.js'
import { Question } from '../models/Question.js'
import { Report } from '../models/Report.js'
import { Tag } from '../models/Tag.js'
import { Vote } from '../models/Vote.js'
import { badRequestError, notFoundError } from '../utils/AppError.js'
import { normalizeTags } from '../utils/tags.js'
import { evaluateBadges } from './badgeService.js'
import { notifyAnswerAccepted } from './notificationService.js'
import { REP_ANSWER_ACCEPTED, applyReputation } from './reputationService.js'
import { deleteRevisions } from './revisionService.js'

/** Keeps the Tag collection in sync with tags used on questions. */
export async function syncTags(tags, delta) {
  const normalized = normalizeTags(tags)
  if (!Array.isArray(normalized) || normalized.length === 0) return

  await Promise.all(
    normalized.map((tag) =>
      delta > 0
        ? Tag.updateOne(
            { name: tag },
            { $setOnInsert: { name: tag }, $inc: { count: delta } },
            { upsert: true },
          )
        : // Decrements must never create a tag just to record a negative count.
          Tag.updateOne({ name: tag }, { $inc: { count: delta } }),
    ),
  )
}

/**
 * Removes an answer and everything attached to it (comments, votes and
 * reports), then keeps the parent question's counters in sync — including
 * clearing acceptedAnswerId if the deleted answer was the accepted one.
 *
 * `preserveReports` exists for the same reason as its question counterpart: when
 * a moderator removes reported content, the report row has to survive so the
 * audit trail records that the content was removed rather than silently
 * disappearing along with the report that pointed at it.
 */
export async function deleteAnswerCascade(answerId, { preserveReports = false } = {}) {
  const answer = await Answer.findById(answerId).lean()
  if (!answer) throw notFoundError('Answer not found.')

  await Answer.deleteOne({ _id: answerId })

  const update = { $inc: { answerCount: -1 } }
  if (answer.isAccepted) update.$set = { acceptedAnswerId: null }
  await Question.updateOne({ _id: answer.question }, update)
  // The counter is never allowed below zero.
  await Question.updateOne(
    { _id: answer.question, answerCount: { $lt: 0 } },
    { $set: { answerCount: 0 } },
  )

  await Promise.all([
    Comment.deleteMany({ answer: answerId }),
    Vote.deleteMany({ targetType: 'answer', targetId: answerId }),
    ...(preserveReports ? [] : [Report.deleteMany({ contentType: 'answer', contentId: answerId })]),
    // History and bell entries would otherwise point at deleted content.
    deleteRevisions({ contentType: 'answer', contentIds: [answerId] }),
    Notification.deleteMany({ $or: [{ answer: answerId }, { targetId: answerId }] }),
  ])
}

/**
 * Totally removes a question and everything attached to it.
 *
 * `preserveReports` is used by moderation: when a moderator removes reported
 * content, the report row must survive so the audit trail records *that the
 * content was removed*, not merely that the report vanished with it.
 */
export async function deleteQuestionCascade(questionId, { preserveReports = false } = {}) {
  const question = await Question.findByIdAndDelete(questionId).lean()
  if (!question) throw notFoundError('Question not found.')

  const answerIds = await Answer.find({ question: questionId }).distinct('_id')
  if (answerIds.length) {
    await Answer.deleteMany({ _id: { $in: answerIds } })
  }

  const affectedTargets = [
    { targetType: 'question', targetId: questionId },
    ...answerIds.map((answerId) => ({ targetType: 'answer', targetId: answerId })),
  ]

  await Promise.all([
    Comment.deleteMany({ $or: [{ question: questionId }, { answer: { $in: answerIds } }] }),
    ...(preserveReports
      ? []
      : [
          Report.deleteMany({
            $or: affectedTargets.map(({ targetType, targetId }) => ({ contentType: targetType, contentId: targetId })),
          }),
        ]),
    Vote.deleteMany({
      $or: affectedTargets.map(({ targetType, targetId }) => ({ targetType, targetId })),
    }),
    // Nobody can keep a bookmark pointing at a question that no longer exists.
    Bookmark.deleteMany({ question: questionId }),
    // Edit history belongs to the content it describes. Deleted with the
    // content rather than kept, so nothing is left pointing at a dead page.
    deleteRevisions({ contentType: 'question', contentIds: [questionId] }),
    deleteRevisions({ contentType: 'answer', contentIds: answerIds }),
    // The bell must not link to a page that no longer exists.
    Notification.deleteMany({
      $or: [{ question: questionId }, ...(answerIds.length ? [{ answer: { $in: answerIds } }] : [])],
    }),
  ])

  await syncTags(question.tags, -1)
}

/**
 * Marks an answer as accepted. The question author or an admin may do this.
 * Mimics the mock's idempotent behaviour: accepting an already-accepted
 * answer is a no-op (returns accepted: true). Accepting a new answer grants
 * +15 reputation and takes +15 away from the previously accepted answer.
 */
export async function acceptAnswer({ question, answerId, user }) {
  const isAuthor = String(question.author._id ?? question.author) === String(user._id ?? user)
  const isAdmin = user.role === 'admin'
  if (!isAuthor && !isAdmin) {
    throw badRequestError('Only the question author or an admin can accept an answer.')
  }

  const answer = await Answer.findById(answerId).lean()
  if (!answer || String(answer.question) !== String(question._id)) {
    throw notFoundError('Answer not found on this question.')
  }

  if (answer.isAccepted) {
    return { accepted: true, alreadyAccepted: true }
  }

  const previouslyAcceptedId = question.acceptedAnswerId ? String(question.acceptedAnswerId) : null

  await Answer.updateOne({ _id: answerId }, { $set: { isAccepted: true, acceptedAt: new Date() } })
  await Question.updateOne({ _id: question._id }, { $set: { acceptedAnswerId: answerId } })

  // The author of an accepted answer earns REP_ANSWER_ACCEPTED. The amount
  // comes from the reputation service's rules, never from the request.
  if (String(answer.author) !== String(user._id)) {
    await applyReputation({
      userId: answer.author,
      delta: REP_ANSWER_ACCEPTED,
      reason: 'answer_accepted',
      actorId: user._id ?? user,
      targetType: 'answer',
      targetId: answer._id,
    })
    await notifyAnswerAccepted({ question, answer, actor: user })
  }

  if (previouslyAcceptedId && previouslyAcceptedId !== String(answerId)) {
    const previous = await Answer.findById(previouslyAcceptedId).select('author')
    if (previous) {
      await Answer.updateOne(
        { _id: previouslyAcceptedId },
        { $set: { isAccepted: false, acceptedAt: null } },
      )
      // Taking the acceptance away removes exactly what it granted.
      if (String(previous.author) !== String(user._id)) {
        await applyReputation({
          userId: previous.author,
          delta: -REP_ANSWER_ACCEPTED,
          reason: 'answer_unaccepted',
          actorId: user._id ?? user,
          targetType: 'answer',
          targetId: previous._id,
        })
      }
      await evaluateBadges(previous.author)
    }
  }

  // Acceptance changes what this contributor has done, so re-check badges.
  await evaluateBadges(answer.author)

  return { accepted: true }
}
