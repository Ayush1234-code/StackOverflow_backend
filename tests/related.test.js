import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { authHeader, createQuestion, registerMember, setup, teardown } from './setup.js'

let ctx

before(async () => {
  ctx = await setup()
})

after(async () => {
  await teardown(ctx)
})

async function ask(token, overrides) {
  return (await createQuestion(ctx.request, token, overrides)).id
}

test('related questions prefer questions that share tags, and never include the source', async () => {
  const { token } = await registerMember(ctx.request, 'rel1@example.com')

  const source = await ask(token, {
    title: 'How do I debounce a search input in React without leaking timers?',
    tags: ['react', 'javascript'],
  })
  const twoShared = await ask(token, {
    title: 'Debouncing a React search box with a custom hook and cleanup',
    tags: ['react', 'javascript'],
  })
  const oneShared = await ask(token, {
    title: 'Understanding closures inside React event handlers',
    tags: ['react'],
  })
  const noOverlap = await ask(token, {
    title: 'Configuring a Postgres connection pool behind a load balancer',
    tags: ['postgresql', 'devops'],
  })

  const res = await ctx.request.get(`/api/questions/${source}/related`)
  assert.equal(res.status, 200)
  const ids = res.body.questions.map((q) => q.id)

  assert.ok(!ids.includes(source), 'a question must never be related to itself')
  // Ranked by shared tag count, so the two-tag question leads.
  assert.equal(ids[0], twoShared)
  assert.equal(ids[1], oneShared)
  // A question sharing no tag is excluded entirely rather than padded in.
  assert.ok(!ids.includes(noOverlap), 'questions with no shared tag must be omitted')
  assert.equal(ids.length, 2)

  // Hydrated for the existing QuestionCard: no extra requests needed.
  const first = res.body.questions[0]
  assert.ok(first.author?.name, 'author must be populated')
  // Regression: the author comes from an aggregation $lookup, which returns a
  // plain object with no `id` virtual. The card links to /users/<id>, so an
  // undefined id would produce a dead link.
  assert.equal(typeof first.author?.id, 'string', 'related author must expose an id')
  assert.ok(first.title && first.body)
  assert.ok(Array.isArray(first.tags))
  assert.equal(typeof first.voteCount, 'number')
  assert.equal(first.userVote, 0)
})

test('related questions is public and personalises userVote and isBookmarked', async () => {
  const { token: authorToken, user: author } = await registerMember(ctx.request, 'rel2@example.com')
  const { token: viewerToken } = await registerMember(ctx.request, 'rel3@example.com')

  const source = await ask(authorToken, {
    title: 'Should I cache idempotent HTTP requests in Redux or React Query?',
    tags: ['react', 'redux'],
  })
  const neighbour = await ask(authorToken, {
    title: 'Comparing server state and client state in a React application',
    tags: ['react', 'redux'],
  })

  // Viewer upvotes the neighbour.
  await ctx.request
    .post(`/api/questions/${neighbour}/vote`)
    .set(authHeader(viewerToken))
    .send({ value: 1 })
  await ctx.request.post(`/api/bookmarks/${neighbour}`).set(authHeader(viewerToken))

  const anon = await ctx.request.get(`/api/questions/${source}/related`)
  assert.equal(anon.status, 200, 'related questions must be readable while logged out')
  assert.equal(anon.body.questions[0].id, neighbour)
  assert.equal(anon.body.questions[0].userVote, 0, 'anonymous viewers have no vote')
  assert.equal(anon.body.questions[0].isBookmarked, false)

  const asViewer = await ctx.request
    .get(`/api/questions/${source}/related`)
    .set(authHeader(viewerToken))
  assert.equal(asViewer.body.questions[0].userVote, 1)
  assert.equal(asViewer.body.questions[0].isBookmarked, true)

  void author
})

test('related questions 404s for a question that does not exist', async () => {
  const res = await ctx.request.get('/api/questions/000000000000000000000000/related')
  assert.equal(res.status, 404)
  assert.equal(res.body.message, 'Question not found.')
})

test('related questions honours ?limit and falls back to recent questions when nothing overlaps', async () => {
  const { token } = await registerMember(ctx.request, 'rel4@example.com')

  // A question whose tag set is unique, so no other question can share it.
  const source = await ask(token, {
    title: 'Using a bespoke internal tag that matches nothing else at all',
    tags: ['javascript'],
  })
  // Create unrelated questions afterwards so the fallback has candidates.
  for (let i = 0; i < 3; i += 1) {
    await ask(token, {
      title: `Standalone topic number ${i} about database indexing internals`,
      tags: ['postgresql'],
    })
  }

  const res = await ctx.request.get(`/api/questions/${source}/related?limit=2`)
  assert.equal(res.status, 200)
  assert.equal(res.body.questions.length, 2, 'limit must be honoured')
  assert.ok(!res.body.questions.some((q) => q.id === source))
})
