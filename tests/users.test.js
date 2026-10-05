import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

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

test('GET /api/users is public and returns moderation stats on each user', async () => {
  const bob = await registerMember(ctx.request, 'bob@example.com')
  const alice = await registerMember(ctx.request, 'alice@example.com')

  const q = await createQuestion(ctx.request, alice.token)
  await ctx.request.post(`/api/questions/${q.id}/answers`).set(authHeader(alice.token)).send({ body: 'An answer counted on alices profile.' })

  const res = await ctx.request.get('/api/users?limit=50')
  assert.equal(res.status, 200)
  assert.ok(Array.isArray(res.body.users))
  assert.equal(typeof res.body.total, 'number')
  assert.equal(res.body.page, 1)

  // The public directory identifies people by id/name, never by address.
  const aliceRow = res.body.users.find((u) => u.questionCount === 1 && u.answerCount === 1)
  assert.equal(aliceRow.isSuspended, false)
  assert.equal(typeof aliceRow.reputation, 'number')
  assert.ok(res.body.users.some((u) => u.questionCount === 0 && u.answerCount === 0))
  for (const row of res.body.users) {
    assert.equal(row.email, undefined, 'the member directory must not leak email addresses')
  }
})

test('GET /api/users/:id returns user + questions + answers for the profile', async () => {
  const member = await registerMember(ctx.request, 'profiled@example.com')
  const questionId = (await createQuestion(ctx.request, member.token)).id

  const res = await ctx.request.get(`/api/users/${member.user.id}`)
  assert.equal(res.status, 200)
  // A stranger's profile shows public stats, not their email address.
  assert.equal(res.body.user.email, undefined)
  assert.equal(res.body.user.id, member.user.id)
  assert.equal(res.body.questions.length, 1)
  assert.equal(res.body.questions[0].id, questionId)
  assert.ok(Array.isArray(res.body.answers))
  assert.equal(res.body.user.questionCount, 1)
})

test('GET /api/users/:id on an unknown user 404s', async () => {
  const res = await ctx.request.get('/api/users/000000000000000000000000')
  assert.equal(res.status, 404)
})

test('GET /api/users/me returns the authenticated user with activity stats', async () => {
  const unauth = await ctx.request.get('/api/users/me')
  assert.equal(unauth.status, 401)

  const { token, user } = await registerMember(ctx.request, 'viewer@example.com')
  const q = await createQuestion(ctx.request, token)

  const res = await ctx.request.get('/api/users/me').set(authHeader(token))
  assert.equal(res.status, 200)
  assert.equal(res.body.user.id, user.id)
  assert.equal(res.body.user.email, 'viewer@example.com')
  assert.equal(res.body.user.questionCount, 1)
  assert.equal(res.body.user.answerCount, 0)
  assert.equal(res.body.user.isSuspended, false)
  assert.equal(res.body.user.password, undefined)
  // Sanity: the user's question exists so the counts are real.
  assert.equal(q.id, (await ctx.request.get('/api/questions')).body.questions[0].id)
})

test('PATCH /api/users/me updates the profile and requires auth', async () => {
  const unauth = await ctx.request.patch('/api/users/me').send({ name: 'No Login' })
  assert.equal(unauth.status, 401)

  const { token } = await registerMember(ctx.request, 'editor@example.com')
  const res = await ctx.request.patch('/api/users/me').set(authHeader(token)).send({
    name: 'Edited Name',
    bio: 'A short bio about the edited profile.',
    location: 'Oslo, Norway',
    website: 'https://example.com/edited',
  })

  assert.equal(res.status, 200)
  assert.equal(res.body.user.name, 'Edited Name')
  assert.equal(res.body.user.bio, 'A short bio about the edited profile.')
  assert.equal(res.body.user.location, 'Oslo, Norway')
  assert.equal(res.body.user.website, 'https://example.com/edited')
})

test('PATCH /api/users/:id/status is admin-only and blocks suspending admins', async () => {
  const member = await registerMember(ctx.request, 'target@example.com')
  const other = await registerMember(ctx.request, 'nonadmin@example.com')

  const forbidden = await ctx.request
    .patch(`/api/users/${member.user.id}/status`)
    .set(authHeader(other.token))
    .send({ suspended: true })
  assert.equal(forbidden.status, 403)

  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'status-admin@example.com')
  const suspended = await ctx.request
    .patch(`/api/users/${member.user.id}/status`)
    .set(authHeader(admin.token))
    .send({ suspended: true })
  assert.equal(suspended.status, 200)
  assert.equal(suspended.body.ok, true)
  assert.equal(suspended.body.user.isSuspended, true)

  const cannotSuspendAdmin = await ctx.request
    .patch(`/api/users/${admin.user.id}/status`)
    .set(authHeader(admin.token))
    .send({ suspended: true })
  assert.equal(cannotSuspendAdmin.status, 403)

  // Suspended accounts can still log in but are blocked from acting.
  const login = await ctx.request.post('/api/auth/login').send({ email: 'target@example.com', password: 'password123' })
  assert.equal(login.status, 401)
  assert.equal(login.body.message, 'Your account is suspended.')
})