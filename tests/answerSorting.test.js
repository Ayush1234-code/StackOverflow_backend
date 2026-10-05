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

async function postAnswer(token, questionId, body) {
  const res = await ctx.request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(token))
    .send({ body })
  assert.equal(res.status, 201, res.text)
  return res.body.answer
}

async function vote(token, questionId, answerId, value) {
  const res = await ctx.request
    .post(`/api/questions/${questionId}/answers/${answerId}/vote`)
    .set(authHeader(token))
    .send({ value })
  assert.equal(res.status, 200, res.text)
}

test('answers can be sorted by votes, newest, oldest and activity, and report the order used', async () => {
  const { token: asker, user: askerUser } = await registerMember(ctx.request, 'sort1@example.com')
  const { token: voter } = await registerMember(ctx.request, 'sort2@example.com')
  const questionId = (await createQuestion(ctx.request, asker)).id

  const first = await postAnswer(asker, questionId, 'The first answer, written before anything else happened.')
  const second = await postAnswer(asker, questionId, 'The second answer, written a moment later than the first one.')
  const third = await postAnswer(asker, questionId, 'The third answer, written last of the three in this question.')

  // Give the middle answer the most votes.
  await vote(voter, questionId, second.id, 1)
  await vote(asker, questionId, second.id, 1)

  const byVotes = await ctx.request.get(`/api/questions/${questionId}/answers?sort=votes`)
  assert.equal(byVotes.status, 200)
  assert.equal(byVotes.body.sort, 'votes')
  assert.deepEqual(byVotes.body.sorts, ['votes', 'newest', 'oldest', 'activity'])
  assert.deepEqual(
    byVotes.body.answers.map((a) => a.id),
    [second.id, first.id, third.id],
    'most voted first, then oldest first as the tiebreak',
  )

  const byNewest = await ctx.request.get(`/api/questions/${questionId}/answers?sort=newest`)
  assert.equal(byNewest.body.sort, 'newest')
  assert.deepEqual(
    byNewest.body.answers.map((a) => a.id),
    [third.id, second.id, first.id],
  )

  const byOldest = await ctx.request.get(`/api/questions/${questionId}/answers?sort=oldest`)
  assert.equal(byOldest.body.sort, 'oldest')
  assert.deepEqual(
    byOldest.body.answers.map((a) => a.id),
    [first.id, second.id, third.id],
  )

  // The default when no sort is requested.
  const noSort = await ctx.request.get(`/api/questions/${questionId}/answers`)
  assert.equal(noSort.body.sort, 'votes')
  assert.deepEqual(
    noSort.body.answers.map((a) => a.id),
    [second.id, first.id, third.id],
  )

  // An unknown sort falls back to the default instead of erroring.
  const bogus = await ctx.request.get(`/api/questions/${questionId}/answers?sort=chaos`)
  assert.equal(bogus.status, 200)
  assert.equal(bogus.body.sort, 'votes')

  void askerUser
})

test('the accepted answer stays pinned to the top in every sort', async () => {
  const { token: asker } = await registerMember(ctx.request, 'sort3@example.com')
  const { token: voter } = await registerMember(ctx.request, 'sort4@example.com')
  const questionId = (await createQuestion(ctx.request, asker)).id

  const plain = await postAnswer(asker, questionId, 'A perfectly good answer that will not be accepted here.')
  const accepted = await postAnswer(asker, questionId, 'The answer that the question author goes on to accept.')
  await postAnswer(asker, questionId, 'A later answer posted after the one that gets accepted.')

  await ctx.request
    .post(`/api/questions/${questionId}/answers/${accepted.id}/accept`)
    .set(authHeader(asker))

  for (const sort of ['votes', 'newest', 'oldest', 'activity']) {
    const res = await ctx.request.get(`/api/questions/${questionId}/answers?sort=${sort}`)
    assert.equal(
      res.body.answers[0].id,
      accepted.id,
      `accepted answer must lead the "${sort}" ordering`,
    )
    assert.ok(res.body.answers.some((a) => a.id === plain.id), 'no answer may be dropped')
    assert.equal(res.body.answers.length, 3)
  }
})

test('vote counts returned by a sort reflect the database, not the client', async () => {
  const { token: asker } = await registerMember(ctx.request, 'sort5@example.com')
  const { token: voter } = await registerMember(ctx.request, 'sort6@example.com')
  const questionId = (await createQuestion(ctx.request, asker)).id

  const answer = await postAnswer(asker, questionId, 'An answer that will collect a couple of upvotes here.')
  await vote(voter, questionId, answer.id, 1)
  await vote(asker, questionId, answer.id, 1)

  const res = await ctx.request.get(`/api/questions/${questionId}/answers?sort=votes`)
  assert.equal(res.body.answers[0].voteCount, 2)

  // The asker voted, so they see their own vote reflected back...
  const asAsker = await ctx.request
    .get(`/api/questions/${questionId}/answers?sort=votes`)
    .set(authHeader(asker))
  assert.equal(asAsker.body.answers[0].userVote, 1)

  // ...and an anonymous reader sees the count but no personal vote.
  const asAnon = await ctx.request.get(`/api/questions/${questionId}/answers?sort=votes`)
  assert.equal(asAnon.body.answers[0].userVote, 0)
})
