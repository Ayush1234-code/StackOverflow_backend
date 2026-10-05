import { Router } from 'express'
import { body } from 'express-validator'

import { env } from '../config/env.js'
import { requireAuth, signToken } from '../middlewares/auth.js'
import { validate } from '../middlewares/validate.js'
import { User } from '../models/User.js'
import { TokenBlacklist } from '../models/TokenBlacklist.js'
import { AppError, unauthorizedError } from '../utils/AppError.js'
import { asyncHandler } from '../utils/helpers.js'
import { serializeUser } from '../utils/serializers.js'

const router = Router()

const emailRule = body('email')
  .trim()
  .isEmail()
  .withMessage('Please provide a valid email address.')
  .normalizeEmail()

// Login only bounds input size (bcrypt is intentionally slow, so a 50 MB
// "password" would tie up a worker). Correctness is decided by bcrypt.compare,
// not by re-enforcing the registration minimum — legacy/demo accounts such as
// "dev123" are shorter than the signup rule.
const loginRules = [
  emailRule,
  body('password')
    .isString()
    .withMessage('Password must be a string.')
    .isLength({ max: 128 })
    .withMessage('Password must be at most 128 characters.'),
]

const registerRules = [
  body('name')
    .trim()
    .isLength({ min: 2, max: 60 })
    .withMessage('Name must be between 2 and 60 characters.'),
  emailRule,
  body('password')
    .isLength({ min: env.password.minLength, max: 128 })
    .withMessage(`Password must be at least ${env.password.minLength} characters.`),
]

router.post(
  '/register',
  validate(registerRules),
  asyncHandler(async (req, res) => {
    const { name, email, password } = req.body

    const exists = await User.findOne({ email }).select('_id').lean()
    if (exists) {
      throw new AppError('An account with this email already exists.', 409)
    }

    // Signing up grants a starting reputation of 1, matching the mock.
    const user = await User.create({ name, email, password, reputation: 1 })
    const token = signToken(user)

    return res.status(201).json({ token, user: serializeUser(user, { includeEmail: true }) })
  }),
)

router.post(
  '/login',
  validate(loginRules),
  asyncHandler(async (req, res) => {
    const { email, password } = req.body
    const user = await User.findOne({ email }).select('+password')

    if (!user || !(await user.matchPassword(password))) {
      throw unauthorizedError('Invalid email or password.')
    }

    if (user.isSuspended) {
      throw unauthorizedError('Your account is suspended.')
    }

    const token = signToken(user)
    return res.json({ token, user: serializeUser(user, { includeEmail: true }) })
  }),
)

router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    return res.json({ user: serializeUser(req.auth.user, { includeEmail: true }) })
  }),
)

router.post(
  '/logout',
  requireAuth,
  asyncHandler(async (req, res) => {
    const token = req.auth.token
    if (token && req.auth.payload?.exp) {
      await TokenBlacklist.updateOne(
        { tokenHash: TokenBlacklist.hashToken(token) },
        {
          $setOnInsert: {
            tokenHash: TokenBlacklist.hashToken(token),
            expiresAt: new Date(req.auth.payload.exp * 1000),
          },
        },
        { upsert: true },
      )
    }
    return res.json({ message: 'Logged out.' })
  }),
)

export default router