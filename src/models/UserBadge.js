import mongoose from 'mongoose'

const { Schema } = mongoose

/**
 * Proof that one user earned one badge, with the date it was earned.
 *
 * The unique (user, badge) index is what makes awarding idempotent: badges are
 * re-evaluated on every post/vote/accept, and the upsert in badgeService turns
 * a duplicate award into a no-op instead of a second row. `earnedAt` is only
 * set on first insert, so the date a badge was earned never drifts.
 */
const userBadgeSchema = new Schema(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    badge: {
      type: Schema.Types.ObjectId,
      ref: 'Badge',
      required: true,
    },
    earnedAt: { type: Date, default: Date.now, required: true },
    /**
     * The counters at the moment it was awarded, so a profile can show
     * "reached while you had 3 answers" without re-deriving history.
     */
    progress: {
      questions: { type: Number, default: 0 },
      answers: { type: Number, default: 0 },
      acceptedAnswers: { type: Number, default: 0 },
      answersWithScore: { type: Number, default: 0 },
      questionScore: { type: Number, default: 0 },
      answerScore: { type: Number, default: 0 },
      totalScore: { type: Number, default: 0 },
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

userBadgeSchema.index({ user: 1, badge: 1 }, { unique: true })
userBadgeSchema.index({ user: 1, earnedAt: -1 })

export const UserBadge = mongoose.model('UserBadge', userBadgeSchema)
