/**
 * Shared validation constants so models, routes and validators can never
 * drift apart. Change a value here and every schema/validator stays in sync.
 */

export const TAG_PATTERN = /^[a-z0-9][a-z0-9+#.-]*$/

export const LIMITS = {
  tag: { min: 2, max: 24 },
  tagsPerQuestion: { min: 1, max: 5 },
  questionTitle: { min: 15, max: 200 },
  questionBody: { min: 30, max: 50000 },
  answerBody: { min: 15, max: 30000 },
  commentBody: { min: 2, max: 600 },
  userName: { min: 2, max: 60 },
  userBio: { max: 500 },
  userLocation: { max: 80 },
  userWebsite: { max: 200 },
  reportReason: { min: 3, max: 100 },
  reportDetails: { max: 1000 },
}