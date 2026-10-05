import { Revision } from '../models/Revision.js'

/**
 * Edit history.
 *
 * Invariant: a question or answer's live document holds the *current* version,
 * and every version that has ever existed also exists as an immutable Revision
 * row. Nothing is ever updated in place, so history can never be rewritten.
 *
 * `recordInitialVersion` is called at creation time and `recordRevisionForEdit`
 * after each real edit, so the newest row in the history list is always exactly
 * what the live document currently shows — there is no "unsnapshotted" state,
 * and the original post is version 1 rather than a reconstruction.
 */

/**
 * Reserves the next version number and writes the snapshot for it.
 *
 * The unique (contentType, contentId, version) index is the authority here: two
 * concurrent edits both read the same "latest", and only one insert can win.
 * The loser simply retries and picks up the next number, so versions are always
 * gapless and never duplicated.
 */
async function writeVersion({ contentType, contentId, content, editor }) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const latest = await Revision.findOne({ contentType, contentId })
      .sort({ version: -1 })
      .select('version')
      .lean()
    const version = (latest?.version ?? 0) + 1

    try {
      const row = await Revision.create({
        contentType,
        contentId,
        version,
        title: contentType === 'question' ? content.title ?? null : null,
        body: content.body,
        tags: contentType === 'question' ? (content.tags ?? []) : null,
        editor: editor?._id ?? editor,
        savedAt: new Date(),
      })
      return row
    } catch (error) {
      // Another writer took this version number; recompute and try again.
      if (error?.code !== 11000 || attempt === 9) throw error
    }
  }
  throw new Error('Unreachable: writeVersion exhausted its attempts.')
}

/**
 * Writes the first snapshot when content is created.
 *
 * The live document already holds this content, so version 1 is exactly what a
 * reader sees the moment the post appears.
 */
export async function recordInitialVersion({ contentType, content, editor }) {
  const contentId = content._id ?? content.id
  const existing = await Revision.exists({ contentType, contentId, version: 1 })
  if (existing) return null
  return writeVersion({ contentType, contentId, content, editor })
}

/** True when an edit would actually change what readers see. */
export function hasContentChanged({ contentType, before, after }) {
  if (contentType === 'question' && before.title !== after.title) return true
  if (before.body !== after.body) return true
  if (contentType !== 'question') return false
  return JSON.stringify([...(before.tags ?? [])].sort()) !== JSON.stringify([...(after.tags ?? [])].sort())
}

/**
 * Snapshots the result of an edit, so the newest version in the history list is
 * always the live content.
 *
 * Called *after* the live document is saved: the previous version is already
 * stored as its own row, so nothing is lost by recording the new state last.
 * Re-saving identical text is not an edit and must not add history noise.
 *
 * @returns {Promise<number|null>} the new version number, or null if unchanged.
 */
export async function recordRevisionForEdit({ contentType, contentId, before, after, editor }) {
  const id = contentId ?? before._id ?? before.id
  if (!hasContentChanged({ contentType, before, after })) return null
  const row = await writeVersion({
    contentType,
    contentId: id,
    content: { title: after.title, body: after.body, tags: after.tags },
    editor,
  })
  return row.version
}

/** Paginated history for one item, newest version first. */
export async function listRevisions({ contentType, contentId, page, limit, skip }) {
  const filter = { contentType, contentId }
  const total = await Revision.countDocuments(filter)
  const rows = await Revision.find(filter)
    .sort({ version: -1 })
    .skip(skip)
    .limit(limit)
    .populate('editor')
    .lean()
  return { rows, total }
}

/** One specific version, for the "view this revision" panel. */
export async function getRevision({ contentType, contentId, version }) {
  return Revision.findOne({ contentType, contentId, version }).populate('editor').lean()
}

/** Latest stored version number, or 0 when there is no history yet. */
export async function currentVersion({ contentType, contentId }) {
  const latest = await Revision.findOne({ contentType, contentId })
    .sort({ version: -1 })
    .select('version')
    .lean()
  return latest?.version ?? 0
}

/** Removes history with the content it describes. Nothing is left dangling. */
export async function deleteRevisions({ contentType, contentIds }) {
  if (!contentIds?.length) return
  await Revision.deleteMany({ contentType, contentId: { $in: contentIds } })
}
