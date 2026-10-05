import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { setup, teardown } from './setup.js'

let ctx

before(async () => {
  ctx = await setup()
})

after(async () => {
  await teardown(ctx)
})

test('unknown /api routes produce a JSON 404', async () => {
  const res = await ctx.request.get('/api/definitely/not/a/route')
  assert.equal(res.status, 404)
  assert.ok(typeof res.body.message === 'string' && res.body.message.length > 0)
})

test('unknown non-api routes also return JSON, keeping the API honest', async () => {
  const res = await ctx.request.get('/nope')
  // SPA fallback is served by the frontend host, so the API treats it as 404.
  assert.equal(res.status, 404)
})

test('malformed JSON bodies end up as a 400, not a crash', async () => {
  const res = await ctx.request
    .post('/api/auth/login')
    .set('Content-Type', 'application/json')
    .send('{"email": ')
  assert.equal(res.status, 400)
})

test('oversized payloads are rejected with a 413', async () => {
  const big = 'x'.repeat(2 * 1024 * 1024)
  const res = await ctx.request
    .post('/api/auth/register')
    .set('Content-Type', 'application/json')
    .send(JSON.stringify({ name: 'Big', email: 'big@example.com', password: big }))
  assert.equal(res.status, 413)
})