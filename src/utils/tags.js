export function normalizeTag(tag) {
  return String(tag ?? '').trim().toLowerCase()
}

export function normalizeTags(tags) {
  if (!Array.isArray(tags)) return tags
  return [...new Set(tags.map(normalizeTag).filter(Boolean))]
}
