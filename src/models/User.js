import bcrypt from 'bcryptjs'
import mongoose from 'mongoose'

import { env } from '../config/env.js'

const { Schema } = mongoose

function slugifyUsername(value) {
  return String(value ?? 'member')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28) || 'member'
}

const userSchema = new Schema(
  {
    name: {
      type: String,
      required: [true, 'Name is required.'],
      trim: true,
      minlength: [2, 'Name must be at least 2 characters.'],
      maxlength: [60, 'Name must be at most 60 characters.'],
    },
    email: {
      type: String,
      required: [true, 'Email is required.'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Please provide a valid email address.'],
    },
    username: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
      minlength: [3, 'Username must be at least 3 characters.'],
      maxlength: [40, 'Username must be at most 40 characters.'],
      match: [/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, 'Username may contain lowercase letters, numbers and hyphens.'],
    },
    password: {
      type: String,
      required: [true, 'Password is required.'],
      minlength: [8, 'Password must be at least 8 characters.'],
      maxlength: [128, 'Password must be at most 128 characters.'],
      select: false,
    },
    role: {
      type: String,
      enum: {
        values: ['member', 'admin'],
        message: 'Unknown role: {VALUE}.',
      },
      default: 'member',
    },
    avatar: { type: String, default: '', maxlength: [500, 'Avatar URL must be at most 500 characters.'] },
    bio: { type: String, default: '', maxlength: [500, 'Bio must be at most 500 characters.'] },
    location: { type: String, default: null, maxlength: [80, 'Location must be at most 80 characters.'] },
    website: { type: String, default: null, maxlength: [200, 'Website must be at most 200 characters.'] },
    reputation: { type: Number, default: 0, min: 0 },
    isSuspended: { type: Boolean, default: false },
  },
  { timestamps: true },
)

userSchema.index({ reputation: -1, createdAt: -1 })

userSchema.pre('validate', function ensureUsername(next) {
  if (!this.username) {
    const base = slugifyUsername(this.name)
    const suffix = String(this._id).slice(-6)
    this.username = `${base}-${suffix}`.slice(0, 40).replace(/-+$/g, '')
  }
  next()
})

userSchema.pre('save', async function hashPassword(next) {
  if (!this.isModified('password')) return next()
  try {
    const salt = await bcrypt.genSalt(env.password.rounds)
    this.password = await bcrypt.hash(this.password, salt)
    return next()
  } catch (error) {
    return next(error)
  }
})

userSchema.methods.matchPassword = function matchPassword(candidate) {
  return bcrypt.compare(String(candidate ?? ''), this.password)
}

export const User = mongoose.model('User', userSchema)
