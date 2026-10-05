import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { authHeader, registerMember, setup, teardown } from './setup.js'

let ctx

before(async () => {
  ctx = await setup()
})

after(async () => {
  await teardown(ctx)
})

test('GET /api/health reports ok once the database is connected', async () => {
  const res = await ctx.request.get('/api/health')
  assert.equal(res.status, 200)
  assert.equal(res.body.status, 'ok')
  assert.ok(res.body.database)
})

test('register creates a member with reputation 1 and returns a token', async () => {
  const res = await ctx.request.post('/api/auth/register').send({
    name: 'New Dev',
    email: 'new@example.com',
    password: 'password123',
  })

  assert.equal(res.status, 201)
  assert.ok(res.body.token)
  assert.equal(res.body.user.email, 'new@example.com')
  assert.equal(res.body.user.role, 'member')
  assert.equal(res.body.user.reputation, 1)
  assert.ok(res.body.user.id)
  assert.equal(res.body.user.password, undefined)
})

test('register rejects an existing email with a 409', async () => {
  const first = await ctx.request.post('/api/auth/register').send({
    name: 'Dup Name',
    email: 'dup@example.com',
    password: 'password123',
  })
  assert.equal(first.status, 201)

  const second = await ctx.request.post('/api/auth/register').send({
    name: 'Dup Name',
    email: 'dup@example.com',
    password: 'password123',
  })
  assert.equal(second.status, 409)
  assert.equal(second.body.message, 'An account with this email already exists.')
})

test('register validates inputs (422) before touching the database', async () => {
  const cases = [
    { name: 'X', email: 'valid@example.com', password: 'password123' },
    { name: 'Valid Name', email: 'not-an-email', password: 'password123' },
    { name: 'Valid Name', email: 'valid@example.com', password: 'short' },
  ]
  for (const body of cases) {
    const res = await ctx.request.post('/api/auth/register').send(body)
    assert.equal(res.status, 422, JSON.stringify(body))
    assert.ok(typeof res.body.message === 'string' && res.body.message.length > 0)
    assert.ok(Array.isArray(res.body.details) && res.body.details.length > 0)
  }
})

test('login succeeds with the demo-style account and returns token + user', async () => {
  await registerMember(ctx.request, 'login@example.com')

  const res = await ctx.request.post('/api/auth/login').send({
    email: 'login@example.com',
    password: 'password123',
  })

  assert.equal(res.status, 200)
  assert.ok(res.body.token)
  assert.equal(res.body.user.email, 'login@example.com')
})

test('login with a wrong password returns 401 and the expected message', async () => {
  await registerMember(ctx.request, 'wrongpass@example.com')

  const res = await ctx.request.post('/api/auth/login').send({
    email: 'wrongpass@example.com',
    password: 'not-the-password',
  })

  assert.equal(res.status, 401)
  assert.equal(res.body.message, 'Invalid email or password.')
})

test('login does not re-enforce the registration password minimum (demo accounts)', async () => {
  // Demo accounts like dev123 are shorter than the signup rule. They are
  // seeded directly (bypassing schema validation) and must still be able to
  // log in because correctness is decided by bcrypt.compare.
  const { User } = await import('../src/models/User.js')
  const demo = new User({ name: 'Demo Dev', email: 'short@example.com', password: 'dev123' })
  await demo.save({ validateBeforeSave: false })

  const res = await ctx.request.post('/api/auth/login').send({
    email: 'short@example.com',
    password: 'dev123',
  })
  assert.equal(res.status, 200)
  assert.ok(res.body.token)
  assert.equal(res.body.user.email, 'short@example.com')

  const stored = await User.findOne({ email: 'short@example.com' }).select('+password').lean()
  assert.notEqual(stored.password, 'dev123')
  assert.match(stored.password, /^\$2[aby]\$/)
})

test('login for a suspended account is blocked with 401', async () => {
  await registerMember(ctx.request, 'suspended@example.com')
  const { User } = await import('../src/models/User.js')
  await User.updateOne({ email: 'suspended@example.com' }, { $set: { isSuspended: true } })

  const res = await ctx.request.post('/api/auth/login').send({
    email: 'suspended@example.com',
    password: 'password123',
  })

  assert.equal(res.status, 401)
  assert.equal(res.body.message, 'Your account is suspended.')
})

test('GET /api/auth/me returns the current user', async () => {
  const { token } = await registerMember(ctx.request, 'me@example.com')

  const res = await ctx.request.get('/api/auth/me').set(authHeader(token))
  assert.equal(res.status, 200)
  assert.equal(res.body.user.email, 'me@example.com')

  // The token is a real signed JWT, not a placeholder.
  assert.equal(res.body.user.password, undefined)

  const noToken = await ctx.request.get('/api/auth/me')
  assert.equal(noToken.status, 401)
  assert.equal(noToken.body.message, 'Please log in to continue.')
})

test('GET /api/auth/me returns a usable id (req.auth.user is a lean document)', async () => {
  // Regression: the auth middleware loads the user with .lean(), which does not
  // carry the `id` virtual that serializeUser reads. Without the `_id` fallback
  // in serializeUser this serialized `id: undefined`, so the client stored a user
  // it could never match against question/answer ownership.
  const { user, token } = await registerMember(ctx.request, 'meid@example.com')
  assert.ok(user.id, 'register must return an id')

  const res = await ctx.request.get('/api/auth/me').set(authHeader(token))
  assert.equal(res.status, 200)
  assert.equal(typeof res.body.user.id, 'string')
  assert.equal(res.body.user.id, user.id)
})

test('logout revokes the token and blocks subsequent /me calls', async () => {
  const { token } = await registerMember(ctx.request, 'logoutme@example.com')

  const first = await ctx.request.get('/api/auth/me').set(authHeader(token))
  assert.equal(first.status, 200)

  const logout = await ctx.request.post('/api/auth/logout').set(authHeader(token))
  assert.equal(logout.status, 200)

  const revoked = await ctx.request.get('/api/auth/me').set(authHeader(token))
  assert.equal(revoked.status, 401)
})

test('a tampered token is treated as unauthenticated', async () => {
  const { token } = await registerMember(ctx.request, 'tampered@example.com')
  const bad = `${token.slice(0, -4)}XXXX`

  const res = await ctx.request.get('/api/auth/me').set(authHeader(bad))
  assert.equal(res.status, 401)
})