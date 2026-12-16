import dotenv from 'dotenv'

dotenv.config({ quiet: true })

const isProd = process.env.NODE_ENV === 'production' || process.env.RENDER === 'true'

function required(name, fallback) {
  const value = process.env[name]
  if (value === undefined || value === '') {
    if (fallback !== undefined) return fallback
    throw new Error(`Missing required environment variable: ${name}`)
  }
  return value.trim()
}

function fromList(value, fallback) {
  if (value === undefined || value === '') return fallback
  return value
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
}

function normalizeOrigin(value) {
  if (!value) return null
  try {
    return new URL(value).origin
  } catch {
    return value.replace(/\/+$/, '')
  }
}

function positiveNumber(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Accepts MONGO_URI (Atlas convention) or the legacy MONGODB_URI. Everything
 * that still calls the old name keeps working; MONGO_URI wins when both are
 * set. In production a missing value is a hard error — the API must never
 * silently fall back to a localhost database.
 */
function resolveMongoUri() {
  const value = process.env.MONGO_URI?.trim() || process.env.MONGODB_URI?.trim() || ''
  if (value) return value
  if (!isProd) return 'mongodb://127.0.0.1:27017/stackflow'
  throw new Error('Missing required environment variable: MONGO_URI')
}

/**
 * Production is pinned to the deployed frontend origin. Local development can
 * override its localhost defaults with FRONTEND_URL or comma-separated
 * CORS_ORIGINS.
 */
/** The single production frontend origin allowed to call this API from browsers. */
const PRODUCTION_FRONTEND_ORIGIN = 'https://stack-overflow-frontend-neon.vercel.app'
function resolveCorsOrigins() {
  if (isProd) return [PRODUCTION_FRONTEND_ORIGIN]

  const explicit = fromList(process.env.CORS_ORIGINS, null) ?? []
  const frontendUrl = process.env.FRONTEND_URL?.trim()
  const origins = [
    ...new Set([...explicit, frontendUrl].map(normalizeOrigin).filter(Boolean)),
  ]
  if (origins.length) return origins
  return ['http://localhost:5173', 'http://localhost:4173']
}

/**
 * Behind a TLS-terminating proxy (Render, Vercel, nginx) the client IP only
 * reaches the app through X-Forwarded-For, which rate limiting depends on to
 * key per-client. Production trusts the nearest proxy by default; set
 * TRUST_PROXY=false to opt out.
 */
function resolveTrustProxy() {
  const raw = process.env.TRUST_PROXY
  return raw === undefined ? isProd : raw === 'true'
}

export const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  isProduction: isProd,

  port: positiveNumber(process.env.PORT, 4100),

  mongodbUri: resolveMongoUri(),
  dnsServers: fromList(process.env.DNS_SERVERS, []),

  jwt: {
    secret: required('JWT_SECRET'),
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  },

  corsOrigins: resolveCorsOrigins(),

  trustProxy: resolveTrustProxy(),

  rateLimit: {
    windowMs: positiveNumber(process.env.RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
    max: positiveNumber(process.env.RATE_LIMIT_MAX, 300),
    authMax: positiveNumber(process.env.AUTH_RATE_LIMIT_MAX, 50),
  },

  password: {
    minLength: positiveNumber(process.env.PASSWORD_MIN_LENGTH, 8),
    rounds: positiveNumber(process.env.BCRYPT_ROUNDS, 12),
  },
}
