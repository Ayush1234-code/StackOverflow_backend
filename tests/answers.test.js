import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { Answer } from '../src/models/Answer.js'
import { Comment } from '../src/models/Comment.js'
import { Question } from '../src/models/Question.js'
import { User } from '../src/models/User.js'
import { Vote } from '../src/models/Vote.js'
import {
  authHeader,
  createQuestion,
  registerAdmin,
  registerMember,
  setup,
  teardown,
} from './setup.js'

let ctx

before(async () => {
  ctx = await setup()
})

after(async () => {
  await teardown(ctx)
})

test('listing answers requires the question to exist and returns an envelope', async () => {
  const { token } = await registerMember(ctx.request, 'alist@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const missing = await ctx.request.get('/api/questions/000000000000000000000000/answers')
  assert.equal(missing.status, 404)

  const created = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(token))
    .send({ body: 'An excellent answer worth reading more than once.' })
  assert.equal(created.status, 201)
  const answerId = created.body.answer.id

  const res = await ctx.request.get(`/api/questions/${questionId}/answers`)
  assert.equal(res.status, 200)
  assert.equal(res.body.answers.length, 1)
  assert.equal(res.body.answers[0].id, answerId)
  assert.equal(res.body.answers[0].body, 'An excellent answer worth reading more than once.')
  assert.equal(res.body.answers[0].voteCount, 0)
  assert.equal(res.body.answers[0].isAccepted, false)
})

test('posting an answer requires auth and bumps counts on the question', async () => {
  const { token } = await registerMember(ctx.request, 'abump@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const unauth = await ctx.request.post(`/api/questions/${questionId}/answers`).send({ body: 'x'.repeat(20) })
  assert.equal(unauth.status, 401)

  await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(token))
    .send({ body: 'x'.repeat(20) })

  const question = await Question.findById(questionId).lean()
  assert.equal(question.answerCount, 1)
  assert.ok(question.lastActiveAt instanceof Date)

  const tooShort = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(token))
    .send({ body: 'too short' })
  assert.equal(tooShort.status, 422)
})

test('posting an answer to a missing question returns 404, not an orphan row', async () => {
  const { token } = await registerMember(ctx.request, 'a-orphan@example.com')

  const missing = await ctx.request
    .post('/api/questions/000000000000000000000000/answers')
    .set(authHeader(token))
    .send({ body: 'This answer should never be stored.' })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.message, 'Question not found.')

  const orphan = await (await import('../src/models/Answer.js')).Answer.countDocuments({
    question: '000000000000000000000000',
  })
  assert.equal(orphan, 0)
})

test('only the question author or an admin can accept an answer', async () => {
  const owner = await registerMember(ctx.request, 'aowner@example.com')
  const other = await registerMember(ctx.request, 'astranger@example.com')
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'aadmin@example.com')

  const questionId = (await createQuestion(ctx.request, owner.token)).id
  const answer = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(other.token))
    .send({ body: 'This is the answer the author will eventually accept.' })
  const answerId = answer.body.answer.id

  const stranger = await ctx.request.post(`/api/questions/${questionId}/answers/${answerId}/accept`).set(authHeader(other.token))
  assert.equal(stranger.status, 400)
  assert.equal(stranger.body.message, 'Only the question author or an admin can accept an answer.')

  const accepted = await ctx.request
    .post(`/api/questions/${questionId}/answers/${answerId}/accept`)
    .set(authHeader(owner.token))
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body.accepted, true)

  const question = await Question.findById(questionId).lean()
  assert.equal(String(question.acceptedAnswerId), answerId)

  const list = await ctx.request.get(`/api/questions/${questionId}/answers`)
  const acceptedAnswer = list.body.answers.find((a) => a.id === answerId)
  assert.equal(acceptedAnswer.isAccepted, true)

  // Admin can accept as well.
  const answer2 = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(other.token))
    .send({ body: 'A second answer, this time accepted by an admin.' })
  const adminOk = await ctx.request
    .post(`/api/questions/${questionId}/answers/${answer2.body.answer.id}/accept`)
    .set(authHeader(admin.token))
  assert.equal(adminOk.status, 200)
})

test('accepting an answer grants +15 reputation (not to the accepter)', async () => {
  const owner = await registerMember(ctx.request, 'rep-owner@example.com')
  const helper = await registerMember(ctx.request, 'rep-helper@example.com')

  const questionId = (await createQuestion(ctx.request, owner.token)).id
  const answer = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(helper.token))
    .send({ body: 'A helpful answer that earns reputation when accepted.' })
  const answerId = answer.body.answer.id

  const before = await User.findById(helper.user.id).lean()
  assert.equal(before.reputation, 1)

  await ctx.request.post(`/api/questions/${questionId}/answers/${answerId}/accept`).set(authHeader(owner.token))

  const after = await User.findById(helper.user.id).lean()
  assert.equal(after.reputation, 16)
})

