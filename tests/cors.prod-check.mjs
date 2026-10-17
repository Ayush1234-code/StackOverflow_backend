import assert from 'node:assert/strict'

const PRODUCTION_FRONTEND = 'https://stack-overflow-frontend-vkd4.vercel.app'

delete process.env.FRONTEND_URL
delete process.env.CORS_ORIGINS

const { env } = await import('../src/config/env.js')
assert.ok(
  env.corsOrigins.includes(PRODUCTION_FRONTEND),
  `expected ${PRODUCTION_FRONTEND} in ${env.corsOrigins.join(', ')}`,
)

const { createApp } = await import('../src/app.js')
const { default: supertest } = await import('supertest')
const app = createApp()

const res = await supertest(app)
  .options('/api/auth/register')
  .set('Origin', PRODUCTION_FRONTEND)
  .set('Access-Control-Request-Method', 'POST')
  .set('Access-Control-Request-Headers', 'content-type,authorization')

assert.equal(res.status, 204)
assert.equal(res.headers['access-control-allow-origin'], PRODUCTION_FRONTEND)
