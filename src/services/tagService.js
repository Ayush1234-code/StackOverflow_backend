import { Question } from '../models/Question.js'
import { Tag } from '../models/Tag.js'
import { termRegex } from '../utils/helpers.js'

export async function questionTagCounts() {
  const rows = await Question.aggregate([
    { $unwind: '$tags' },
    { $group: { _id: '$tags', count: { $sum: 1 } } },
  ]).exec()

  return new Map(rows.map((row) => [row._id, row.count]))
}

export async function topQuestionTags(limit = 8) {
  const rows = await Question.aggregate([
    { $unwind: '$tags' },
    { $group: { _id: '$tags', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: limit },
  ]).exec()

  if (!rows.length) return []

  const descriptions = await Tag.find({ name: { $in: rows.map((row) => row._id) } })
    .select('name description')
    .lean()
  const byName = new Map(descriptions.map((tag) => [tag.name, tag.description || '']))

  return rows.map((row) => ({ name: row._id, description: byName.get(row._id) || '', count: row.count }))
}

export async function listTags({ q = '', sort = 'popular', skip = 0, limit = 36 } = {}) {
  const term = String(q ?? '').trim()
  const tagFilter = term ? { $or: [{ name: termRegex(term) }, { description: termRegex(term) }] } : {}
  const [tagDocs, counts] = await Promise.all([Tag.find(tagFilter).lean(), questionTagCounts()])

  const byName = new Map(tagDocs.map((tag) => [tag.name, { name: tag.name, description: tag.description || '' }]))
  if (term) {
    const regex = termRegex(term)
    for (const name of counts.keys()) {
      if (regex.test(name) && !byName.has(name)) byName.set(name, { name, description: '' })
    }
  } else {
    for (const name of counts.keys()) {
      if (!byName.has(name)) byName.set(name, { name, description: '' })
    }
  }

  const createdByName = new Map(tagDocs.map((tag) => [tag.name, tag.createdAt?.getTime?.() ?? 0]))
  const rows = [...byName.values()].map((tag) => ({ ...tag, count: counts.get(tag.name) ?? 0 }))
  rows.sort((a, b) => {
    if (sort === 'name') return a.name.localeCompare(b.name)
    if (sort === 'newest') {
      const createdA = createdByName.get(a.name) ?? 0
      const createdB = createdByName.get(b.name) ?? 0
      return createdB - createdA || a.name.localeCompare(b.name)
    }
    return b.count - a.count || a.name.localeCompare(b.name)
  })

  return { rows: rows.slice(skip, skip + limit), total: rows.length }
}
