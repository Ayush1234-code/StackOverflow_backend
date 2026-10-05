import { Question } from '../models/Question.js'
import { Answer } from '../models/Answer.js'
import { ReputationEvent } from '../models/ReputationEvent.js'
import { User } from '../models/User.js'
import { notFoundError } from '../utils/AppError.js'

/**
 * The single source of truth for reputation.
 *
 * Every rule lives here as a named constant, and the only way to move a number
 * is `applyReputation`. Nothing reads a reputation delta, amount or total from a
 * request body, so a user cannot award themselves points by crafting an API
 * call — the delta is always derived from an event that really happened (a vote
 * that was actually recorded, an answer that was actually accepted).
 *
 * Each call also appends to the ReputationEvent ledger, so the stored total can
 * always be explained and audited.
 */

/** A question or answer receiving an upvote. */
export const REP_QUESTION_UPVOTE = 10
export const REP_ANSWER_UPVOTE = 10
/** Receiving a downvote. Asymmetric with the upvote, as on the real site. */
export const REP_QUESTION_DOWNVOTE = -2
export const REP_ANSWER_DOWNVOTE = -2
/** The question author accepting an answer. */
export const REP_ANSWER_ACCEPTED = 15

export const REP_RULES = {
  question_upvoted: REP_QUESTION_UPVOTE,
  question_downvoted: REP_QUESTION_DOWNVOTE,
  answer_upvoted: REP_ANSWER_UPVOTE,
  answer_downvoted: REP_ANSWER_DOWNVOTE,
  answer_accepted: REP_ANSWER_ACCEPTED,
  answer_unaccepted: -REP_ANSWER_ACCEPTED,
  daily_visit: 0,
}

/**
 * Reputation awarded to the *author* of content for a vote of `value`.
 * Returns 0 for a retraction (value 0) — the reversal is expressed by
 * `applyReputation` being called again with the negated rule, driven by the
 * vote service's own previous/next values.
 */
export function reputationForVote({ targetType, value }) {
  if (value === 1) {
    return targetType === 'question' ? REP_QUESTION_UPVOTE : REP_ANSWER_UPVOTE
  }
  if (value === -1) {
    return targetType === 'question' ? REP_QUESTION_DOWNVOTE : REP_ANSWER_DOWNVOTE
  }
  return 0
}

export function reasonForVote({ targetType, value }) {
  if (targetType === 'question') {
    return value === 1 ? 'question_upvoted' : value === -1 ? 'question_downvoted' : null
  }
  return value === 1 ? 'answer_upvoted' : value === -1 ? 'answer_downvoted' : null
}

/**
 * Applies one reputation change and records it in the ledger.
 *
 * The zero floor is enforced *inside* a single atomic update using an
 * aggregation pipeline (`$max`), so two concurrent penalties cannot both read a
 * pre-penalty total and race past zero.
 *
 * `__reputationBefore` is a temporary field used to compute the *actually
 * applied* delta (which can be smaller than requested once the floor bites);
 * it is unset immediately and never reaches an API response because every
 * serializer builds its payload field by field.
 *
 * @returns {Promise<{applied: number, before: number, after: number} | null>}
 */
export async function applyReputation({ userId, delta, reason, actorId = null, targetType = null, targetId = null }) {
  if (!userId || !delta) return null

  const updated = await User.findOneAndUpdate(
    { _id: userId },
    [
      { $set: { __reputationBefore: '$reputation' } },
      { $set: { reputation: { $max: [0, { $add: ['$reputation', delta] }] } } },
    ],
    { new: true },
  ).lean()

  if (!updated) throw notFoundError('User not found.')

  await User.updateOne({ _id: userId }, { $unset: { __reputationBefore: '' } })

  const before = updated.__reputationBefore ?? 0
  const after = updated.reputation
  const applied = after - before

  // A penalty that would take reputation below zero only records the part that
  // was actually applied, so the ledger always sums to the stored total.
  if (applied !== 0) {
    await ReputationEvent.create({
      user: userId,
      delta: applied,
      reputationBefore: before,
      reputationAfter: after,
      reason,
      actor: actorId,
      targetType,
      targetId,
    })
  }

  return { applied, before, after }
}

/**
 * Reverses the reputation a previously-recorded event granted.
 *
 * Used when a vote is retracted or an acceptance is undone: the original event
 * is still in the ledger (it is never rewritten), and this adds the offsetting
 * entry. `relatedEventId` is stored on the ledger row via `targetId` so the two
 * entries stay traceable to each other.
 */
export async function reverseReputation({ userId, delta, reason, actorId = null, targetType = null, targetId = null }) {
  return applyReputation({ userId, delta: -delta, reason, actorId, targetType, targetId })
}

/** Paginated ledger for one user, newest first. */
export async function listReputationEvents({ userId, page, limit, skip }) {
  const filter = { user: userId }
  const total = await ReputationEvent.countDocuments(filter)
  const rows = await ReputationEvent.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .skip(skip)
    .limit(limit)
    .populate('actor')
    .lean()
  return { rows, total }
}
