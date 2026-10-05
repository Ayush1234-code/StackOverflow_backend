import { toIso } from './helpers.js'

function publicUsername(user, id) {
  if (user.username) return user.username
  const base = String(user.name ?? 'member')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28) || 'member'
  const suffix = id ? String(id).slice(-6) : 'user'
  return `${base}-${suffix}`.slice(0, 40).replace(/-+$/g, '')
}

/**
 * Accepts a hydrated document, a `.lean()` object, or a plain object produced
 * by an aggregation `$lookup`. Only hydrated documents carry the `id` virtual,
 * so fall back to `_id` — otherwise callers like `GET /auth/me` (which reads
 * `req.auth.user`, always lean) would serialize `id: undefined`.
 */
/**
 * Serializes a user for a public audience.
 *
 * `email` is opt-in. It is omitted by default because this serializer is reused
 * for embedded authors on questions, answers, comments and reports — so
 * returning it unconditionally would publish every member's address through
 * the public API and turn the member directory into an address-enumeration
 * oracle. Callers that legitimately need it (the account's own endpoints and
 * the admin user list) pass `includeEmail: true`.
 */
export function serializeUser(user, { includeEmail = false } = {}) {
  if (!user) return null
  const id = user.id ?? (user._id ? String(user._id) : null)
  return {
    id,
    _id: id,
    name: user.name,
    username: publicUsername(user, id),
    avatar: user.avatar || '',
    ...(includeEmail ? { email: user.email } : {}),
    role: user.role,
    bio: user.bio || '',
    location: user.location || null,
    website: user.website || null,
    reputation: user.reputation,
    createdAt: toIso(user.createdAt),
  }
}

export function serializeQuestion(question, { userVote = 0, isBookmarked = false } = {}) {
  return {
    id: question.id,
    title: question.title,
    body: question.body,
    tags: question.tags ?? [],
    author: serializeUser(question.author),
    createdAt: toIso(question.createdAt),
    lastActiveAt: toIso(question.lastActiveAt),
    viewCount: question.viewCount,
    voteCount: question.voteScore,
    answerCount: question.answerCount,
    acceptedAnswerId: question.acceptedAnswerId ? String(question.acceptedAnswerId) : null,
    userVote,
    isBookmarked,
  }
}

export function serializeAnswer(answer, { userVote = 0 } = {}) {
  return {
    id: answer.id,
    body: answer.body,
    author: serializeUser(answer.author),
    createdAt: toIso(answer.createdAt),
    voteCount: answer.voteScore,
    isAccepted: answer.isAccepted,
    userVote,
    questionId: answer.question ? String(answer.question._id ?? answer.question) : null,
  }
}

export function serializeComment(comment) {
  return {
    id: comment.id,
    body: comment.body,
    author: serializeUser(comment.author),
    createdAt: toIso(comment.createdAt),
  }
}

export function serializeTag(tag) {
  return {
    name: tag.name,
    description: tag.description || '',
    count: tag.count,
  }
}

export function serializeReport(report) {
  // Same `_id` fallback as serializeUser: aggregation results and `.lean()`
  // rows carry no `id` virtual, and an admin queue built from `.lean()` would
  // otherwise return `id: undefined` for every row.
  const id = report.id ?? (report._id ? String(report._id) : null)
  const resolvedBy = report.resolvedBy
  return {
    id,
    contentType: report.contentType,
    contentId: report.contentId ? String(report.contentId) : null,
    contentSummary: report.contentSummary,
    reason: report.reason,
    details: report.details || '',
    reportedBy: serializeUser(report.reportedBy),
    createdAt: toIso(report.createdAt),
    status: report.status,
    // Moderation audit fields. `contentRemoved` is kept distinct from `status`
    // so analytics can count real removals rather than moderator clicks.
    contentRemoved: Boolean(report.contentRemoved),
    resolutionNote: report.resolutionNote || '',
    resolvedAt: toIso(report.resolvedAt),
    resolvedBy: resolvedBy ? { id: String(resolvedBy._id ?? resolvedBy), name: resolvedBy.name ?? null } : null,
  }
}

/** Compact excerpt used for report summaries. */
export function excerpt(value, maxLength = 160) {
  if (!value) return String(value ?? '')
  const text = String(value).replace(/\s+/g, ' ').trim()
  if (text.length <= maxLength) return text
  return `${text.slice(0, maxLength - 1).trimEnd()}…`
}
