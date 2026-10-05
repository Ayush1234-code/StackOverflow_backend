// Backend-powered search: free text across title/body/tags, plus the tag, author
// and status filters the search page exposes.
//
// Search input is escaped before it becomes a regex, so these tests also stand in
// for the injection surface: a term that would be catastrophic as a raw pattern
// must simply match nothing rather than hang or error.
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'

import { authHeader, createQuestion, registerMember, setup, teardown } from './setup.js'

let ctx
let request

let alice
let bob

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

/** Recreates the members each test needs against a clean database. */
async function ensureMembers() {
  const first = await registerMember(request, 'search-alice@example.com')
  const second = await registerMember(request, 'search-bob@example.com')
  // Registration always uses the same display name, so give them distinct ones.
  await rename(first.token, 'Alice')
  await rename(second.token, 'Bob')
  alice = first
  bob = second
}

/** Updates the signed-in member's display name. */
async function rename(token, name) {
  const res = await request.patch('/api/users/me').set(authHeader(token)).send({ name })
  assert.equal(res.status, 200, res.text)
  return res.body.user
}

/** Asks a question and returns it. */
async function ask(token, overrides) {
  return createQuestion(request, token, overrides)
}

/** Answers a question and returns the answer. */
async function answer(questionId, token, body) {
  const res = await request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(token))
    .send({ body })
  assert.equal(res.status, 201, res.text)
  return res.body.answer
}

/** Runs a search and asserts it succeeded. */
async function search(query = '') {
  const res = await request.get(`/api/search${query}`)
  assert.equal(res.status, 200, res.text)
  return res.body
}

/** Titles of the questions a search returned, in the order the server chose. */
function titles(body) {
  return (body.questions ?? []).map((question) => question.title)
}

// Most tests only care about the title or the tag, so they reuse this filler
// body. It has to clear the same minimum length as any real post.
const PLACEHOLDER_BODY = 'A filler body that clears the minimum length validation rule.'

describe('search is public', () => {
  it('serves results without a session', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A public question about debouncing timers' })

    const res = await search('?q=debouncing')
    assert.equal(res.scope, 'questions')
    assert.equal(res.total, 1)
    assert.equal(res.questions[0].title, 'A public question about debouncing timers')
  })

  it('personalises votes and bookmarks for a signed-in viewer', async () => {
    await ensureMembers()
    const question = await ask(alice.token, { title: 'A question about optimistic UI updates' })

    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(bob.token)).send({ value: 1 })
    await request.post(`/api/bookmarks/${question.id}`).set(authHeader(bob.token))

    const anonymous = await search('?q=optimistic')
    assert.equal(anonymous.questions[0].userVote, 0)
    assert.equal(anonymous.questions[0].isBookmarked, false)

    const forBob = await request.get('/api/search?q=optimistic').set(authHeader(bob.token))
    assert.equal(forBob.body.questions[0].userVote, 1)
    assert.equal(forBob.body.questions[0].isBookmarked, true)
  })
})

describe('free text search', () => {
  it('matches on the title', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'Understanding the event loop and microtasks' })

    const res = await search('?q=microtasks')
    assert.equal(res.total, 1)
  })

  it('matches on the body', async () => {
    await ensureMembers()
    await ask(alice.token, {
      title: 'An entirely unrelated headline for this test',
      body: 'The body explains that promises resolve in a microtask, which is the detail being searched for.',
      tags: ['javascript'],
    })

    const res = await search('?q=microtask')
    assert.equal(res.total, 1)
  })

  it('matches on an exact tag even when the title and body do not mention it', async () => {
    await ensureMembers()
    await ask(alice.token, {
      title: 'A headline with nothing searchable in it whatsoever',
      body: 'A body that also avoids the search term completely.',
      tags: ['kubernetes'],
    })

    const res = await search('?q=kubernetes')
    assert.equal(res.total, 1)
    assert.deepEqual(res.questions[0].tags, ['kubernetes'])
  })

  it('is case insensitive', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'Handling Postgres connection pools' })

    for (const term of ['postgres', 'Postgres', 'POSTGRES']) {
      const res = await search(`?q=${encodeURIComponent(term)}`)
      assert.equal(res.total, 1, `"${term}" should match regardless of case`)
    }
  })

  it('matches partial words rather than requiring whole tokens', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'Understanding memoization in React' })

    assert.equal((await search('?q=memoiz')).total, 1)
    assert.equal((await search('?q=react')).total, 1)
  })

  it('returns nothing rather than every question when nothing matches', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A question about entirely unrelated subject matter' })

    const res = await search('?q=zzzzznotpresentanywhere')
    assert.equal(res.total, 0)
    assert.deepEqual(res.questions, [])
    assert.equal(res.totalPages, 1)
  })

  it('treats regex metacharacters as literal text', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A question about escaping user input safely' })

    // These would be catastrophic or syntactically invalid as raw patterns.
    for (const term of ['.*', 'a+b', '(', '[a-z', '\\d+', '(a+)+$', '^question']) {
      const res = await search(`?q=${encodeURIComponent(term)}`)
      assert.ok(Array.isArray(res.questions), `"${term}" must still return an array`)
    }
  })

  it('escapes a term that contains a live regex so it matches literally', async () => {
    await ensureMembers()
    // Only one of these holds the literal text "one." — the other has "oneX".
    await ask(alice.token, { title: 'Why does one. appear at the end here' })
    await ask(alice.token, { title: 'Why does oneX appear at the end here' })

    // Unescaped, "one." is a wildcard that would sweep in "oneX" as well.
    const literal = await search('?q=one.')
    assert.equal(literal.total, 1)
    assert.equal(titles(literal)[0], 'Why does one. appear at the end here')
  })
})

