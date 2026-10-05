import { Answer } from '../models/Answer.js'
import { Question } from '../models/Question.js'
import { Vote } from '../models/Vote.js'
import { conflictError, notFoundError } from '../utils/AppError.js'
import { evaluateBadges } from './badgeService.js'
import { notifyContentUpvoted } from './notificationService.js'
import { applyReputation, reasonForVote, reputationForVote } from './reputationService.js'

/**
 * Reads the user's existing vote and decides whether to create, change or
 * retract it. Every delta is issued only after the real mutation happened
 * (findOneAndDelete / findOneAndUpdate), so concurrent identical votes can
 * never double-apply a delta.
 *
 * @returns {{ delta: number, previous: number, next: number } | { conflict: true }}
 */
async function decideVote({ targetType, targetId, user, value }) {
  // Explicit removal (value 0): drop any existing vote regardless of its
  // direction. The delete is idempotent, so racing "remove" requests can
  // never double-apply a delta.
  if (value === 0) {
    const removed = await Vote.findOneAndDelete({ targetType, targetId, user })
    if (!removed) return { delta: 0, previous: 0, next: 0 }
    return { delta: -removed.value, previous: removed.value, next: 0 }
  }

  // Same value again → retract. Only a -1 delta when a matching vote was
  // really deleted, so two racing identical clicks cannot both score -1.
  const retracted = await Vote.findOneAndDelete({ targetType, targetId, user, value })
  if (retracted) {
    return { delta: -value, previous: value, next: 0 }
  }

  // Flip (an existing vote with a different value) or fresh insert. The $ne
  // filter keeps the upsert disjoint from the retract branch: if a same-value
  // vote appears between the delete attempt and here, the unique index rejects
  // the upsert and we fall back to the retry loop.
  try {
    const previousDoc = await Vote.findOneAndUpdate(
      { targetType, targetId, user, value: { $ne: value } },
      { $set: { value } },
      { upsert: true, new: false },
    )
    const previous = previousDoc?.value ?? 0
    return { delta: value - previous, previous, next: value }
  } catch (error) {
    if (error?.code === 11000) return { conflict: true }
    throw error
  }
}

/**
 * Casts (or retracts/changes) the current user's vote on a target.
 *
 * Duplicate prevention is two-layered:
 *   - the Vote collection has a unique compound index
 *     (targetType, targetId, user), so a user can never hold two votes;
 *   - a vote is removed either by sending value 0 (explicit removal, used by
 *     the frontend) or by tapping the same value again (toggle behavior).
 *
 * A full multi-document transaction is overkill here; instead a bounded retry
 * loop tolerates the rare race where two identical votes land concurrently.
 * Because each delta is only issued after a real mutation (see decideVote),
 * the stored score always tracks the number of live vote documents.
 */
export async function castVote({ targetType, targetId, user, value }) {
  const Model = targetType === 'question' ? Question : Answer
  // `question` is selected for answers too: an upvote notification needs the
  // parent question id to build a /questions/:id#answer-:answerId deep link.
  const target = await Model.findById(targetId).select('voteScore author question').lean()
  if (!target) throw notFoundError(`${targetType === 'question' ? 'Question' : 'Answer'} not found.`)

  // Generous cap: a request conflicts only while another concurrent writer is
  // actively inserting the same tuple, which lasts a handful of operations.
  let resolved = null
  for (let attempt = 0; attempt < 20; attempt += 1) {
    resolved = await decideVote({ targetType, targetId, user, value })
    if (!resolved.conflict) break
  }
  if (!resolved || resolved.conflict) {
    throw conflictError('Your vote could not be recorded right now. Please try again.')
  }

  const { delta, previous, next } = resolved
  await Model.updateOne({ _id: targetId }, { $inc: { voteScore: delta } })

  // Reputation flows only when a *different* user votes on the content. The
  // amount is derived from the recorded vote transition — never from anything
  // the client sent — so a crafted request cannot mint points.
  const owner = String(target.author)
  const voter = String(user)
  let reputation = null
  if (owner !== voter) {
    // Undo what the old vote was worth, then apply what the new one is worth.
    // Doing it as two symmetric entries keeps the ledger self-explanatory, and
    // both entries pass through the same zero floor.
    const oldWorth = reputationForVote({ targetType, value: previous })
    const newWorth = reputationForVote({ targetType, value: next })
    if (oldWorth) {
      await applyReputation({
        userId: owner,
        delta: -oldWorth,
        reason: reasonForVote({ targetType, value: previous }),
        actorId: voter,
        targetType,
        targetId,
      })
    }
    if (newWorth) {
      reputation = await applyReputation({
        userId: owner,
        delta: newWorth,
        reason: reasonForVote({ targetType, value: next }),
        actorId: voter,
        targetType,
        targetId,
      })
    }
  }

  // A notification is only sent on a genuine transition *to* an upvote, so
  // retracting or flipping a vote does not spam the content author.
  if (next === 1 && previous !== 1 && owner !== voter) {
    await notifyContentUpvoted({ targetType, target, actor: voter })
  }
  // Votes change what a user has contributed, so badge thresholds may now be met.
  await evaluateBadges(owner)

  const refreshed = await Model.findById(targetId).select('voteScore').lean()
  return {
    voteCount: refreshed?.voteScore ?? target.voteScore + delta,
    userVote: next,
    delta,
    reputation: reputation ? { delta: reputation.applied, total: reputation.after } : null,
  }
}

/** Builds a { targetId -> value } map for a batch of targets for one user. */
export async function getUserVotes({ targetType, ids, userId }) {
  if (!userId || !ids?.length) return new Map()
  const votes = await Vote.find({ targetType, targetId: { $in: ids }, user: userId })
    .select('targetId value')
    .lean()
  const map = new Map()
  votes.forEach((vote) => map.set(String(vote.targetId), vote.value))
  return map
}