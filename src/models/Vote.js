import mongoose from 'mongoose'

const { Schema } = mongoose

/**
 * A single user's vote on a question or answer.
 * The unique compound index guarantees one vote per user per target,
 * which is what makes duplicate votes impossible.
 */
const voteSchema = new Schema(
  {
    targetType: {
      type: String,
      enum: {
        values: ['question', 'answer'],
        message: 'Unknown vote target: {VALUE}.',
      },
      required: true,
    },
    targetId: {
      type: Schema.Types.ObjectId,
      required: true,
    },
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    value: {
      type: Number,
      enum: {
        values: [1, -1],
        message: 'Vote value must be 1 or -1.',
      },
      required: true,
    },
  },
  { timestamps: true },
)

voteSchema.index({ targetType: 1, targetId: 1, user: 1 }, { unique: true })

export const Vote = mongoose.model('Vote', voteSchema)