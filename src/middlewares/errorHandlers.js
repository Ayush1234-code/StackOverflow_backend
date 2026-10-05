import { AppError } from '../utils/AppError.js'
import { env } from '../config/env.js'

export function notFoundHandler(req, _res, next) {
  next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404))
}

function errorStatus(error) {
  if (error instanceof AppError) return error.status
  if (error.name === 'CastError') return 400
  if (error.name === 'ValidationError') return 422
  if (error.code === 11000) return 409
  if (error.type === 'entity.parse.failed') return 400
  if (error.type === 'entity.too.large') return 413
  if (error.code === 'ERR_HTTP_HEADERS_SENT') return 500
  return 500
}

function errorDetails(error) {
  if (error instanceof AppError) return error.details
  if (error.name === 'ValidationError') {
    return Object.values(error.errors).map((entry) => (entry.message || entry).toString())
  }
  return undefined
}

function errorMessage(error, status) {
  if (error instanceof AppError) return error.message
  if (error.name === 'CastError') return 'The provided id is not valid.'
  if (error.name === 'ValidationError') return 'One or more fields are invalid.'
  if (error.code === 11000) {
    const field = Object.keys(error.keyValue ?? {})[0] ?? 'field'
    return `A record with that ${field} already exists.`
  }
  if (error.type === 'entity.parse.failed') return 'The request body contains invalid JSON.'
  if (error.type === 'entity.too.large') return 'The request body is too large.'
  if (status >= 500) return 'Something went wrong on our end. Please try again.'
  return error.message || 'Request failed.'
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(error, _req, res, _next) {
  const status = errorStatus(error)
  const body = {
    message: errorMessage(error, status),
  }
  const details = errorDetails(error)
  if (details?.length) body.details = details
  if (!env.isProduction && error.stack) body.stack = error.stack.split('\n').slice(0, 4)

  return res.status(status).json(body)
}