import mongoose from 'mongoose'

const { Schema } = mongoose

const commentSchema = new Schema(
  {
    question: {
      type: Schema.Types.ObjectId,
      ref: 'Question',
      required: true,
    },
    answer: {
      type: Schema.Types.ObjectId,
      ref: 'Answer',
      default: null,
    },
    author: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    body: {
      type: String,
      required: [true, 'Comment body is required.'],
      trim: true,
      minlength: [2, 'Comment must be at least 2 characters.'],
      maxlength: [600, 'Comment must be at most 600 characters.'],
    },
  },
  { timestamps: true },
)

commentSchema.index({ question: 1, createdAt: 1 })
commentSchema.index({ answer: 1, createdAt: 1 })
commentSchema.index({ author: 1, createdAt: -1 })

export const Comment = mongoose.model('Comment', commentSchema)