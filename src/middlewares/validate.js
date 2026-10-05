import { validationResult } from 'express-validator'

import { validationError } from '../utils/AppError.js'

/**
 * Runs express-validator chains and converts failures into a 422 response
 * shaped like `{ message, details }`, which the frontend error normalizer
 * already understands.
 */
export function validate(rules) {
  return async function validateRequest(req, res, next) {
    await Promise.all(rules.map((rule) => rule.run(req)))
    const result = validationResult(req)
    if (!result.isEmpty()) {
      const details = result.array().map((entry) => entry.msg)
      const message = details.length === 1 ? details[0] : 'Please fix the highlighted fields.'
      return next(validationError(message, details))
    }
    return next()
  }
}