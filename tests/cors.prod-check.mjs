import assert from 'node:assert/strict'

const PRODUCTION_FRONTEND = 'https://stack-overflow-frontend-neon.vercel.app'

delete process.env.FRONTEND_URL
delete process.env.CORS_ORIGINS

const { env } = await import('../src/config/env.js')
assert.deepEqual(env.corsOrigins, [PRODUCTION_FRONTEND])

const { createApp } = await import('../src/app.js')
const { default: supertest } = await import('supertest')
const app = createApp()

for (const [path, method] of [
  ['/api/auth/login', 'POST'],
  ['/api/questions?sort=newest&limit=5', 'GET'],
]) {
  const res = await supertest(app)
    .options(path)
    .set('Origin', PRODUCTION_FRONTEND)
    .set('Access-Control-Request-Method', method)
    .set('Access-Control-Request-Headers', 'content-type,authorization')

  assert.equal(res.status, 204, `${path} should pass preflight`)
  assert.equal(res.headers['access-control-allow-origin'], PRODUCTION_FRONTEND)
  assert.match(res.headers['access-control-allow-methods'], new RegExp(`\\b${method}\\b`))
  assert.match(res.headers['access-control-allow-headers'], /content-type/i)
  assert.match(res.headers['access-control-allow-headers'], /authorization/i)
  assert.equal(res.headers['access-control-allow-credentials'], undefined)
}

const denied = await supertest(app)
  .options('/api/auth/login')
  .set('Origin', 'https://some-other-site.example')
  .set('Access-Control-Request-Method', 'POST')
assert.equal(denied.headers['access-control-allow-origin'], undefined)
