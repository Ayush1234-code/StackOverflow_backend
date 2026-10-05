// Immutable edit history for questions and answers.
//
// The invariant under test is that history cannot be rewritten: every version
// that ever existed is still readable, version numbers are gapless, and the
// newest version is always exactly what the live document shows.
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'

import { authHeader, createQuestion, registerMember, setup, teardown } from './setup.js'

let ctx
let request

let author
let editor

before(async () => {
  ctx = await setup()
  request = ctx.request
})

after(async () => {
  await teardown(ctx)
})

afterEach(async () => {
  const collections = ctx.mongoose.connection.collections
  await Promise.all(Object.values(collections).map((collection) => collection.deleteMany({})))
})

/** Recreates the two members each test needs against a clean database. */
async function ensureMembers() {
  author = await registerMember(request, 'rev-author@example.com')
  editor = await registerMember(request, 'rev-editor@example.com')
}

/** Creates a question and returns its serialized id. */
async function ask(token = author.token, overrides) {
  return createQuestion(request, token, overrides)
}

/** Posts an answer and returns the serialized answer. */
async function answer(questionId, token = author.token, body = 'An initial answer body that is long enough.') {
  const res = await request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(token))
    .send({ body })
  assert.equal(res.status, 201, res.text)
  return res.body.answer
}

/** PATCHes a question and asserts success. */
async function editQuestion(questionId, token, patch) {
  const res = await request.patch(`/api/questions/${questionId}`).set(authHeader(token)).send(patch)
  assert.equal(res.status, 200, res.text)
  return res.body.question
}

/** Fetches a question's history list. */
async function history(questionId, query = '') {
  const res = await request.get(`/api/questions/${questionId}/history${query}`)
  assert.equal(res.status, 200, res.text)
  return res.body
}

/** Fetches an answer's history list. */
async function answerHistory(answerId, query = '') {
  const res = await request.get(`/api/answers/${answerId}/history${query}`)
  assert.equal(res.status, 200, res.text)
  return res.body
}