test('answer votes work and respect the <15 char answer minimum', async () => {
  const owner = await registerMember(ctx.request, 'avoter-owner@example.com')
  const voter = await registerMember(ctx.request, 'avoter-voter@example.com')

  const questionId = (await createQuestion(ctx.request, owner.token)).id
  const answer = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(owner.token))
    .send({ body: 'An answer long enough to receive some votes.' })
  const answerId = answer.body.answer.id

  const bad = await ctx.request
    .post(`/api/questions/${questionId}/answers/${answerId}/vote`)
    .set(authHeader(voter.token))
    .send({ value: 100 })
  assert.equal(bad.status, 400)

  const up = await ctx.request
    .post(`/api/questions/${questionId}/answers/${answerId}/vote`)
    .set(authHeader(voter.token))
    .send({ value: 1 })
  assert.equal(up.status, 200)
  assert.equal(up.body.voteCount, 1)
  assert.equal(up.body.userVote, 1)

  const toggle = await ctx.request
    .post(`/api/questions/${questionId}/answers/${answerId}/vote`)
    .set(authHeader(voter.token))
    .send({ value: 1 })
  assert.equal(toggle.body.voteCount, 0)
  assert.equal(toggle.body.userVote, 0)

  // Explicit removal via value 0 also works on answers.
  await ctx.request
    .post(`/api/questions/${questionId}/answers/${answerId}/vote`)
    .set(authHeader(voter.token))
    .send({ value: 1 })
  const removed = await ctx.request
    .post(`/api/questions/${questionId}/answers/${answerId}/vote`)
    .set(authHeader(voter.token))
    .send({ value: 0 })
  assert.equal(removed.body.voteCount, 0)
  assert.equal(removed.body.userVote, 0)
  assert.equal(await Vote.countDocuments({ targetType: 'answer', targetId: answerId }), 0)
})

test('answers expose questionId so the UI can render nested comments', async () => {
  const { token } = await registerMember(ctx.request, 'aqqid@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id
  const created = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(token))
    .send({ body: 'An answer whose parent question must stay identifiable.' })
  assert.equal(created.body.answer.questionId, questionId)

  const list = await ctx.request.get(`/api/questions/${questionId}/answers`)
  assert.equal(list.body.answers[0].questionId, questionId)
})

test('only the answer author or an admin can edit an answer', async () => {
  const owner = await registerMember(ctx.request, 'ansedit-owner@example.com')
  const helper = await registerMember(ctx.request, 'ansedit-helper@example.com')
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'ansedit-admin@example.com')

  const questionId = (await createQuestion(ctx.request, owner.token)).id
  const answer = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(helper.token))
    .send({ body: 'The original answer body, long enough to be valid.' })
  const answerId = answer.body.answer.id

  const stranger = await ctx.request
    .patch(`/api/answers/${answerId}`)
    .set(authHeader(owner.token))
    .send({ body: 'The question author tries to rewrite the helper is answer.' })
  assert.equal(stranger.status, 403)

  const unauthenticated = await ctx.request
    .patch(`/api/answers/${answerId}`)
    .send({ body: 'No token, no catch. This body is plenty long though.' })
  assert.equal(unauthenticated.status, 401)

  const edited = await ctx.request
    .patch(`/api/answers/${answerId}`)
    .set(authHeader(helper.token))
    .send({ body: 'The helper clarified the post with a revised, longer body.' })
  assert.equal(edited.status, 200)
  assert.ok(edited.body.answer.body.includes('clarified'))
  assert.equal(edited.body.answer.questionId, questionId)

  const adminEdit = await ctx.request
    .patch(`/api/answers/${answerId}`)
    .set(authHeader(admin.token))
    .send({ body: 'An admin rewrote it to keep the thread on topic, nicely long.' })
  assert.equal(adminEdit.status, 200)

  const missing = await ctx.request
    .patch('/api/answers/000000000000000000000000')
    .set(authHeader(helper.token))
    .send({ body: 'This should be a 404, and the body is long enough too.' })
  assert.equal(missing.status, 404)
})

test('only the answer author or an admin can delete an answer (cascades cleanly)', async () => {
  const owner = await registerMember(ctx.request, 'ansdel-owner@example.com')
  const helper = await registerMember(ctx.request, 'ansdel-helper@example.com')
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'ansdel-admin@example.com')

  const questionId = (await createQuestion(ctx.request, owner.token)).id
  const answer = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(helper.token))
    .send({ body: 'An answer that will later be deleted entirely.' })
  const answerId = answer.body.answer.id

  await ctx.request
    .post(`/api/questions/${questionId}/answers/${answerId}/accept`)
    .set(authHeader(owner.token))
  await ctx.request
    .post(`/api/questions/${questionId}/answers/${answerId}/vote`)
    .set(authHeader(admin.token))
    .send({ value: 1 })
  await ctx.request
    .post('/api/comments')
    .set(authHeader(owner.token))
    .send({ questionId, answerId, body: 'A comment that rides along with the answer.' })

  assert.equal((await Question.findById(questionId).lean()).answerCount, 1)

  const forbidden = await ctx.request
    .delete(`/api/answers/${answerId}`)
    .set(authHeader(owner.token))
  assert.equal(forbidden.status, 403)

  const removed = await ctx.request
    .delete(`/api/answers/${answerId}`)
    .set(authHeader(helper.token))
  assert.equal(removed.status, 200)
  assert.equal(removed.body.ok, true)

  assert.equal(await Answer.findById(answerId), null)
  assert.equal(await Comment.countDocuments({ answer: answerId }), 0)
  assert.equal(await Vote.countDocuments({ targetType: 'answer', targetId: answerId }), 0)

  const question = await Question.findById(questionId).lean()
  assert.equal(question.answerCount, 0)
  assert.equal(question.acceptedAnswerId, null)

  // Admin can delete too.
  const answer2 = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(admin.token))
    .send({ body: 'An admin-created answer that the admin will then remove.' })
  const adminOk = await ctx.request
    .delete(`/api/answers/${answer2.body.answer.id}`)
    .set(authHeader(admin.token))
  assert.equal(adminOk.status, 200)
})