import crypto from 'node:crypto'

import mongoose from 'mongoose'

const { Schema } = mongoose

/**
 * Blacklist of revoked JWTs (used by the logout endpoint).
 * Tokens are stored hashed so the plaintext JWT never touches the database,
 * and the TTL index lets MongoDB clean up expired entries automatically.
 */
const tokenBlacklistSchema = new Schema({
  tokenHash: {
    type: String,
    required: true,
    unique: true,
  },
  expiresAt: {
    type: Date,
    required: true,
  },
})

tokenBlacklistSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

tokenBlacklistSchema.statics.hashToken = function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

export const TokenBlacklist = mongoose.model('TokenBlacklist', tokenBlacklistSchema)