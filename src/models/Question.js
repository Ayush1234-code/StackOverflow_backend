import mongoose from 'mongoose'

import { LIMITS, TAG_PATTERN } from '../utils/constants.js'
import { normalizeTags } from '../utils/tags.js'

const { Schema } = mongoose

const questionSchema = new Schema(
  {
    title: {
      type: String,
      required: [true, 'Title is required.'],
      trim: true,
      minlength: [LIMITS.questionTitle.min, `Please write a title of at least ${LIMITS.questionTitle.min} characters.`],
      maxlength: [LIMITS.questionTitle.max, `Title must be at most ${LIMITS.questionTitle.max} characters.`],
    },
    body: {
      type: String,
      required: [true, 'Body is required.'],
      trim: true,
      minlength: [LIMITS.questionBody.min, `Please describe the problem in at least ${LIMITS.questionBody.min} characters.`],
      maxlength: [LIMITS.questionBody.max, `Body must be at most ${LIMITS.questionBody.max} characters.`],
    },
    author: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    tags: {
      type: [String],
      default: [],
      validate: {
        validator(tags) {
          return (
            Array.isArray(tags) &&
            tags.length >= LIMITS.tagsPerQuestion.min &&
            tags.length <= LIMITS.tagsPerQuestion.max &&
            tags.every(
              (tag) =>
                typeof tag === 'string' &&
                tag.length >= LIMITS.tag.min &&
                tag.length <= LIMITS.tag.max &&
                TAG_PATTERN.test(tag),
            )
          )
        },
        message: 'Provide 1-5 valid lowercase tags (letters, numbers, -, +, #, .).',
      },
    },
    voteScore: { type: Number, default: 0 },
    viewCount: { type: Number, default: 0 },
    answerCount: { type: Number, default: 0 },
    lastActiveAt: { type: Date, default: null },
    acceptedAnswerId: { type: Schema.Types.ObjectId, ref: 'Answer', default: null },
  },
  { timestamps: true },
)

questionSchema.index({ title: 'text', body: 'text' }, { name: 'question_fulltext' })
questionSchema.index({ createdAt: -1 })
questionSchema.index({ tags: 1, createdAt: -1 })
questionSchema.index({ author: 1, createdAt: -1 })
questionSchema.index({ lastActiveAt: -1 })
questionSchema.index({ answerCount: 1, createdAt: -1 })

questionSchema.pre('validate', function normalizeQuestionTags(next) {
  if (Array.isArray(this.tags)) this.tags = normalizeTags(this.tags)
  next()
})

export const Question = mongoose.model('Question', questionSchema)
