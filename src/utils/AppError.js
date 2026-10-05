export class AppError extends Error {
  constructor(message, status = 500, details = undefined) {
    super(message)
    this.name = 'AppError'
    this.status = status
    this.details = details
    this.isOperational = true
  }
}

export function notFoundError(message = 'Resource not found.') {
  return new AppError(message, 404)
}

export function badRequestError(message = 'Invalid request.', details) {
  return new AppError(message, 400, details)
}

export function unauthorizedError(message = 'Please log in to continue.') {
  return new AppError(message, 401)
}

export function forbiddenError(message = 'You do not have permission to do that.') {
  return new AppError(message, 403)
}

export function conflictError(message = 'A conflicting record already exists.') {
  return new AppError(message, 409)
}

export function validationError(message = 'Please fix the highlighted fields.', details) {
  return new AppError(message, 422, details)
}