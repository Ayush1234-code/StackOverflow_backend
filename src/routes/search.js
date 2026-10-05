import { Router } from 'express'

import { optionalAuth } from '../middlewares/auth.js'
import {
  parseSearchQuery,
  searchAnswers,
  searchQuestions,
  searchUsers,
} from '../services/searchService.js'
import { asyncHandler } from '../utils/helpers.js'

const router = Router()

/**
 * GET /api/search — one backend-powered endpoint for the search page.
 *
 * Query parameters:
 *   q       free text, matched against title, body and tags
 *   user    restrict to questions asked by a display name
 *   tag     restrict to one exact tag
 *   scope   questions (default) | users | answers
 *   sort    relevance (default when q is present) | newest | active | votes | answers
 *   unanswered / answered  boolean filters (also selectable via sort=)
 *   page, limit
 *
 * Everything is computed in MongoDB; the client only renders what comes back.
 */
router.get(
  '/',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const parsed = parseSearchQuery(req.query)
    const scope = String(req.query.scope ?? 'questions')

    if (scope === 'users') {
      const result = await searchUsers(parsed)
      return res.json({ scope, query: parsed.q, ...result })
    }

    if (scope === 'answers') {
      const result = await searchAnswers(parsed)
      return res.json({ scope, query: parsed.q, ...result })
    }

    const result = await searchQuestions(parsed, req.auth?.user?._id)
    return res.json({
      scope: 'questions',
      query: parsed.q,
      user: parsed.user,
      tag: parsed.tag,
      sort: parsed.sort,
      filters: {
        unanswered: parsed.unanswered || parsed.filter === 'unanswered',
        answered: parsed.answered || parsed.filter === 'answered',
      },
      ...result,
    })
  }),
)

export default router
