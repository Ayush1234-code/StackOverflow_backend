import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const PRODUCTION_FRONTEND = 'https://stack-overflow-frontend-neon.vercel.app'

test('production CORS allows only the deployed Vercel frontend origin and its API preflights', () => {
  const script = fileURLToPath(new URL('./cors.prod-check.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      RENDER: 'true',
      JWT_SECRET: 'test-jwt-secret-with-enough-entropy',
      MONGO_URI: 'mongodb://127.0.0.1:27017/stackflow_test',
      FRONTEND_URL: '',
      CORS_ORIGINS: '',
    },
  })

  if (result.status !== 0) {
    assert.fail(result.stderr || result.stdout || 'CORS production check failed')
  }
})