describe('search filters', () => {
  it('narrows to a single tag', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A tagged with react here', body: PLACEHOLDER_BODY, tags: ['react'] })
    await ask(alice.token, { title: 'A tagged with python here', body: PLACEHOLDER_BODY, tags: ['python'] })

    const res = await search('?tag=react')
    assert.equal(res.total, 1)
    assert.equal(res.tag, 'react')
    assert.deepEqual(res.questions[0].tags, ['react'])
  })

  it('narrows to one author by display name', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A question written by Alice here', body: PLACEHOLDER_BODY, tags: ['react'] })
    await ask(bob.token, { title: 'A question written by Bob here', body: PLACEHOLDER_BODY, tags: ['react'] })

    const res = await search('?user=Alice')
    assert.equal(res.user, 'Alice')
    assert.equal(res.total, 1)
    assert.equal(titles(res)[0], 'A question written by Alice here')

    const byBob = await search('?user=Bob')
    assert.equal(byBob.total, 1)
    assert.equal(titles(byBob)[0], 'A question written by Bob here')
  })

  it('returns zero results for an author who does not exist, not every question', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A question from a real member here', body: PLACEHOLDER_BODY, tags: ['react'] })

    const res = await search('?user=NobodyWithThisName')
    assert.equal(res.total, 0)
    assert.deepEqual(res.questions, [])
  })

  it('combines a tag and an author filter', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'Alice react question here', body: PLACEHOLDER_BODY, tags: ['react'] })
    await ask(alice.token, { title: 'Alice python question here', body: PLACEHOLDER_BODY, tags: ['python'] })
    await ask(bob.token, { title: 'Bob react question here', body: PLACEHOLDER_BODY, tags: ['react'] })

    const res = await search('?tag=react&user=Alice')
    assert.equal(res.total, 1)
    assert.equal(titles(res)[0], 'Alice react question here')
  })

  it('filters to unanswered questions', async () => {
    await ensureMembers()
    const answered = await ask(alice.token, { title: 'A question that will be answered', body: PLACEHOLDER_BODY, tags: ['react'] })
    await ask(alice.token, { title: 'A question left unanswered here', body: PLACEHOLDER_BODY, tags: ['react'] })
    await answer(answered.id, bob.token, 'Here is a sufficiently long answer body.')

    const res = await search('?unanswered=1')
    assert.equal(res.total, 1)
    assert.equal(titles(res)[0], 'A question left unanswered here')
    assert.equal(res.filters.unanswered, true)
  })

  it('filters to answered questions', async () => {
    await ensureMembers()
    const answered = await ask(alice.token, { title: 'A question that will be answered', body: PLACEHOLDER_BODY, tags: ['react'] })
    await ask(alice.token, { title: 'A question left unanswered here', body: PLACEHOLDER_BODY, tags: ['react'] })
    await answer(answered.id, bob.token, 'Here is a sufficiently long answer body.')

    const res = await search('?answered=1')
    assert.equal(res.total, 1)
    assert.equal(titles(res)[0], 'A question that will be answered')
  })

  it('supports unanswered and answered as sort values', async () => {
    await ensureMembers()
    const answered = await ask(alice.token, { title: 'A question that will be answered', body: PLACEHOLDER_BODY, tags: ['react'] })
    await ask(alice.token, { title: 'A question left unanswered here', body: PLACEHOLDER_BODY, tags: ['react'] })
    await answer(answered.id, bob.token, 'Here is a sufficiently long answer body.')

    const unanswered = await search('?sort=unanswered')
    assert.equal(titles(unanswered)[0], 'A question left unanswered here')

    const answeredRes = await search('?sort=answered')
    assert.equal(titles(answeredRes)[0], 'A question that will be answered')
  })

  it('ignores an unknown sort value rather than failing', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A question with a nonsense sort applied', body: PLACEHOLDER_BODY, tags: ['react'] })

    const res = await search('?sort=definitely-not-a-sort')
    assert.ok(res.total >= 0)
  })

  it('defaults to newest with no text term, since relevance has nothing to rank on', async () => {
    await ensureMembers()
    const older = await ask(alice.token, { title: 'The older of the two questions', body: PLACEHOLDER_BODY, tags: ['react'] })
    const newer = await ask(alice.token, { title: 'The newer of the two questions', body: PLACEHOLDER_BODY, tags: ['react'] })

    const res = await search('?tag=react')
    assert.equal(res.sort, 'newest')
    assert.equal(titles(res)[0], newer.title)
    assert.notEqual(older.title, newer.title)
  })
})

