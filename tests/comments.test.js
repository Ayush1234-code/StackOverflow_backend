import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { Question } from '../src/models/Question.js'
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

test('listing comments is public and filters by question/answer', async () => {
  const { token } = await registerMember(ctx.request, 'clist@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const answer = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(token))
    .send({ body: 'An answer that attracts comments soon enough.' })
  const answerId = answer.body.answer.id

  await ctx.request
    .post('/api/comments')
    .set(authHeader(token))
    .send({ questionId, answerId: null, body: 'A comment on the question.' })
  await ctx.request
    .post('/api/comments')
    .set(authHeader(token))
    .send({ questionId, answerId, body: 'A comment on the answer.' })

  const onQuestion = await ctx.request.get(`/api/comments?questionId=${questionId}`)
  assert.equal(onQuestion.status, 200)
  assert.equal(onQuestion.body.comments.length, 2)

  const onAnswer = await ctx.request.get(`/api/comments?questionId=${questionId}&answerId=${answerId}`)
  assert.equal(onAnswer.body.comments.length, 1)
  assert.equal(onAnswer.body.comments[0].body, 'A comment on the answer.')
})

test('posting a comment requires auth, a real target, and a 2+ char body', async () => {
  const { token } = await registerMember(ctx.request, 'ccreate@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const unauth = await ctx.request.post('/api/comments').send({ questionId, body: 'No token here.' })
  assert.equal(unauth.status, 401)

  const short = await ctx.request
    .post('/api/comments')
    .set(authHeader(token))
    .send({ questionId, body: 'x' })
  assert.equal(short.status, 422)

  const missing = await ctx.request
    .post('/api/comments')
    .set(authHeader(token))
    .send({ questionId: '000000000000000000000000', body: 'Valid length body.' })
  assert.equal(missing.status, 404)

  const created = await ctx.request
    .post('/api/comments')
    .set(authHeader(token))
    .send({ questionId, answerId: null, body: 'Great question, thanks for asking.' })
  assert.equal(created.status, 201)
  assert.ok(created.body.comment.id)
  assert.equal(created.body.comment.author.email, undefined)
  assert.ok(created.body.comment.author.id)
})

test('a new comment bumps the question lastActiveAt', async () => {
  const { token } = await registerMember(ctx.request, 'cactive@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const before = await Question.findById(questionId).lean()
  const stamp = before.lastActiveAt ? new Date(before.lastActiveAt).getTime() : 0

  await ctx.request
    .post('/api/comments')
    .set(authHeader(token))
    .send({ questionId, body: 'Lively discussion happening here.' })

  const afterRow = await Question.findById(questionId).lean()
  assert.ok(new Date(afterRow.lastActiveAt).getTime() >= stamp)
})

test('only the comment author or an admin can edit a comment', async () => {
  const writer = await registerMember(ctx.request, 'cedit-writer@example.com')
  const stranger = await registerMember(ctx.request, 'cedit-stranger@example.com')
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'cedit-admin@example.com')

  const questionId = (await createQuestion(ctx.request, writer.token)).id
  const created = await ctx.request
    .post('/api/comments')
    .set(authHeader(writer.token))
    .send({ questionId, body: 'An original comment nobody is allowed to touch.' })
  const commentId = created.body.comment.id

  const strangerEdit = await ctx.request
    .patch(`/api/comments/${commentId}`)
    .set(authHeader(stranger.token))
    .send({ body: 'A stranger tries to rewrite this comment entirely.' })
  assert.equal(strangerEdit.status, 403)

  const unauthenticated = await ctx.request
    .patch(`/api/comments/${commentId}`)
    .send({ body: 'No token, no permission, no thanks.' })
  assert.equal(unauthenticated.status, 401)

  const edited = await ctx.request
    .patch(`/api/comments/${commentId}`)
    .set(authHeader(writer.token))
    .send({ body: 'The writer refined the comment to be clearer.' })
  assert.equal(edited.status, 200)
  assert.equal(edited.body.comment.body, 'The writer refined the comment to be clearer.')

  const adminEdit = await ctx.request
    .patch(`/api/comments/${commentId}`)
    .set(authHeader(admin.token))
    .send({ body: 'An admin cleaned up the wording of the comment.' })
  assert.equal(adminEdit.status, 200)

  const missing = await ctx.request
    .patch('/api/comments/000000000000000000000000')
    .set(authHeader(writer.token))
    .send({ body: 'This comment does not exist, but the body is valid.' })
  assert.equal(missing.status, 404)
})

test('only the comment author or an admin can delete a comment', async () => {
  const writer = await registerMember(ctx.request, 'cdel-writer@example.com')
  const stranger = await registerMember(ctx.request, 'cdel-stranger@example.com')
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'cdel-admin@example.com')

  const questionId = (await createQuestion(ctx.request, writer.token)).id
  const created = await ctx.request
    .post('/api/comments')
    .set(authHeader(writer.token))
    .send({ questionId, body: 'This comment is about to get deleted.' })
  const commentId = created.body.comment.id

  const forbidden = await ctx.request
    .delete(`/api/comments/${commentId}`)
    .set(authHeader(stranger.token))
  assert.equal(forbidden.status, 403)

  const unauthenticated = await ctx.request.delete(`/api/comments/${commentId}`)
  assert.equal(unauthenticated.status, 401)

  const removed = await ctx.request
    .delete(`/api/comments/${commentId}`)
    .set(authHeader(writer.token))
  assert.equal(removed.status, 200)
  assert.equal(removed.body.ok, true)

  const count = await (await import('../src/models/Comment.js')).Comment.countDocuments({ question: questionId })
  assert.equal(count, 0)

  // Admin can delete too.
  const second = await ctx.request
    .post('/api/comments')
    .set(authHeader(writer.token))
    .send({ questionId, body: 'A second comment for the admin to remove.' })
  const adminOk = await ctx.request
    .delete(`/api/comments/${second.body.comment.id}`)
    .set(authHeader(admin.token))
  assert.equal(adminOk.status, 200)
})