import mongoose from 'mongoose'

import { TAG_PATTERN } from '../utils/constants.js'

const { Schema } = mongoose

const tagSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      match: [TAG_PATTERN, 'Tag names may only contain letters, numbers, -, +, # and .'],
    },
    description: { type: String, default: '', maxlength: [300, 'Description must be at most 300 characters.'] },
    count: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true },
)

tagSchema.index({ count: -1, name: 1 })

export const Tag = mongoose.model('Tag', tagSchema)