describe('relevance ranking', () => {
  it('ranks a title hit above a body hit', async () => {
    await ensureMembers()
    await ask(alice.token, {
      title: 'A headline about caching strategies',
      body: 'A body that shares nothing with the term being searched for at all.',
      tags: ['general'],
    })
    await ask(alice.token, {
      title: 'A headline about something unrelated entirely',
      body: 'This body happens to mention caching strategies in passing.',
      tags: ['general'],
    })

    const res = await search('?q=caching%20strategies')
    assert.equal(res.sort, 'relevance')
    assert.equal(res.total, 2)
    assert.equal(titles(res)[0], 'A headline about caching strategies')
  })

  it('breaks relevance ties on the vote score', async () => {
    await ensureMembers()
    const first = await ask(alice.token, { title: 'A headline about caching strategies', body: PLACEHOLDER_BODY, tags: ['general'] })
    await ask(alice.token, { title: 'Another headline about caching strategies', body: PLACEHOLDER_BODY, tags: ['general'] })

    const voter = await registerMember(request, 'search-voter@example.com')
    await request.post(`/api/questions/${first.id}/vote`).set(authHeader(voter.token)).send({ value: 1 })

    const res = await search('?q=caching%20strategies')
    assert.equal(titles(res)[0], 'A headline about caching strategies')
  })

  it('ranks a tag hit above a body-only hit', async () => {
    await ensureMembers()
    await ask(alice.token, {
      title: 'A headline entirely unrelated to the term',
      body: 'The body mentions terraform somewhere.',
      tags: ['general'],
    })
    await ask(alice.token, {
      title: 'Another unrelated headline here entirely',
      body: 'An entirely unrelated filler body for this comparison test.',
      tags: ['terraform'],
    })

    const res = await search('?q=terraform')
    assert.equal(titles(res)[0], 'Another unrelated headline here entirely')
  })
})

