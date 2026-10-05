import { Router } from 'express'

import { optionalAuth } from '../middlewares/auth.js'
import { listTags } from '../services/tagService.js'
import { asyncHandler, pageMeta, pagination, singleValue } from '../utils/helpers.js'
import { serializeTag } from '../utils/serializers.js'

const router = Router()

const SORT_KEYS = new Set(['popular', 'name', 'newest'])

/**
 * GET /api/tags
 *
 * Supports real server-side filtering (?q=), sorting (?sort=popular|name|newest)
 * and pagination, so the tags page never has to download a capped list and
 * filter it in the browser.
 */
router.get(
  '/',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = pagination(req.query, { defaultLimit: 36, maxLimit: 120 })
    const sortKey = SORT_KEYS.has(req.query.sort) ? req.query.sort : 'popular'

    const term = String(singleValue(req.query.q) ?? '').trim()
    const { rows, total } = await listTags({ q: term, sort: sortKey, skip, limit })
    const { currentPage, totalPages } = pageMeta(total, page, limit)

    return res.json({
      tags: rows.map((tag) => serializeTag(tag)),
      page: currentPage,
      pageSize: limit,
      total,
      totalPages,
      sort: sortKey,
      query: term,
    })
  }),
)

export default router
