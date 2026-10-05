import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { Answer } from '../src/models/Answer.js'
import { Comment } from '../src/models/Comment.js'
import { Question } from '../src/models/Question.js'
import { Tag } from '../src/models/Tag.js'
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

test('POST /api/questions requires authentication and validation', async () => {
  const res = await ctx.request.post('/api/questions').send({
    title: 'This is a perfectly valid question title.',
    body: 'This body is long enough to pass the minimum length requirement.',
    tags: ['react'],
  })
  assert.equal(res.status, 401)

  const { token } = await registerMember(ctx.request, 'q-owner@example.com')
  const short = await ctx.request
    .post('/api/questions')
    .set(authHeader(token))
    .send({ title: 'too short', body: 'also short', tags: [] })
  assert.equal(short.status, 422)
  assert.ok(short.body.details.length > 0)
})

test('creating a question returns the enriched question', async () => {
  const { token, user: author } = await registerMember(ctx.request, 'q-creator@example.com')
  const res = await ctx.request
    .post('/api/questions')
    .set(authHeader(token))
    .send({
      title: 'How to paginate a Mongo query with a sort key efficiently?',
      body: 'I am paginating a large collection and the classic skip/limit approach gets slow. What is the idiomatic cursor-based pattern?',
      tags: ['mongodb', 'performance'],
    })

  assert.equal(res.status, 201)
  const { question } = res.body
  assert.ok(question.id)
  assert.equal(question.title.includes('paginate'), true)
  assert.deepEqual(question.tags, ['mongodb', 'performance'])
  // Embedded authors stay public-safe: identifying fields only.
  assert.equal(question.author.email, undefined)
  assert.equal(question.author.id, author.id)
  assert.equal(question.voteCount, 0)
  assert.equal(question.answerCount, 0)
  assert.equal(question.userVote, 0)
  assert.ok(question.author.id)
})

test('GET /api/questions returns an envelope and honours search + pagination', async () => {
  const { token } = await registerMember(ctx.request, 'searcher@example.com')
  await createQuestion(ctx.request, token, {
    title: 'Zebra stripes: why do they confuse OCR engines?',
    body: 'A question about zebra stripes never fails. This one is about optical character recognition and alternating contrast.',
    tags: ['zebra'],
  })
  await createQuestion(ctx.request, token, {
    title: 'Apple juice and the physics of falling fruit',
    body: 'A second question to give search results something deterministic to filter.',
    tags: ['apple'],
  })

  const latest = await ctx.request.get('/api/questions?sort=newest&limit=10&page=1')
  assert.equal(latest.status, 200)
  assert.ok(Array.isArray(latest.body.questions))
  assert.equal(typeof latest.body.total, 'number')
  assert.equal(latest.body.page, 1)
  assert.equal(latest.body.pageSize, 10)
  assert.equal(latest.body.totalPages, Math.max(1, Math.ceil(latest.body.total / 10)))

  // Sort check: newest first.
  const dates = latest.body.questions.map((q) => q.createdAt)
  assert.deepEqual(dates, [...dates].sort((a, b) => (a < b ? 1 : -1)))

  const zebra = await ctx.request.get('/api/questions?q=zebra')
  assert.equal(zebra.status, 200)
  assert.equal(zebra.body.total, 1)
  assert.equal(zebra.body.questions[0].title.includes('Zebra'), true)

  const tag = await ctx.request.get('/api/questions?tag=apple&sort=newest')
  assert.equal(tag.status, 200)
  assert.equal(tag.body.questions.length, 1)
  assert.equal(tag.body.questions[0].tags.includes('apple'), true)

  const unanswered = await ctx.request.get('/api/questions?sort=unanswered')
  assert.equal(unanswered.status, 200)
  for (const q of unanswered.body.questions) {
    assert.equal(q.answerCount, 0)
  }
})

