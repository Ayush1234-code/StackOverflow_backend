// The reputation ledger behind GET /api/users/me/reputation.
//
// Reputation cannot be forged, so every point the UI shows has to be explainable
// by an append-only row recording what caused it, when, and by whom. These tests
// assert the ledger reconciles against the stored total.
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'

import { authHeader, createQuestion, registerMember, setup, teardown } from './setup.js'

let ctx
let request

let author
let voter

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
  author = await registerMember(request, 'rep-author@example.com')
  voter = await registerMember(request, 'rep-voter@example.com')
}

/** Fetches the signed-in member's reputation ledger. */
async function ledger(token, query = '') {
  const res = await request.get(`/api/users/me/reputation${query}`).set(authHeader(token))
  assert.equal(res.status, 200, res.text)
  return res.body
}

/** Reads a user's stored reputation straight from the database. */
async function storedReputation(userId) {
  const { User } = await import('../src/models/User.js')
  const row = await User.findById(userId).select('reputation').lean()
  return row.reputation
}

/** Posts an answer to a question and returns it. */
async function answer(questionId, token = voter.token, body = 'An answer body that is comfortably long enough.') {
  const res = await request
    .post(`/api/questions/${questionId}/answers`)
    .set(authHeader(token))
    .send({ body })
  assert.equal(res.status, 201, res.text)
  return res.body.answer
}

describe('reputation ledger authorization', () => {
  it('refuses the ledger without a session', async () => {
    const res = await request.get('/api/users/me/reputation')
    assert.equal(res.status, 401)
  })

  it('never serves one member another member’s ledger', async () => {
    await ensureMembers()
    const question = await createQuestion(request, author.token)
    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(voter.token)).send({ value: 1 })

    // The voter earned nothing, so their own ledger is empty...
    const mine = await ledger(voter.token)
    assert.equal(mine.total, 0)
    assert.deepEqual(mine.events, [])

    // ...while the author has a real entry.
    const theirs = await ledger(author.token)
    assert.ok(theirs.total >= 1)
    assert.ok(
      !theirs.events.some((event) => event.delta === 0),
      'a member cannot read the ledger of an id they supply',
    )
  })
})

