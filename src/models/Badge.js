import mongoose from 'mongoose'

const { Schema } = mongoose

/**
 * A badge definition — the catalogue, not the award.
 *
 * Criteria are declarative counters so badgeService can evaluate them from real
 * database totals rather than trusting a client. `tier` drives the icon and
 * colour on the frontend so a new badge needs no component changes.
 */
const badgeSchema = new Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
    },
    name: { type: String, required: true, maxlength: 60 },
    description: { type: String, required: true, maxlength: 200 },
    tier: {
      type: String,
      enum: ['bronze', 'silver', 'gold'],
      default: 'bronze',
    },
    /** Threshold form: each counter must be >= its value. */
    criteria: {
      questions: { type: Number, default: 0 },
      answers: { type: Number, default: 0 },
      acceptedAnswers: { type: Number, default: 0 },
      answersWithScore: { type: Number, default: 0 },
      questionScore: { type: Number, default: 0 },
      answerScore: { type: Number, default: 0 },
      totalScore: { type: Number, default: 0 },
    },
    /** Relative display order; higher tiers/later milestones sort later. */
    order: { type: Number, default: 0 },
  },
  { timestamps: true },
)

badgeSchema.index({ order: 1 })

export const Badge = mongoose.model('Badge', badgeSchema)
