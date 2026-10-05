// Test bootstrap: points at a dedicated database, wipes it, and builds an
// Express app wrapped in supertest. Every test file imports this and starts
// with a fresh, empty database.
const TEST_MONGODB_URI =
  process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/stackflow_test'

export async function setup() {
  // Cheap bcrypt rounds keep the suite fast. Must happen before importing
  // modules that read the environment.
  if (process.env.BCRYPT_ROUNDS === undefined) process.env.BCRYPT_ROUNDS = '4'
  process.env.NODE_ENV = 'test'
  process.env.MONGODB_URI = TEST_MONGODB_URI

  // The rate limiters are a production safeguard, but they would throttle the
  // suite itself: a suite registers dozens of accounts and the auth limiter
  // would start returning 429 and fail unrelated tests. Raised here rather than
  // disabled in the app, so the limiters still run in every test — they just do
  // not fire. Auth throttling is asserted directly against the limiter config.
  if (process.env.AUTH_RATE_LIMIT_MAX === undefined) process.env.AUTH_RATE_LIMIT_MAX = '100000'
  if (process.env.RATE_LIMIT_MAX === undefined) process.env.RATE_LIMIT_MAX = '1000000'

  const [{ createApp }, { connectDatabase, disconnectDatabase }, mongooseMod] = await Promise.all([
    import('../src/app.js'),
    import('../src/config/db.js'),
    import('mongoose'),
  ])
  const mongoose = mongooseMod.default

  await connectDatabase(TEST_MONGODB_URI)

  const dbName = extractDbName(TEST_MONGODB_URI)
  if (!/stackflow_test/i.test(dbName)) {
    throw new Error(`Refusing to wipe "${dbName}" — expected a test database.`)
  }
  const collections = mongoose.connection.collections
  await Promise.all(Object.values(collections).map((collection) => collection.deleteMany({})))

  const { default: supertest } = await import('supertest')
  const app = createApp()

  return {
    app,
    request: supertest(app),
    mongoose,
    disconnectDatabase,
  }
}

function extractDbName(uri) {
  try {
    const pathname = new URL(uri).pathname // /stackflow_test
    return pathname.replace(/^\//, '')
  } catch {
    return String(uri).split('?')[0].split('/').pop() || ''
  }
}

export async function teardown(ctx) {
  if (ctx && typeof ctx.disconnectDatabase === 'function') {
    await ctx.disconnectDatabase()
    return
  }
  // A failed setup may still have an open pool; close it so the runner exits.
  const mongoose = await import('mongoose')
  const { disconnectDatabase } = await import('../src/config/db.js')
  await disconnectDatabase().catch(() => {})
  if (mongoose.default.connection.readyState !== 0) {
    await mongoose.default.disconnect().catch(() => {})
  }
}

export async function registerMember(request, email) {
  const res = await request
    .post('/api/auth/register')
    .send({ name: 'Test Member', email, password: 'password123' })
  if (res.status !== 201) throw new Error(`registerMember failed: ${res.status} ${res.text}`)
  return res.body // { token, user }
}

export async function registerAdmin(request, mongoose, email) {
  const body = await registerMember(request, email)
  const { User } = await import('../src/models/User.js')
  await User.updateOne({ email }, { $set: { role: 'admin' } })
  return body
}

export function authHeader(token) {
  return { Authorization: `Bearer ${token}` }
}

export async function createQuestion(request, token, overrides = {}) {
  const res = await request
    .post('/api/questions')
    .set(authHeader(token))
    .send({
      title: 'How do I handle debouncing plus cancellation in a search box?',
      body: 'I need a stable debounce pattern that clears its timer on unmount and never runs after the component goes away. Please share an idiomatic solution.',
      tags: ['react', 'javascript'],
      ...overrides,
    })
  if (res.status !== 201) throw new Error(`createQuestion failed: ${res.status} ${res.text}`)
  return res.body.question
}