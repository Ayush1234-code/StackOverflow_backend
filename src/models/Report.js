import mongoose from 'mongoose'

const { Schema } = mongoose

/**
 * A user-submitted report about a piece of content.
 *
 * The row keeps a frozen `contentSummary` because the reported content can be
 * deleted before a moderator reads the queue — the queue must still explain what
 * was reported. `status` distinguishes the two legitimate outcomes of a review
 * ("we removed it" vs "this was fine"), which is what makes the audit trail
 * meaningful rather than just "somebody clicked a button".
 */
const reportSchema = new Schema(
  {
    contentType: {
      type: String,
      enum: {
        values: ['question', 'answer', 'comment'],
        message: 'Unknown content type: {VALUE}.',
      },
      required: true,
    },
    contentId: {
      type: Schema.Types.ObjectId,
      required: true,
    },
    contentSummary: { type: String, default: '', maxlength: [300, 'Summary must be at most 300 characters.'] },
    reason: {
      type: String,
      required: true,
      trim: true,
      minlength: [3, 'Reason must be at least 3 characters.'],
      maxlength: [100, 'Reason must be at most 100 characters.'],
    },
    details: { type: String, default: '', maxlength: [1000, 'Details must be at most 1000 characters.'] },
    reportedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    status: {
      type: String,
      enum: {
        values: ['open', 'resolved', 'dismissed'],
        message: 'Unknown report status: {VALUE}.',
      },
      default: 'open',
    },
    /** True when resolving the report also removed the reported content. */
    contentRemoved: { type: Boolean, default: false },
    /** A short moderator note explaining the decision. */
    resolutionNote: { type: String, default: '', maxlength: [500, 'Notes must be at most 500 characters.'] },
    resolvedAt: { type: Date, default: null },
    resolvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
)

// The moderation queue: open reports first, newest first.
reportSchema.index({ status: 1, createdAt: -1 })
// "Has this already been reported?" — used to stop report spam.
reportSchema.index({ contentType: 1, contentId: 1 })
reportSchema.index({ reportedBy: 1, createdAt: -1 })

export const Report = mongoose.model('Report', reportSchema)
