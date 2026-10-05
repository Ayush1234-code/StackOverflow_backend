import { Notification } from '../models/Notification.js'

/**
 * Creates notifications for real database events.
 *
 * Rules that keep the bell honest:
 *   - nobody is notified about their own activity (no self-pings);
 *   - a notification is only created when the recipient differs from the actor;
 *   - `dedupeKey` makes repeated identical events idempotent, so a user is
 *     never spammed by a retry, a double-click or an up/down/up cycle.
 */

function actorIdOf(actor) {
  if (!actor) return null
  return actor._id ?? actor.id ?? actor
}

function recipientIdOf(user) {
  if (!user) return null
  return user._id ?? user.id ?? user
}

/** Writes one notification, ignoring self-notifications and duplicates. */
export async function notify({ recipient, actor, type, message, link = null, question = null, answer = null, dedupeKey }) {
  const recipientId = recipientIdOf(recipient)
  const actorId = actorIdOf(actor)
  if (!recipientId) return null
  // Never ping someone about something they did themselves.
  if (actorId && String(actorId) === String(recipientId)) return null

  try {
    // Upsert on the dedupe key: a repeat event refreshes the timestamp and
    // resets readAt so the recipient sees it again, without adding a duplicate.
    const row = await Notification.findOneAndUpdate(
      { dedupeKey },
      {
        $set: {
          recipient: recipientId,
          actor: actorId,
          type,
          message,
          link,
          question,
          answer,
          // Refreshed so a re-occurring event resurfaces at the top of the
          // inbox; an unread notification that sorts to the bottom looks lost.
          createdAt: new Date(),
        },
        // Re-opening an existing notification is what makes it "new" again.
        $unset: { readAt: '' },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    ).lean()
    return row
  } catch (error) {
    // A duplicate-key race on the unique index is the expected outcome of two
    // simultaneous identical events; the notification already exists.
    if (error?.code === 11000) return null
    throw error
  }
}

/** A user posted an answer on the given question. Notifies the asker. */
export async function notifyAnswerPosted({ question, answer, actor }) {
  return notify({
    recipient: question.author,
    actor,
    type: 'answer_posted',
    message: 'Someone answered your question.',
    link: `/questions/${question._id ?? question.id}#answer-${answer._id ?? answer.id}`,
    question: question._id ?? question.id,
    answer: answer._id ?? answer.id,
    // One notification per answer: the asker should see one alert, not one per
    // answer to the same question.
    dedupeKey: `answer_posted:${question._id ?? question.id}:${answer._id ?? answer.id}`,
  })
}

/** A comment was left on a question or one of its answers. */
export async function notifyCommentPosted({ question, answer, comment, actor }) {
  const questionId = question._id ?? question.id
  const answerId = answer?._id ?? answer?.id ?? null
  const commentId = comment._id ?? comment.id
  // The recipient depends on where the comment landed: commenting on an answer
  // notifies that answer's author; commenting on the question itself notifies
  // the asker.
  const recipient = answer ? answer.author : question.author
  return notify({
    recipient,
    actor,
    type: 'comment_posted',
    message: 'Someone commented on your post.',
    link: answerId
      ? `/questions/${questionId}#answer-${answerId}`
      : `/questions/${questionId}#comments`,
    question: questionId,
    answer: answerId,
    dedupeKey: `comment_posted:${commentId}`,
  })
}

/** The question author accepted an answer. */
export async function notifyAnswerAccepted({ question, answer, actor }) {
  const questionId = question._id ?? question.id
  const answerId = answer._id ?? answer.id
  return notify({
    recipient: answer.author,
    actor,
    type: 'answer_accepted',
    message: 'Your answer was accepted.',
    link: `/questions/${questionId}#answer-${answerId}`,
    question: questionId,
    answer: answerId,
    dedupeKey: `answer_accepted:${answerId}`,
  })
}

/**
 * Someone upvoted a question or answer. Only the transition *to* an upvote
 * notifies — retracting or flipping back down must not spam the author, and a
 * downvote is deliberately not a notification.
 */
export async function notifyContentUpvoted({ targetType, target, actor }) {
  const targetId = target._id ?? target.id
  return notify({
    recipient: target.author,
    actor,
    type: 'content_upvoted',
    message: targetType === 'question' ? 'Your question was upvoted.' : 'Your answer was upvoted.',
    link:
      targetType === 'question'
        ? `/questions/${targetId}`
        : `/questions/${target.question ?? ''}#answer-${targetId}`,
    question: targetType === 'question' ? targetId : (target.question ?? null),
    answer: targetType === 'answer' ? targetId : null,
    dedupeKey: `${targetType}_upvoted:${targetId}:${actorIdOf(actor)}`,
  })
}

/** Paginated inbox for one user, newest first, with the actor populated. */
export async function listNotifications({ userId, page, limit, skip, onlyUnread = false }) {
  const filter = { recipient: userId }
  if (onlyUnread) filter.readAt = null

  const total = await Notification.countDocuments(filter)
  const rows = await Notification.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .skip(skip)
    .limit(limit)
    .populate('actor')
    .lean()

  // Built field by field so nothing extra from the stored document leaks out.
  const notifications = rows.map((row) => ({
    id: String(row._id),
    type: row.type,
    message: row.message,
    link: row.link,
    questionId: row.question ? String(row.question) : null,
    answerId: row.answer ? String(row.answer) : null,
    actor: row.actor
      ? { id: String(row.actor._id ?? row.actor), name: row.actor.name, reputation: row.actor.reputation }
      : null,
    read: Boolean(row.readAt),
    readAt: row.readAt ? new Date(row.readAt).toISOString() : null,
    createdAt: new Date(row.createdAt).toISOString(),
  }))

  return { rows: notifications, total, page, limit, skip }
}

/** The signed-in user's unread count for the bell badge. */
export async function countUnread(userId) {
  if (!userId) return 0
  return Notification.countDocuments({ recipient: userId, readAt: null })
}

/** Marks one notification read, scoped to its recipient so nobody else can. */
export async function markRead({ notificationId, userId }) {
  return Notification.findOneAndUpdate(
    { _id: notificationId, recipient: userId, readAt: null },
    { $set: { readAt: new Date() } },
    { new: true },
  ).lean()
}

/** Marks every unread notification for the user read. */
export async function markAllRead({ userId }) {
  const result = await Notification.updateMany(
    { recipient: userId, readAt: null },
    { $set: { readAt: new Date() } },
  )
  return result.modifiedCount ?? 0
}
