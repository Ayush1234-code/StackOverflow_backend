import mongoose from 'mongoose'

const { Schema } = mongoose

const answerSchema = new Schema(
  {
    question: {
      type: Schema.Types.ObjectId,
      ref: 'Question',
      required: true,
    },
    author: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    body: {
      type: String,
      required: [true, 'Answer body is required.'],
      trim: true,
      minlength: [15, 'Please write an answer of at least 15 characters.'],
      maxlength: [30000, 'Answer must be at most 30000 characters.'],
    },
    voteScore: { type: Number, default: 0 },
    isAccepted: { type: Boolean, default: false },
    acceptedAt: { type: Date, default: null },
  },
  { timestamps: true },
)

answerSchema.index({ question: 1, isAccepted: -1, createdAt: 1 })
answerSchema.index({ author: 1, createdAt: -1 })

export const Answer = mongoose.model('Answer', answerSchema)