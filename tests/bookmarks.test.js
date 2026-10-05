import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { Bookmark } from '../src/models/Bookmark.js'
import { Question } from '../src/models/Question.js'
import { authHeader, createQuestion, registerMember, setup, teardown } from './setup.js'

let ctx

before(async () => {
  ctx = await setup()
})

after(async () => {
  await teardown(ctx)
})

test('bookmarking a question stores it in MongoDB and reflects it on the question', async () => {
  const { token, user } = await registerMember(ctx.request, 'bm1@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const created = await ctx.request
    .post(`/api/bookmarks/${questionId}`)
    .set(authHeader(token))
  assert.equal(created.status, 201)
  assert.equal(created.body.bookmarked, true)

  // Real row in the database, linked to both the user and the question.
  const stored = await Bookmark.findOne({ user: user.id, question: questionId }).lean()
  assert.ok(stored, 'bookmark row was not persisted')
  assert.equal(String(stored.user), user.id)
  assert.equal(String(stored.question), questionId)

  // The single-question read now reports the bookmark so the UI can
  // render a filled control without a second request.
  const detail = await ctx.request.get(`/api/questions/${questionId}`).set(authHeader(token))
  assert.equal(detail.body.question.isBookmarked, true)

  // ...and it is scoped to this user, not global.
  const other = await registerMember(ctx.request, 'bm2@example.com')
  const otherView = await ctx.request
    .get(`/api/questions/${questionId}`)
    .set(authHeader(other.token))
  assert.equal(otherView.body.question.isBookmarked, false)

  const anonymous = await ctx.request.get(`/api/questions/${questionId}`)
  assert.equal(anonymous.body.question.isBookmarked, false)
})

test('bookmarking twice is idempotent, never a duplicate row', async () => {
  const { token } = await registerMember(ctx.request, 'bm3@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  await ctx.request.post(`/api/bookmarks/${questionId}`).set(authHeader(token))
  const again = await ctx.request.post(`/api/bookmarks/${questionId}`).set(authHeader(token))

  assert.equal(again.status, 201)
  assert.equal(again.body.bookmarked, true)
  assert.equal(await Bookmark.countDocuments({ question: questionId }), 1)
})

test('the unique index makes a duplicate bookmark impossible even under a race', async () => {
  const { token, user } = await registerMember(ctx.request, 'bm4@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  // Fire six concurrent bookmark requests for the same (user, question).
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      ctx.request.post(`/api/bookmarks/${questionId}`).set(authHeader(token)),
    ),
  )

  for (const res of results) {
    assert.ok(res.status === 201, `unexpected status ${res.status}: ${res.text}`)
  }
  assert.equal(await Bookmark.countDocuments({ user: user.id, question: questionId }), 1)
})

test('unbookmarking is idempotent and stops the question being reported as bookmarked', async () => {
  const { token } = await registerMember(ctx.request, 'bm5@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  await ctx.request.post(`/api/bookmarks/${questionId}`).set(authHeader(token))

  const removed = await ctx.request.delete(`/api/bookmarks/${questionId}`).set(authHeader(token))
  assert.equal(removed.status, 200)
  assert.equal(removed.body.bookmarked, false)
  assert.equal(await Bookmark.countDocuments({ question: questionId }), 0)

  const twice = await ctx.request.delete(`/api/bookmarks/${questionId}`).set(authHeader(token))
  assert.equal(twice.status, 200, 'unbookmarking twice must not error')

  const detail = await ctx.request.get(`/api/questions/${questionId}`).set(authHeader(token))
  assert.equal(detail.body.question.isBookmarked, false)
})

test('bookmarking requires auth and rejects a question that does not exist', async () => {
  const { token, user } = await registerMember(ctx.request, 'bm6@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const anon = await ctx.request.post(`/api/bookmarks/${questionId}`)
  assert.equal(anon.status, 401)
  assert.equal(await Bookmark.countDocuments({ user: user.id }), 0)

  const missing = await ctx.request
    .post('/api/bookmarks/000000000000000000000000')
    .set(authHeader(token))
  assert.equal(missing.status, 404)
  assert.equal(missing.body.message, 'Question not found.')
  // A failed request must not leave a row behind.
  assert.equal(await Bookmark.countDocuments({ user: user.id }), 0)
})

test('GET /api/bookmarks lists only the viewer own bookmarks, newest first, paginated', async () => {
  const { token: aliceToken, user: alice } = await registerMember(ctx.request, 'balice@example.com')
  const { token: bobToken } = await registerMember(ctx.request, 'bmbob@example.com')

  const first = (await createQuestion(ctx.request, aliceToken)).id
  const second = (await createQuestion(ctx.request, aliceToken)).id
  const bobsOwn = (await createQuestion(ctx.request, bobToken)).id

  // Bob bookmarks his own question; Alice must never see it.
  await ctx.request.post(`/api/bookmarks/${bobsOwn}`).set(authHeader(bobToken))

  await ctx.request.post(`/api/bookmarks/${first}`).set(authHeader(aliceToken))
  await ctx.request.post(`/api/bookmarks/${second}`).set(authHeader(aliceToken))

  const res = await ctx.request.get('/api/bookmarks').set(authHeader(aliceToken))
  assert.equal(res.status, 200)
  assert.equal(res.body.total, 2)
  assert.equal(res.body.questions.length, 2)
  // Newest bookmark first.
  assert.equal(res.body.questions[0].id, second)
  assert.equal(res.body.questions[1].id, first)
  // The bookmarks page renders filled controls without a second fetch.
  assert.ok(res.body.questions.every((q) => q.isBookmarked === true))
  // Fully hydrated so the existing QuestionCard needs no extra requests.
  assert.ok(res.body.questions.every((q) => q.author?.id === alice.id))
  assert.ok(res.body.questions.every((q) => typeof q.body === 'string' && q.body.length > 0))
  assert.ok(res.body.questions.every((q) => typeof q.voteCount === 'number'))

  const anon = await ctx.request.get('/api/bookmarks')
  assert.equal(anon.status, 401)
})

test('the bookmarks page paginates', async () => {
  const { token } = await registerMember(ctx.request, 'bmpage@example.com')
  const ids = []
  for (let i = 0; i < 3; i += 1) {
    ids.push((await createQuestion(ctx.request, token)).id)
  }
  for (const id of ids) {
    await ctx.request.post(`/api/bookmarks/${id}`).set(authHeader(token))
  }

  const firstPage = await ctx.request
    .get('/api/bookmarks?page=1&limit=2')
    .set(authHeader(token))
  assert.equal(firstPage.body.questions.length, 2)
  assert.equal(firstPage.body.total, 3)
  assert.equal(firstPage.body.totalPages, 2)
  assert.equal(firstPage.body.page, 1)

  const secondPage = await ctx.request
    .get('/api/bookmarks?page=2&limit=2')
    .set(authHeader(token))
  assert.equal(secondPage.body.questions.length, 1)
  assert.equal(secondPage.body.page, 2)
})

test('deleting a question removes its bookmarks so nothing dangles', async () => {
  const { token, user } = await registerMember(ctx.request, 'bmdelete@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id
  await ctx.request.post(`/api/bookmarks/${questionId}`).set(authHeader(token))
  assert.equal(await Bookmark.countDocuments({ question: questionId }), 1)

  await ctx.request.delete(`/api/questions/${questionId}`).set(authHeader(token))

  assert.equal(await Bookmark.countDocuments({ question: questionId }), 0)
  assert.equal(await Bookmark.countDocuments({ user: user.id }), 0)
  assert.equal(await Question.exists({ _id: questionId }), null)
})

test('a suspended member cannot bookmark', async () => {
  const { token, user } = await registerMember(ctx.request, 'bmsuspend@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const { User } = await import('../src/models/User.js')
  await User.updateOne({ _id: user.id }, { $set: { isSuspended: true } })

  const res = await ctx.request.post(`/api/bookmarks/${questionId}`).set(authHeader(token))
  assert.equal(res.status, 403)
  assert.equal(await Bookmark.countDocuments({ question: questionId }), 0)
})