test('GET /api/questions/:id increments the view count', async () => {
  const { token } = await registerMember(ctx.request, 'views@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const first = await ctx.request.get(`/api/questions/${questionId}`)
  const second = await ctx.request.get(`/api/questions/${questionId}`)

  assert.equal(first.body.question.viewCount, 1)
  assert.equal(second.body.question.viewCount, 2)
})

test('GET /api/questions/:id returns an envelope with userVote for the viewer', async () => {
  const { token } = await registerMember(ctx.request, 'detail@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const res = await ctx.request.get(`/api/questions/${questionId}`).set(authHeader(token))
  assert.equal(res.status, 200)
  assert.equal(res.body.question.userVote, 0)

  const missing = await ctx.request.get('/api/questions/000000000000000000000000')
  assert.equal(missing.status, 404)
  assert.equal(missing.body.message, 'Question not found.')
})

test('voting requires auth and updates voteCount correctly', async () => {
  const { token } = await registerMember(ctx.request, 'voter@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const unauthenticated = await ctx.request.post(`/api/questions/${questionId}/vote`).send({ value: 1 })
  assert.equal(unauthenticated.status, 401)

  const up = await ctx.request
    .post(`/api/questions/${questionId}/vote`)
    .set(authHeader(token))
    .send({ value: 1 })
  assert.equal(up.status, 200)
  assert.equal(up.body.voteCount, 1)
  assert.equal(up.body.userVote, 1)

  // Accidental double-tap retracts instead of double-counting (idempotent).
  const sameUp = await ctx.request
    .post(`/api/questions/${questionId}/vote`)
    .set(authHeader(token))
    .send({ value: 1 })
  assert.equal(sameUp.body.voteCount, 0)
  assert.equal(sameUp.body.userVote, 0)

  const down = await ctx.request
    .post(`/api/questions/${questionId}/vote`)
    .set(authHeader(token))
    .send({ value: -1 })
  assert.equal(down.body.voteCount, -1)
  assert.equal(down.body.userVote, -1)
})

test('questions never hold duplicate votes thanks to the unique index', async () => {
  const { token, user } = await registerMember(ctx.request, 'dup-voter@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  await ctx.request
    .post(`/api/questions/${questionId}/vote`)
    .set(authHeader(token))
    .send({ value: 1 })
  await ctx.request
    .post(`/api/questions/${questionId}/vote`)
    .set(authHeader(token))
    .send({ value: 1 })
  await ctx.request
    .post(`/api/questions/${questionId}/vote`)
    .set(authHeader(token))
    .send({ value: -1 })

  const count = await Vote.countDocuments({ targetType: 'question', targetId: questionId, user: user.id })
  assert.equal(count, 1)

  const question = await Question.findById(questionId).lean()
  assert.equal(question.voteScore, -1)
})

test('concurrent duplicate votes never duplicate, never crash, never drift', async () => {
  const { token, user } = await registerMember(ctx.request, 'race-voter@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const responses = await Promise.all(
    Array.from({ length: 6 }, () =>
      ctx.request.post(`/api/questions/${questionId}/vote`).set(authHeader(token)).send({ value: 1 }),
    ),
  )

  for (const res of responses) {
    assert.ok([200, 409].includes(res.status), `expected 200/409, got ${res.status}: ${res.text}`)
    if (res.status === 200) assert.ok([0, 1].includes(res.body.userVote))
  }

  const count = await Vote.countDocuments({ targetType: 'question', targetId: questionId, user: user.id })
  assert.ok(count <= 1, 'a user can never hold more than one vote on a target')

  const question = await Question.findById(questionId).lean()
  // Every applied delta corresponds to a real mutation, so the stored score
  // always equals the number of live vote documents (0 or 1).
  assert.equal(question.voteScore, count)
})

test('voting on your own question does not grant reputation', async () => {
  const { token } = await registerMember(ctx.request, 'self-voter@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  await ctx.request.post(`/api/questions/${questionId}/vote`).set(authHeader(token)).send({ value: 1 })

  const question = await Question.findById(questionId).lean()
  const owner = await (await import('../src/models/User.js')).User.findById(question.author).lean()
  assert.equal(owner.reputation, 1)
})

test('reputation moves from the voter to the author and back on retract', async () => {
  const author = await registerMember(ctx.request, 'author-gains@example.com')
  const voter = await registerMember(ctx.request, 'voter-gives@example.com')

  const q = await createQuestion(ctx.request, author.token)
  await ctx.request.post(`/api/questions/${q.id}/vote`).set(authHeader(voter.token)).send({ value: 1 })

  const { User } = await import('../src/models/User.js')
  const authorUser = await User.findById(author.user.id).lean()
  assert.equal(authorUser.reputation, 11) // 1 (signup) + 10 (upvote)

  // Retracting the vote (same value again) returns the reputation.
  await ctx.request.post(`/api/questions/${q.id}/vote`).set(authHeader(voter.token)).send({ value: 1 })
  const afterRetract = await User.findById(author.user.id).lean()
  assert.equal(afterRetract.reputation, 1)
})

test('the question author or an admin can delete a question (and it cascades)', async () => {
  const member = await registerMember(ctx.request, 'cascade-owner@example.com')
  const stranger = await registerMember(ctx.request, 'cascade-stranger@example.com')
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'cascade-admin@example.com')

  const questionId = (await createQuestion(ctx.request, member.token, { tags: ['cascade'] })).id

  const answer = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(member.token))
    .send({ body: 'An answer long enough to associate with the question.' })
  const answerId = answer.body.answer.id

  await ctx.request
    .post(`/api/questions/${questionId}/answers/${answerId}/vote`)
    .set(authHeader(admin.token))
    .send({ value: 1 })

  await Comment.create({
    question: questionId,
    answer: null,
    author: admin.user.id,
    body: 'A short comment to delete too.',
  })

  const forbidden = await ctx.request
    .delete(`/api/questions/${questionId}`)
    .set(authHeader(stranger.token))
  assert.equal(forbidden.status, 403)

  const nodelete = await ctx.request.delete(`/api/questions/${questionId}`)
  assert.equal(nodelete.status, 401)

  const removed = await ctx.request
    .delete(`/api/questions/${questionId}`)
    .set(authHeader(member.token))
  assert.equal(removed.status, 200)
  assert.equal(removed.body.ok, true)

  assert.equal(await Question.findById(questionId), null)
  assert.equal(await Answer.findById(answerId), null)
  assert.equal(await Vote.countDocuments({ targetId: answerId }), 0)
  assert.equal(await Comment.countDocuments({ question: questionId }), 0)

  const cascadeTag = await Tag.findOne({ name: 'cascade' })
  if (cascadeTag) assert.equal(cascadeTag.count, 0)

  // Admin can still delete too.
  const secondId = (await createQuestion(ctx.request, member.token, { tags: ['cascade'] })).id
  const adminOk = await ctx.request.delete(`/api/questions/${secondId}`).set(authHeader(admin.token))
  assert.equal(adminOk.status, 200)
})

test('only the author or an admin can edit a question', async () => {
  const owner = await registerMember(ctx.request, 'edit-owner@example.com')
  const stranger = await registerMember(ctx.request, 'edit-stranger@example.com')
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'edit-admin@example.com')

  const questionId = (await createQuestion(ctx.request, owner.token, { tags: ['edit-tag-a', 'edit-tag-b'] })).id

  const strangerEdit = await ctx.request
    .patch(`/api/questions/${questionId}`)
    .set(authHeader(stranger.token))
    .send({ title: 'A stranger rewrites this question sorry.' })
  assert.equal(strangerEdit.status, 403)

  const unauthenticated = await ctx.request
    .patch(`/api/questions/${questionId}`)
    .send({ title: 'No token, no dice, this title is long.' })
  assert.equal(unauthenticated.status, 401)

  const invalid = await ctx.request
    .patch(`/api/questions/${questionId}`)
    .set(authHeader(owner.token))
    .send({ title: 'short' })
  assert.equal(invalid.status, 422)

  const edited = await ctx.request
    .patch(`/api/questions/${questionId}`)
    .set(authHeader(owner.token))
    .send({
      title: 'The owner rewrote the title and this one is long enough.',
      tags: ['edit-tag-a', 'edit-tag-c'],
    })
  assert.equal(edited.status, 200)
  assert.equal(edited.body.question.title, 'The owner rewrote the title and this one is long enough.')
  assert.deepEqual(edited.body.question.tags, ['edit-tag-a', 'edit-tag-c'])

  const keptTag = await Tag.findOne({ name: 'edit-tag-a' })
  assert.equal(keptTag.count, 1)
  const newTag = await Tag.findOne({ name: 'edit-tag-c' })
  assert.equal(newTag.count, 1)
  const removedTag = await Tag.findOne({ name: 'edit-tag-b' })
  assert.equal(removedTag.count, 0)

  const adminEdit = await ctx.request
    .patch(`/api/questions/${questionId}`)
    .set(authHeader(admin.token))
    .send({ body: 'An admin expanded the body to be more helpful and also long enough.' })
  assert.equal(adminEdit.status, 200)
  assert.ok(adminEdit.body.question.body.includes('expanded'))
})

test('a vote can be removed explicitly with value 0', async () => {
  const { token } = await registerMember(ctx.request, 'remove-voter@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const bad = await ctx.request
    .post(`/api/questions/${questionId}/vote`)
    .set(authHeader(token))
    .send({ value: 5 })
  assert.equal(bad.status, 400)

  await ctx.request.post(`/api/questions/${questionId}/vote`).set(authHeader(token)).send({ value: 1 })

  const removed = await ctx.request
    .post(`/api/questions/${questionId}/vote`)
    .set(authHeader(token))
    .send({ value: 0 })
  assert.equal(removed.status, 200)
  assert.equal(removed.body.voteCount, 0)
  assert.equal(removed.body.userVote, 0)

  const count = await Vote.countDocuments({ targetType: 'question', targetId: questionId })
  assert.equal(count, 0)

  // Removing when no vote exists is a harmless no-op.
  const noop = await ctx.request
    .post(`/api/questions/${questionId}/vote`)
    .set(authHeader(token))
    .send({ value: 0 })
  assert.equal(noop.status, 200)
  assert.equal(noop.body.voteCount, 0)
})

test('creating questions keeps the Tag collection in sync', async () => {
  const { token } = await registerMember(ctx.request, 'tag-sync@example.com')
  await createQuestion(ctx.request, token, {
    title: 'Syncing tags is fun, and this title is long enough.',
    body: 'A body long enough to pass the minimum length requirement for a question.',
    tags: ['syncme'],
  })

  const tag = await Tag.findOne({ name: 'syncme' })
  assert.ok(tag)
  assert.equal(tag.count, 1)
})

test('tags are reused case-insensitively and listed with real question counts', async () => {
  const { token } = await registerMember(ctx.request, 'tag-dynamic@example.com')

  const first = await createQuestion(ctx.request, token, {
    title: 'How should React query tags be normalized in this project?',
    body: 'This body is long enough and checks that mixed case tags are accepted and normalized.',
    tags: ['React', 'MONGOdb', 'react'],
  })
  await createQuestion(ctx.request, token, {
    title: 'How should react tags filter only related questions here?',
    body: 'This second body is long enough and gives react two real questions.',
    tags: ['REACT', 'nodejs'],
  })

  assert.deepEqual(first.tags, ['react', 'mongodb'])
  assert.equal(await Tag.countDocuments({ name: 'react' }), 1)

  const tags = await ctx.request.get('/api/tags?q=react')
  const reactQuestionCount = await Question.countDocuments({ tags: 'react' })
  assert.equal(tags.status, 200)
  assert.equal(tags.body.tags.length, 1)
  assert.equal(tags.body.tags[0].name, 'react')
  assert.equal(tags.body.tags[0].count, reactQuestionCount)

  const filtered = await ctx.request.get('/api/questions?tag=React')
  assert.equal(filtered.status, 200)
  assert.equal(filtered.body.total, reactQuestionCount)
  assert.ok(filtered.body.questions.every((question) => question.tags.includes('react')))
})

test('GET /api/questions filters tags case-insensitively even for legacy mixed-case rows', async () => {
  const { user } = await registerMember(ctx.request, 'legacy-tag@example.com')
  await Question.collection.insertOne({
    title: 'How can old imported rows still match tag filters correctly?',
    body: 'This row bypasses model normalization to represent older mixed-case stored tags.',
    tags: ['React'],
    author: new ctx.mongoose.Types.ObjectId(user.id),
    voteScore: 0,
    viewCount: 0,
    answerCount: 0,
    lastActiveAt: null,
    acceptedAnswerId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  })

  const filtered = await ctx.request.get('/api/questions?tag=react')
  assert.equal(filtered.status, 200)
  assert.ok(filtered.body.questions.some((question) => question.tags.includes('React')))
})