describe('question edit history', () => {
  it('records the original post as version 1', async () => {
    await ensureMembers()
    const question = await ask()

    const res = await history(question.id)
    assert.equal(res.total, 1)
    assert.equal(res.currentVersion, 1)

    const [first] = res.revisions
    assert.equal(first.version, 1)
    assert.equal(first.title, question.title)
    assert.equal(first.body, question.body)
    assert.deepEqual(first.tags, question.tags)
    assert.equal(first.editor.id, String(author.user.id))
    assert.ok(first.savedAt)
  })

  it('is readable without a session', async () => {
    await ensureMembers()
    const question = await ask()
    await editQuestion(question.id, author.token, { body: 'A revised body that is meaningfully different.' })

    const anonymous = await request.get(`/api/questions/${question.id}/history`)
    assert.equal(anonymous.status, 200)
    assert.equal(anonymous.body.total, 2)
  })

  it('adds a version for each real edit and numbers them without gaps', async () => {
    await ensureMembers()
    const question = await ask()

    await editQuestion(question.id, author.token, { title: 'A second title for the same question here' })
    await editQuestion(question.id, author.token, { body: 'A second body revision for the same question.' })
    await editQuestion(question.id, author.token, { body: 'A third body revision for the same question now.' })

    const res = await history(question.id)
    assert.equal(res.total, 4)
    assert.equal(res.currentVersion, 4)
    assert.deepEqual(
      res.revisions.map((row) => row.version),
      [4, 3, 2, 1],
      'history is newest first and the versions are gapless',
    )
  })

  it('never rewrites a stored version when the post changes again', async () => {
    await ensureMembers()
    const question = await ask()
    const originalBody = question.body

    await editQuestion(question.id, author.token, { body: 'The body after the first revision pass.' })
    await editQuestion(question.id, author.token, { body: 'The body after the second revision pass.' })

    // Version 1 still holds exactly what the post said when it was created.
    const v1 = await request.get(`/api/questions/${question.id}/history/1`)
    assert.equal(v1.status, 200, v1.text)
    assert.equal(v1.body.revision.body, originalBody)

    // And each stored version is still individually retrievable and distinct.
    const seen = new Set()
    for (const version of [1, 2, 3]) {
      const res = await request.get(`/api/questions/${question.id}/history/${version}`)
      assert.equal(res.status, 200, res.text)
      assert.equal(res.body.revision.version, version)
      seen.add(res.body.revision.body)
    }
    assert.equal(seen.size, 3)
  })

  it('does not add a version when an edit changes nothing', async () => {
    await ensureMembers()
    const question = await ask()

    // Re-saving the identical title, body and tags is not an edit.
    const res = await editQuestion(question.id, author.token, {
      title: question.title,
      body: question.body,
      tags: [...question.tags].reverse(),
    })

    assert.equal(res.title, question.title)
    const after = await history(question.id)
    assert.equal(after.total, 1, 're-saving identical content must not add history noise')
    assert.equal(after.currentVersion, 1)
  })

  it('treats a tag reorder as no change and a real tag change as a change', async () => {
    await ensureMembers()
    const question = await ask()

    // Reordered tags describe the same set, so this is not an edit.
    await editQuestion(question.id, author.token, { tags: [...question.tags].reverse() })
    assert.equal((await history(question.id)).total, 1)

    // A genuinely different tag set is an edit.
    await editQuestion(question.id, author.token, { tags: ['react', 'javascript', 'performance'] })
    assert.equal((await history(question.id)).total, 2)
  })

  it('records the title on question versions and null on nothing else', async () => {
    await ensureMembers()
    const question = await ask()
    await editQuestion(question.id, author.token, { title: 'A completely different question title now' })

    const res = await history(question.id)
    for (const row of res.revisions) {
      assert.equal(typeof row.title, 'string', 'question revisions always carry a title')
      assert.ok(Array.isArray(row.tags))
    }
    assert.equal(res.revisions[0].title, 'A completely different question title now')
    assert.equal(res.revisions[1].title, question.title)
  })

  it('paginates history and reports the live version even off the page', async () => {
    await ensureMembers()
    const question = await ask()
    for (let index = 0; index < 4; index += 1) {
      await editQuestion(question.id, author.token, { body: `Revision number ${index} of the question body.` })
    }

    const first = await history(question.id, '?page=1&limit=2')
    assert.equal(first.pageSize, 2)
    assert.equal(first.revisions.length, 2)
    assert.equal(first.total, 5)
    assert.equal(first.totalPages, 3)
    assert.equal(first.currentVersion, 5)
    assert.equal(first.revisions[0].version, 5)

    const last = await history(question.id, '?page=3&limit=2')
    assert.equal(last.page, 3)
    assert.equal(last.revisions.at(-1).version, 1)

    // Page 3 does not contain the live version, yet currentVersion still reports
    // it — so the UI can label the live row without a second request.
    assert.equal(last.currentVersion, 5)
    assert.ok(!last.revisions.some((row) => row.version === last.currentVersion))

    // Pages must not overlap.
    const page2 = await history(question.id, '?page=2&limit=2')
    const seen = new Set()
    for (const res of [first, page2, last]) {
      for (const row of res.revisions) {
        assert.ok(!seen.has(row.version), `version ${row.version} appeared on two pages`)
        seen.add(row.version)
      }
    }
    assert.equal(seen.size, 5)
  })

  it('serves an empty history rather than failing for an unedited question', async () => {
    await ensureMembers()
    const { Question } = await import('../src/models/Question.js')
    const question = await ask()
    // Remove the snapshot the creation path wrote, to prove the list tolerates a
    // post that somehow has no history yet.
    const { Revision } = await import('../src/models/Revision.js')
    await Revision.deleteMany({ contentType: 'question', contentId: question.id })
    assert.ok(await Question.exists({ _id: question.id }))

    const res = await history(question.id)
    assert.equal(res.total, 0)
    assert.equal(res.currentVersion, 0)
    assert.deepEqual(res.revisions, [])
    assert.equal(res.totalPages, 1)
  })

  it('attributes an edit to whoever made it', async () => {
    await ensureMembers()
    const question = await ask()

    // Promote the editor to admin so they may edit someone else's post.
    const { User } = await import('../src/models/User.js')
    await User.updateOne({ email: 'rev-editor@example.com' }, { $set: { role: 'admin' } })

    const forbidden = await request
      .patch(`/api/questions/${question.id}`)
      .set(authHeader(editor.token))
      .send({ body: 'An admin rewrite of this question body here.' })
    assert.equal(forbidden.status, 200, forbidden.text)

    const res = await history(question.id)
    assert.equal(res.revisions[0].version, 2)
    assert.equal(res.revisions[0].editor.id, String(editor.user.id))
    assert.equal(res.revisions[0].editor.name, editor.user.name)
    // Version 1 is still attributed to the member who wrote the post.
    assert.equal(res.revisions[1].editor.id, String(author.user.id))
  })

  it('refuses an edit from a member who is neither author nor admin', async () => {
    await ensureMembers()
    const question = await ask()

    const res = await request
      .patch(`/api/questions/${question.id}`)
      .set(authHeader(editor.token))
      .send({ body: 'A stranger trying to rewrite this question body here.' })
    assert.equal(res.status, 403)

    // A refused edit must not create a history row.
    const after = await history(question.id)
    assert.equal(after.total, 1)
    assert.equal(after.currentVersion, 1)
  })
})

