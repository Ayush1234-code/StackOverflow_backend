import mongoose from 'mongoose'

const { Schema } = mongoose

/**
 * One user's bookmark of one question.
 *
 * Stored as its own document rather than an array on User so a user can
 * bookmark an unbounded number of questions without growing a single
 * document past the 16MB limit. The unique compound index is the database
 * level guarantee that the same question can never be bookmarked twice.
 */
const bookmarkSchema = new Schema(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    question: {
      type: Schema.Types.ObjectId,
      ref: 'Question',
      required: true,
    },
  },
  { timestamps: true },
)

bookmarkSchema.index({ user: 1, question: 1 }, { unique: true })
// Serves the bookmarks page, which always lists newest first.
bookmarkSchema.index({ user: 1, createdAt: -1 })

export const Bookmark = mongoose.model('Bookmark', bookmarkSchema)
