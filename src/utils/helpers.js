export function asyncHandler(handler) {
  return function wrappedHandler(req, res, next) {
    Promise.resolve(handler(req, res, next)).catch(next)
  }
}

export function escapeRegExp(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Normalizes values to the ISO strings the frontend expects. */
export function toIso(value) {
  if (!value) return null
  if (typeof value === 'string') return value
  if (value instanceof Date) return value.toISOString()
  if (typeof value.toISOString === 'function') return value.toISOString()
  return null
}

/** Builds a case-insensitive substring regex from user input (injection-safe). */
export function termRegex(term) {
  return new RegExp(escapeRegExp(term), 'i')
}

/**
 * Normalizes page/limit query parameters into safe numbers plus the matching
 * skip offset for Mongo. `page` and `limit` are clamped so a client can never
 * request unbounded results or a negative page.
 */
export function pagination(query = {}, { defaultLimit = 20, maxLimit = 200 } = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1)
  const limit = Math.min(Math.max(1, Number.parseInt(query.limit, 10) || defaultLimit), maxLimit)
  return { page, limit, skip: (page - 1) * limit }
}

/** Derives currentPage/totalPages once the total row count for a query is known. */
export function pageMeta(total, page, limit) {
  const totalPages = Math.max(1, Math.ceil(total / limit))
  return { currentPage: Math.min(page, totalPages), totalPages }
}

/** Collapses a query parameter that may arrive as an array into a single value. */
export function singleValue(value) {
  return Array.isArray(value) ? value[0] : value
}