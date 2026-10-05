import mongoose from 'mongoose'

const { Schema } = mongoose

/**
 * An immutable audit row for every reputation change.
 *
 * `User.reputation` stays a fast denormalized total for sorting, but on its own
 * it cannot explain *why* a number is what it is. This ledger is the source of
 * truth: it is append-only (no route ever updates or deletes a row), so the
 * total can always be re-derived and audited, and a user can never hand-edit
 * their own reputation because nothing reads a reputation value from a request
 * body — the delta is always computed by reputationService from the event that
 * actually happened.
 */
const reputationEventSchema = new Schema(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    /** Applied change, after the zero floor is taken into account. */
    delta: { type: Number, required: true },
    /** Reputation the user had before, and has after, this event. */
    reputationBefore: { type: Number, required: true },
    reputationAfter: { type: Number, required: true, min: 0 },
    /** Machine-readable cause, e.g. 'question_upvoted'. */
    reason: {
      type: String,
      required: true,
      enum: {
        values: [
          'question_upvoted',
          'question_downvoted',
          'answer_upvoted',
          'answer_downvoted',
          'answer_accepted',
          'answer_unaccepted',
          'daily_visit',
        ],
        message: 'Unknown reputation reason: {VALUE}.',
      },
    },
    /** Who caused it — the voter, or the question author who accepted. */
    actor: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    targetType: {
      type: String,
      enum: ['question', 'answer', null],
      default: null,
    },
    targetId: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

// The profile's "recent reputation" list.
reputationEventSchema.index({ user: 1, createdAt: -1 })
// Lets a vote/acceptance be traced back to the content that earned it.
reputationEventSchema.index({ targetType: 1, targetId: 1 })

export const ReputationEvent = mongoose.model('ReputationEvent', reputationEventSchema)