describe('reputation ledger contents', () => {
  it('starts empty for a brand new member', async () => {
    await ensureMembers()

    const res = await ledger(author.token)
    assert.equal(res.total, 0)
    assert.deepEqual(res.events, [])
    assert.equal(res.page, 1)
    assert.equal(res.totalPages, 1)
  })

  it('records an upstream question upvote with the acting voter', async () => {
    await ensureMembers()
    const question = await createQuestion(request, author.token)

    const vote = await request
      .post(`/api/questions/${question.id}/vote`)
      .set(authHeader(voter.token))
      .send({ value: 1 })
    assert.equal(vote.status, 200, vote.text)

    const res = await ledger(author.token)
    const event = res.events.find((row) => row.reason === 'question_upvoted')
    assert.ok(event, 'the author should have a question_upvoted entry')
    assert.equal(event.delta, 10)
    assert.equal(event.reason, 'question_upvoted')
    assert.equal(event.targetType, 'question')
    assert.equal(event.targetId, String(question.id))
    assert.equal(event.actor.id, String(voter.user.id))
    assert.ok(event.reputationAfter > event.reputationBefore)
    assert.ok(event.createdAt)
  })

  it('records a downvote as a negative delta, clipped by the zero floor', async () => {
    await ensureMembers()
    const question = await createQuestion(request, author.token)

    // Earn some reputation first so the full -2 penalty can land.
    const secondVoter = await registerMember(request, 'rep-voter-2@example.com')
    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(secondVoter.token)).send({ value: 1 })

    const downvote = await request
      .post(`/api/questions/${question.id}/vote`)
      .set(authHeader(voter.token))
      .send({ value: -1 })
    assert.equal(downvote.status, 200, downvote.text)

    const res = await ledger(author.token)
    const event = res.events.find((row) => row.reason === 'question_downvoted')
    assert.ok(event)
    assert.equal(event.delta, -2)
    assert.equal(await storedReputation(author.user.id), 9)
  })

  it('clips a penalty that would push reputation below zero', async () => {
    await ensureMembers()
    const question = await createQuestion(request, author.token)

    // The author starts at 1, so a -2 downvote can only take 1 off them.
    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(voter.token)).send({ value: -1 })

    const res = await ledger(author.token)
    const event = res.events.find((row) => row.reason === 'question_downvoted')
    assert.ok(event)
    assert.equal(event.delta, -1, 'the recorded delta is what was actually applied')
    assert.equal(event.reputationBefore, 1)
    assert.equal(event.reputationAfter, 0)
    assert.equal(await storedReputation(author.user.id), 0, 'reputation must never go negative')
  })

  it('records an answer upvote and an acceptance separately', async () => {
    await ensureMembers()
    const question = await createQuestion(request, author.token)
    const posted = await answer(question.id)

    await request
      .post(`/api/questions/${question.id}/answers/${posted.id}/vote`)
      .set(authHeader(author.token))
      .send({ value: 1 })

    const accept = await request
      .post(`/api/questions/${question.id}/answers/${posted.id}/accept`)
      .set(authHeader(author.token))
      .send({ value: 1 })
    assert.equal(accept.status, 200, accept.text)

    const res = await ledger(voter.token)
    const reasons = res.events.map((row) => row.reason)
    assert.ok(reasons.includes('answer_upvoted'), `expected answer_upvoted, got ${reasons.join(', ')}`)
    assert.ok(reasons.includes('answer_accepted'), `expected answer_accepted, got ${reasons.join(', ')}`)

    const accepted = res.events.find((row) => row.reason === 'answer_accepted')
    assert.equal(accepted.delta, 15)
    assert.equal(accepted.targetType, 'answer')
    assert.equal(accepted.targetId, String(posted.id))
  })

  it('reconciles the stored total against the sum of the ledger', async () => {
    await ensureMembers()
    const question = await createQuestion(request, author.token)
    const posted = await answer(question.id)

    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(voter.token)).send({ value: 1 })
    await request
      .post(`/api/questions/${question.id}/answers/${posted.id}/vote`)
      .set(authHeader(author.token))
      .send({ value: 1 })
    await request
      .post(`/api/questions/${question.id}/answers/${posted.id}/accept`)
      .set(authHeader(author.token))
      .send({ value: 1 })

    // New members start at 1, so the ledger sum is the total minus that seed.
    const startingReputation = 1
    const res = await ledger(voter.token)
    const summed = res.events.reduce((total, event) => total + event.delta, startingReputation)
    assert.equal(await storedReputation(voter.user.id), summed)
  })

  it('records a reversal rather than deleting the original entry', async () => {
    await ensureMembers()
    const question = await createQuestion(request, author.token)

    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(voter.token)).send({ value: 1 })
    const before = await ledger(author.token)
    const beforeCount = before.total

    // Retracting must leave an audit trail, not erase history.
    const retract = await request
      .post(`/api/questions/${question.id}/vote`)
      .set(authHeader(voter.token))
      .send({ value: 0 })
    assert.equal(retract.status, 200, retract.text)

    const after = await ledger(author.token)
    assert.ok(after.total > beforeCount, 'a retraction adds its own entry')
    const summed = after.events.reduce((total, event) => total + event.delta, 1)
    assert.equal(await storedReputation(author.user.id), summed)
  })

  it('orders the ledger newest first', async () => {
    await ensureMembers()
    const question = await createQuestion(request, author.token)
    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(voter.token)).send({ value: 1 })
    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(voter.token)).send({ value: -1 })

    const res = await ledger(author.token)
    const times = res.events.map((event) => new Date(event.createdAt).getTime())
    assert.deepEqual(times, [...times].sort((a, b) => b - a))
  })
})

