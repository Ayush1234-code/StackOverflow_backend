import mongoose from 'mongoose'

const { Schema } = mongoose

/**
 * An immutable snapshot of one version of a question or answer.
 *
 * Every save of content writes a new row here *before* the live document is
 * overwritten, and rows are never updated or deleted. That is what makes the
 * history trustworthy: version N is exactly what a reader would have seen at
 * that moment, and no later edit can rewrite it.
 *
 * The unique (contentType, contentId, version) index guarantees a version
 * number can never be reused or duplicated, even if two edits race.
 */
const revisionSchema = new Schema(
  {
    contentType: {
      type: String,
      required: true,
      enum: {
        values: ['question', 'answer'],
        message: 'Unknown content type: {VALUE}.',
      },
    },
    contentId: { type: Schema.Types.ObjectId, required: true },
    /** 1-based, monotonically increasing per content item. */
    version: { type: Number, required: true, min: 1 },
    /** Questions only — null on answer revisions. */
    title: { type: String, default: null },
    body: { type: String, required: true },
    /** Questions only — null on answer revisions. */
    tags: { type: [String], default: null },
    /** Who produced this version (the author, or an admin editing). */
    editor: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    /** When this version was saved. Mirrors the revision row's createdAt. */
    savedAt: { type: Date, default: Date.now, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

revisionSchema.index({ contentType: 1, contentId: 1, version: 1 }, { unique: true })
// Serves the history list, which is always newest version first.
revisionSchema.index({ contentType: 1, contentId: 1, version: -1 })

export const Revision = mongoose.model('Revision', revisionSchema)