describe('other scopes', () => {
  it('finds members by display name', async () => {
    await ensureMembers()

    const res = await search('?scope=users&q=Ali')
    assert.equal(res.scope, 'users')
    assert.equal(res.total, 1)
    assert.equal(res.users[0].name, 'Alice')
    assert.equal(typeof res.users[0].reputation, 'number')
  })

  it('does not leak member email addresses in the user scope', async () => {
    await ensureMembers()
    const res = await search('?scope=users&q=Alice')

    for (const user of res.users) {
      assert.equal(user.email, undefined, 'search results must not include contact details')
      assert.deepEqual(
        Object.keys(user).sort(),
        ['_id', 'avatar', 'bio', 'createdAt', 'id', 'location', 'name', 'reputation', 'role', 'username', 'website'],
      )
    }
  })

  it('finds answers by body text', async () => {
    await ensureMembers()
    const question = await ask(alice.token, { title: 'A question with an answerable body', body: PLACEHOLDER_BODY, tags: ['react'] })
    await answer(question.id, bob.token, 'Use an AbortController to cancel the in-flight request cleanly.')

    const res = await search('?scope=answers&q=AbortController')
    assert.equal(res.scope, 'answers')
    assert.equal(res.total, 1)
    assert.equal(res.answers[0].body.includes('AbortController'), true)
  })

  it('narrows answers to one author', async () => {
    await ensureMembers()
    const question = await ask(alice.token, { title: 'A question with two distinct answers', body: PLACEHOLDER_BODY, tags: ['react'] })
    await answer(question.id, alice.token, 'The first answer from Alice about caching.')
    await answer(question.id, bob.token, 'The second answer from Bob about caching.')

    const res = await search('?scope=answers&q=caching&user=Bob')
    assert.equal(res.total, 1)
    assert.equal(res.answers[0].author.name, 'Bob')
  })

  it('exposes the questionId on an answer so it can be linked back', async () => {
    await ensureMembers()
    const question = await ask(alice.token, { title: 'A question with one findable answer', body: PLACEHOLDER_BODY, tags: ['react'] })
    await answer(question.id, bob.token, 'A distinctly searchable phrase inside this answer.')

    const res = await search('?scope=answers&q=distinctly searchable')
    assert.equal(res.total, 1)
    assert.equal(res.answers[0].questionId, String(question.id))
  })
})

describe('search pagination', () => {
  it('paginates without repeating or dropping questions', async () => {
    await ensureMembers()
    for (let index = 0; index < 5; index += 1) {
      await ask(alice.token, { title: `A paginated question number ${index}`, body: PLACEHOLDER_BODY, tags: ['react'] })
    }

    const first = await search('?tag=react&page=1&limit=2')
    assert.equal(first.pageSize, 2)
    assert.equal(first.total, 5)
    assert.equal(first.totalPages, 3)
    assert.equal(first.questions.length, 2)

    const seen = new Set()
    for (const page of [1, 2, 3]) {
      const res = await search(`?tag=react&page=${page}&limit=2`)
      assert.equal(res.page, page)
      for (const question of res.questions) {
        assert.ok(!seen.has(question.id), `question ${question.id} appeared on two pages`)
        seen.add(question.id)
      }
    }
    assert.equal(seen.size, 5)
  })

  it('caps a client-supplied page size', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A question used for the page size cap test', body: PLACEHOLDER_BODY, tags: ['react'] })

    const res = await search('?tag=react&limit=5000')
    assert.ok(res.pageSize <= 50, `page size should be capped, got ${res.pageSize}`)
  })

  it('clamps an out-of-range page instead of failing', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A question used for the page clamp test', body: PLACEHOLDER_BODY, tags: ['react'] })

    const res = await search('?tag=react&page=99')
    assert.equal(res.page, 1)
  })

  it('treats a nonsense page as the first page', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A question used for the bad page param test', body: PLACEHOLDER_BODY, tags: ['react'] })

    for (const value of ['abc', '-1', '0']) {
      const res = await search(`?tag=react&page=${value}`)
      assert.equal(res.page, 1, `page=${value} should fall back to page 1`)
    }
  })
})

describe('search edge cases', () => {
  it('returns everything with no parameters at all', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A question returned by an empty search', body: PLACEHOLDER_BODY, tags: ['react'] })

    const res = await search('')
    assert.equal(res.total, 1)
    assert.equal(res.query, '')
  })

  it('collapses a repeated query parameter instead of throwing', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A question for the repeated param test', body: PLACEHOLDER_BODY, tags: ['react'] })

    const res = await search('?q=a&q=b')
    assert.ok(Array.isArray(res.questions))
  })

  it('reports the echoed query so the client can confirm what was searched', async () => {
    await ensureMembers()
    const res = await search('?q=react&tag=react&sort=newest')
    assert.equal(res.scope, 'questions')
    assert.equal(res.query, 'react')
    assert.equal(res.tag, 'react')
    assert.equal(res.sort, 'newest')
  })

  it('keeps the Tag collection in step with the questions search returns', async () => {
    await ensureMembers()
    await ask(alice.token, { title: 'A question that should create real tags', body: PLACEHOLDER_BODY, tags: ['searchtest'] })

    const { Tag } = await import('../src/models/Tag.js')
    assert.equal(await Tag.countDocuments({ name: 'searchtest' }), 1)
  })
})