describe('reputation ledger pagination', () => {
  /** Gives the voter enough ledger entries to need real pagination. */
  async function seedLedger() {
    await ensureMembers()
    const question = await createQuestion(request, author.token)
    const posted = await answer(question.id)

    // Several distinct voters so the answer accrues several separate entries.
    const extraVoters = []
    for (let index = 0; index < 4; index += 1) {
      extraVoters.push(await registerMember(request, `rep-extra-${index}@example.com`))
    }
    for (const extra of extraVoters) {
      const res = await request
        .post(`/api/questions/${question.id}/answers/${posted.id}/vote`)
        .set(authHeader(extra.token))
        .send({ value: 1 })
      assert.equal(res.status, 200, res.text)
    }

    await request
      .post(`/api/questions/${question.id}/answers/${posted.id}/accept`)
      .set(authHeader(author.token))
      .send({ value: 1 })
    return question
  }

  it('paginates without repeating or dropping entries', async () => {
    await seedLedger()

    // Four answer upvotes plus one acceptance.
    const full = await ledger(voter.token, '?limit=50')
    assert.equal(full.total, 5)
    assert.equal(full.pageSize, 50)

    const first = await ledger(voter.token, '?page=1&limit=2')
    assert.equal(first.pageSize, 2)
    assert.equal(first.revisions, undefined, 'the ledger is events, not revisions')
    assert.equal(first.events.length, 2)

    const seen = new Set()
    for (const page of [1, 2, 3]) {
      const res = await ledger(voter.token, `?page=${page}&limit=2`)
      assert.equal(res.page, page)
      for (const event of res.events) {
        assert.ok(!seen.has(event.id), `event ${event.id} appeared on two pages`)
        seen.add(event.id)
      }
    }

    assert.equal(seen.size, full.total)
  })

  it('clamps a page past the end to the last real page', async () => {
    await seedLedger()

    const res = await ledger(voter.token, '?page=99&limit=2')
    assert.equal(res.page, 3, 'page is clamped to the last page that exists')
    assert.equal(res.totalPages, 3)
    assert.deepEqual(res.events, [], 'there is nothing after the last page')
  })

  it('caps a client-supplied page size', async () => {
    await seedLedger()
    const res = await ledger(voter.token, '?limit=5000')
    assert.ok(res.pageSize <= 50, `page size should be capped, got ${res.pageSize}`)
  })

  it('serves a clamped page rather than failing past the end', async () => {
    await seedLedger()
    const res = await ledger(voter.token, '?page=99&limit=2')
    assert.equal(res.page, 3)
  })
})

describe('reputation cannot be forged', () => {
  it('cannot be set through the profile update route', async () => {
    await ensureMembers()

    const res = await request
      .patch('/api/users/me')
      .set(authHeader(author.token))
      .send({ name: 'Renamed Member', reputation: 999999, role: 'admin', id: '507f1f77bcf86cd799439011' })
    assert.equal(res.status, 200, res.text)

    // The profile update is an allow-list, so none of the privileged fields stuck.
    assert.equal(res.body.user.reputation, 1)
    assert.equal(res.body.user.role, 'member')
    assert.equal(await storedReputation(author.user.id), 1)
  })

  it('grants nothing for a self-upvote, and records nothing', async () => {
    await ensureMembers()
    const question = await createQuestion(request, author.token)

    const vote = await request
      .post(`/api/questions/${question.id}/vote`)
      .set(authHeader(author.token))
      .send({ value: 1 })
    assert.equal(vote.status, 200, vote.text)

    const res = await ledger(author.token)
    assert.equal(res.total, 0, 'a self-upvote must not create a ledger entry')
    assert.equal(await storedReputation(author.user.id), 1)
  })

  it('returns only the documented fields on each ledger entry', async () => {
    await ensureMembers()
    const question = await createQuestion(request, author.token)
    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(voter.token)).send({ value: 1 })

    const allowed = new Set([
      'id',
      'delta',
      'reason',
      'reputationBefore',
      'reputationAfter',
      'targetType',
      'targetId',
      'actor',
      'createdAt',
    ])
    const res = await ledger(author.token)
    assert.ok(res.events.length > 0)
    for (const event of res.events) {
      for (const key of Object.keys(event)) {
        assert.ok(allowed.has(key), `unexpected field "${key}" leaked from the stored event`)
      }
    }
  })
})