describe('answer edit history', () => {
  it('records version 1 when the answer is posted', async () => {
    await ensureMembers()
    const question = await ask()
    const posted = await answer(question.id)

    const res = await answerHistory(posted.id)
    assert.equal(res.total, 1)
    assert.equal(res.currentVersion, 1)
    assert.equal(res.revisions[0].body, posted.body)
  })

  it('has no title or tags, because an answer has neither', async () => {
    await ensureMembers()
    const question = await ask()
    const posted = await answer(question.id)

    const res = await answerHistory(posted.id)
    assert.equal(res.revisions[0].title, null)
    assert.equal(res.revisions[0].tags, null)
  })

  it('versions each answer edit independently of its question', async () => {
    await ensureMembers()
    const question = await ask()
    const posted = await answer(question.id)

    const edit = await request
      .patch(`/api/answers/${posted.id}`)
      .set(authHeader(author.token))
      .send({ body: 'A revised answer body that is meaningfully different.' })
    assert.equal(edit.status, 200, edit.text)

    const answerRes = await answerHistory(posted.id)
    assert.equal(answerRes.total, 2)
    assert.equal(answerRes.currentVersion, 2)

    // The question's own history is untouched by an answer edit.
    const questionRes = await history(question.id)
    assert.equal(questionRes.total, 1)
    assert.equal(questionRes.currentVersion, 1)
  })

  it('serves a single answer version in full', async () => {
    await ensureMembers()
    const question = await ask()
    const posted = await answer(question.id)
    await request
      .patch(`/api/answers/${posted.id}`)
      .set(authHeader(author.token))
      .send({ body: 'The second stored version of this answer body text.' })

    const res = await request.get(`/api/answers/${posted.id}/history/1`)
    assert.equal(res.status, 200, res.text)
    assert.equal(res.body.revision.version, 1)
    assert.equal(res.body.revision.body, posted.body)
  })

  it('keeps answer history separate from a same-numbered question version', async () => {
    await ensureMembers()
    const question = await ask()
    const posted = await answer(question.id)

    await editQuestion(question.id, author.token, { body: 'The question body after one revision pass.' })
    await request
      .patch(`/api/answers/${posted.id}`)
      .set(authHeader(author.token))
      .send({ body: 'The answer body after one revision pass.' })

    // Both are "version 2", but they are different documents on different paths.
    const qv = await request.get(`/api/questions/${question.id}/history/2`)
    const av = await request.get(`/api/answers/${posted.id}/history/2`)
    assert.equal(qv.status, 200, qv.text)
    assert.equal(av.status, 200, av.text)
    assert.notEqual(qv.body.revision.body, av.body.revision.body)

    // Asking for an answer version on the question path must not resolve.
    const crossed = await request.get(`/api/questions/${question.id}/history/9`)
    assert.equal(crossed.status, 404)
  })
})

describe('history validation and missing content', () => {
  it('404s history for a question that does not exist', async () => {
    const res = await request.get('/api/questions/507f1f77bcf86cd799439011/history')
    assert.equal(res.status, 404)
    assert.match(res.body.message, /Question not found/)
  })

  it('404s history for an answer that does not exist', async () => {
    const res = await request.get('/api/answers/507f1f77bcf86cd799439011/history')
    assert.equal(res.status, 404)
    assert.match(res.body.message, /Answer not found/)
  })

  it('404s a version that was never stored', async () => {
    await ensureMembers()
    const question = await ask()

    const res = await request.get(`/api/questions/${question.id}/history/7`)
    assert.equal(res.status, 404)
    assert.match(res.body.message, /Revision 7 not found/)
  })

  it('rejects a malformed content id before touching the database', async () => {
    const bad = await request.get('/api/questions/not-an-id/history')
    assert.equal(bad.status, 422)

    const badAnswer = await request.get('/api/answers/not-an-id/history')
    assert.equal(badAnswer.status, 422)
  })

  it('rejects a malformed version number before touching the database', async () => {
    await ensureMembers()
    const question = await ask()

    for (const version of ['zero', '0', '-1', '1.5']) {
      const res = await request.get(`/api/questions/${question.id}/history/${version}`)
      assert.equal(res.status, 422, `version "${version}" should be rejected`)
    }
  })

  it('caps a client-supplied page size', async () => {
    await ensureMembers()
    const question = await ask()
    const res = await history(question.id, '?limit=5000')
    assert.ok(res.pageSize <= 50, `page size should be capped, got ${res.pageSize}`)
  })
})

describe('history follows the content it describes', () => {
  it('removes history when the post is deleted, leaving nothing dangling', async () => {
    await ensureMembers()
    const question = await ask()
    await editQuestion(question.id, author.token, { body: 'A body that will be deleted along with the post.' })

    const removed = await request.delete(`/api/questions/${question.id}`).set(authHeader(author.token))
    assert.equal(removed.status, 200, removed.text)

    const { Revision } = await import('../src/models/Revision.js')
    assert.equal(await Revision.countDocuments({ contentType: 'question', contentId: question.id }), 0)

    // And the history endpoint reports the content as gone rather than
    // serving an orphaned list of revisions.
    const res = await request.get(`/api/questions/${question.id}/history`)
    assert.equal(res.status, 404)
  })

  it('returns only the documented fields on each revision', async () => {
    await ensureMembers()
    const question = await ask()
    await editQuestion(question.id, author.token, { title: 'A revised title for this history field test' })

    const allowed = new Set(['id', 'version', 'title', 'body', 'tags', 'editor', 'savedAt'])
    const res = await history(question.id)
    for (const row of res.revisions) {
      for (const key of Object.keys(row)) {
        assert.ok(allowed.has(key), `unexpected field "${key}" leaked from the stored revision`)
      }
    }
    assert.deepEqual(Object.keys(res.revisions[0].editor).sort(), ['id', 'name', 'reputation'])
  })
})
