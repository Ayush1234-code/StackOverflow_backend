import mongoose from 'mongoose'

const { Schema } = mongoose

/**
 * One notification delivered to one user about one event.
 *
 * Stored as documents (not an array on User) so the bell can page through an
 * unbounded history cheaply, and so an unread count is a single indexed
 * `countDocuments` rather than an in-memory scan of a growing array.
 *
 * `dedupeKey` is what stops a user being pinged repeatedly for the same thing:
 * e.g. upvoting, retracting and upvoting the same answer again updates the one
 * existing notification instead of adding three.
 */
const notificationSchema = new Schema(
  {
    recipient: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    /** Who caused it. Null for system events. */
    actor: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    type: {
      type: String,
      required: true,
      enum: {
        values: ['answer_posted', 'comment_posted', 'answer_accepted', 'content_upvoted'],
        message: 'Unknown notification type: {VALUE}.',
      },
    },
    /** Rendered on the backend so the bell never has to invent copy. */
    message: { type: String, required: true, maxlength: 300 },
    /** Deep link target for the bell, e.g. /questions/<id>#answer-<id>. */
    link: { type: String, default: null, maxlength: 300 },
    question: { type: Schema.Types.ObjectId, ref: 'Question', default: null },
    answer: { type: Schema.Types.ObjectId, ref: 'Answer', default: null },
    readAt: { type: Date, default: null },
    /** Unique per logical notification so retries cannot double-notify. */
    dedupeKey: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

notificationSchema.index({ recipient: 1, createdAt: -1 })
// Serves the unread badge count without scanning read notifications.
notificationSchema.index({ recipient: 1, readAt: 1 })
// The dedupe guarantee. Partial so a future null-dedupe event is not blocked.
notificationSchema.index(
  { dedupeKey: 1 },
  { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } },
)

export const Notification = mongoose.model('Notification', notificationSchema)
