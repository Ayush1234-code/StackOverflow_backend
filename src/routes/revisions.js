import { Router } from 'express'
import { param } from 'express-validator'

import { optionalAuth } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { Answer } from '../models/Answer.js'
import { Question } from '../models/Question.js'
import { currentVersion, getRevision, listRevisions } from '../services/revisionService.js'
import { notFoundError } from '../utils/AppError.js'
import { asyncHandler, pageMeta, pagination, toIso } from '../utils/helpers.js'

const router = Router()

/** Confirms the content exists before any history is served for it. */
async function assertExists(contentType, contentId) {
  const Model = contentType === 'question' ? Question : Answer
  const exists = await Model.exists({ _id: contentId })
  if (!exists) {
    throw notFoundError(contentType === 'question' ? 'Question not found.' : 'Answer not found.')
  }
}

/** Strips internal fields and normalises the timestamps. */
function serializeRevision(row) {
  // `editor` is populated by the service, but a deleted account must not break
  // the history list, so fall back rather than throwing on null.
  const editor = row.editor
  return {
    id: String(row._id),
    version: row.version,
    title: row.title,
    body: row.body,
    tags: row.tags,
    editor: editor
      ? {
          id: String(editor._id ?? editor),
          name: editor.name ?? 'Deleted user',
          reputation: editor.reputation ?? 0,
        }
      : null,
    savedAt: toIso(row.savedAt ?? row.createdAt),
  }
}

/** Builds the identical handler for questions and answers. */
function historyHandlers(contentType, paramName) {
  return {
    /** GET /:id/history — version list, newest first. */
    list: asyncHandler(async (req, res) => {
      const contentId = req.params[paramName]
      await assertExists(contentType, contentId)
      const { page, limit, skip } = pagination(req.query, { defaultLimit: 20, maxLimit: 50 })
      const [{ rows, total }, latest] = await Promise.all([
        listRevisions({ contentType, contentId, page, limit, skip }),
        currentVersion({ contentType, contentId }),
      ])
      const { currentPage, totalPages } = pageMeta(total, page, limit)

      return res.json({
        revisions: rows.map(serializeRevision),
        // Lets the UI mark the row that matches the live post without a second
        // request, even when the live version is not on this page.
        currentVersion: latest,
        page: currentPage,
        pageSize: limit,
        total,
        totalPages,
      })
    }),

    /** GET /:id/history/:version — one stored version in full. */
    show: asyncHandler(async (req, res) => {
      const contentId = req.params[paramName]
      const version = Number.parseInt(req.params.version, 10)
      const row = await getRevision({ contentType, contentId, version })
      if (!row) throw notFoundError(`Revision ${version} not found.`)
      return res.json({ revision: serializeRevision(row) })
    }),
  }
}

// Must be registered before /:questionId/... style routes below.
router.get(
  '/questions/:questionId/history',
  optionalAuth,
  validate([param('questionId').isMongoId().withMessage('Invalid question id.')]),
  historyHandlers('question', 'questionId').list,
)

router.get(
  '/questions/:questionId/history/:version',
  optionalAuth,
  validate([
    param('questionId').isMongoId().withMessage('Invalid question id.'),
    param('version').isInt({ min: 1 }).withMessage('Invalid version number.'),
  ]),
  historyHandlers('question', 'questionId').show,
)

router.get(
  '/answers/:answerId/history',
  optionalAuth,
  validate([param('answerId').isMongoId().withMessage('Invalid answer id.')]),
  historyHandlers('answer', 'answerId').list,
)

router.get(
  '/answers/:answerId/history/:version',
  optionalAuth,
  validate([
    param('answerId').isMongoId().withMessage('Invalid answer id.'),
    param('version').isInt({ min: 1 }).withMessage('Invalid version number.'),
  ]),
  historyHandlers('answer', 'answerId').show,
)

export default router
