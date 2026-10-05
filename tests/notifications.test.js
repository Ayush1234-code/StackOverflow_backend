import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'

import { authHeader, createQuestion, registerMember, setup, teardown } from './setup.js'

let ctx
let request

const ASKER = 'notif-asker@example.com'
const ANSWERER = 'notif-answerer@example.com'
const BYSTANDER = 'notif-bystander@example.com'

let asker
let answerer
let bystander

before(async () => {
  ctx = await setup()
  request = ctx.request
})

after(async () => {
  await teardown(ctx)
})

// Each test starts from an empty database, so notification counts are provable
// rather than a sum of whatever earlier tests left behind.
afterEach(async () => {
  const collections = ctx.mongoose.connection.collections
  await Promise.all(Object.values(collections).map((collection) => collection.deleteMany({})))
})

/** Registers the three members every test in this file shares. */
async function seedMembers() {
  asker = await registerMember(request, ASKER)
  answerer = await registerMember(request, ANSWERER)
  bystander = await registerMember(request, BYSTANDER)
}

beforeEach(seedMembers)

/** Asks a question as the asker and returns it. */
async function ask() {
  return createQuestion(request, asker.token)
}

/** Posts an answer to a question and returns it. */
async function answer(question, token = answerer.token) {
  const res = await request
    .post(`/api/questions/${question.id}/answers`)
    .set(authHeader(token))
    .send({ body: 'You can debounce in an effect and clear the timer in its cleanup function.' })
  assert.equal(res.status, 201, res.text)
  return res.body.answer
}

/**
 * Seeds three notifications for the asker (one answer, two comments) and
 * returns their inbox response.
 */
async function seedInbox() {
  const question = await ask()
  const posted = await answer(question)
  await request
    .post('/api/comments')
    .set(authHeader(bystander.token))
    .send({ questionId: question.id, body: 'First follow-up comment.' })
  await request
    .post('/api/comments')
    .set(authHeader(bystander.token))
    .send({ questionId: question.id, body: 'Second follow-up comment.' })
  assert.ok(posted)
  return request.get('/api/notifications').set(authHeader(asker.token))
}

describe('notification authorization', () => {
  it('refuses to list notifications without a session', async () => {
    const res = await request.get('/api/notifications')
    assert.equal(res.status, 401)
  })

  it('refuses the unread count without a session', async () => {
    const res = await request.get('/api/notifications/unread-count')
    assert.equal(res.status, 401)
  })

  it('refuses to mark a notification read without a session', async () => {
    const res = await request.post('/api/notifications/507f1f77bcf86cd799439011/read')
    assert.equal(res.status, 401)
  })

  it('refuses read-all without a session', async () => {
    const res = await request.post('/api/notifications/read-all')
    assert.equal(res.status, 401)
  })

  it('never exposes another member’s inbox', async () => {
    const question = await ask()
    await answer(question)

    const mine = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(mine.status, 200)
    assert.ok(mine.body.notifications.length > 0, 'asker should have been notified')

    const theirs = await request.get('/api/notifications').set(authHeader(bystander.token))
    assert.equal(theirs.status, 200)
    assert.equal(theirs.body.total, 0)
    assert.deepEqual(theirs.body.notifications, [])
    assert.equal(theirs.body.unreadCount, 0)
  })

  it('will not let one member mark another member’s notification read', async () => {
    const question = await ask()
    await answer(question)

    const mine = await request.get('/api/notifications').set(authHeader(asker.token))
    const target = mine.body.notifications[0].id

    const res = await request.post(`/api/notifications/${target}/read`).set(authHeader(bystander.token))
    assert.equal(res.status, 404)

    // The notification is still unread for its actual owner.
    const after = await request.get('/api/notifications/unread-count').set(authHeader(asker.token))
    assert.equal(after.body.unreadCount, 1)
  })

  it('ignores any recipient the client tries to supply', async () => {
    const question = await ask()
    await answer(question)

    const res = await request
      .post('/api/notifications/read-all')
      .set(authHeader(asker.token))
      .send({ recipient: String(bystander.user.id) })

    assert.equal(res.status, 200)
    assert.equal(res.body.unreadCount, 0)

    // The bystander was never a recipient, so nothing was created for them.
    const bystanderInbox = await request.get('/api/notifications').set(authHeader(bystander.token))
    assert.equal(bystanderInbox.body.total, 0)
  })
})

describe('notification generation', () => {
  it('notifies the asker when an answer is posted', async () => {
    const question = await ask()
    const posted = await answer(question)

    const res = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(res.status, 200)
    assert.equal(res.body.total, 1)

    const [item] = res.body.notifications
    assert.equal(item.type, 'answer_posted')
    assert.equal(item.questionId, String(question.id))
    assert.equal(item.answerId, String(posted.id))
    assert.equal(item.read, false)
    assert.equal(item.readAt, null)
    assert.equal(item.actor.id, String(answerer.user.id))
    assert.equal(item.actor.name, answerer.user.name)
    assert.ok(item.link.includes(String(question.id)))
    assert.ok(item.createdAt)
  })

  it('does not notify an author about their own answer', async () => {
    const question = await ask()
    // The asker answers their own question.
    const posted = await answer(question, asker.token)

    const res = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(res.status, 200)
    assert.equal(res.body.total, 0)
    assert.equal(res.body.unreadCount, 0)
    assert.ok(posted)
  })

  it('notifies the asker when a comment lands on their question', async () => {
    const question = await ask()
    const res = await request
      .post('/api/comments')
      .set(authHeader(bystander.token))
      .send({ questionId: question.id, body: 'Which debounce duration are you targeting?' })

    assert.equal(res.status, 201, res.text)

    const inbox = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(inbox.body.total, 1)
    assert.equal(inbox.body.notifications[0].type, 'comment_posted')
    assert.equal(inbox.body.notifications[0].answerId, null)
  })

  it('notifies the answer author, not the asker, for a comment on an answer', async () => {
    const question = await ask()
    const posted = await answer(question)

    const res = await request
      .post('/api/comments')
      .set(authHeader(bystander.token))
      .send({ questionId: question.id, answerId: posted.id, body: 'This is exactly the pattern I needed.' })

    assert.equal(res.status, 201, res.text)

    const answererInbox = await request.get('/api/notifications').set(authHeader(answerer.token))
    assert.equal(answererInbox.body.total, 1)
    assert.equal(answererInbox.body.notifications[0].type, 'comment_posted')
    assert.equal(answererInbox.body.notifications[0].answerId, String(posted.id))

    // The asker only has the answer notification, not a comment one.
    const askerInbox = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(askerInbox.body.total, 1)
    assert.equal(askerInbox.body.notifications[0].type, 'answer_posted')
  })

  it('notifies the answer author when their answer is accepted', async () => {
    const question = await ask()
    const posted = await answer(question)

    const accept = await request
      .post(`/api/questions/${question.id}/answers/${posted.id}/accept`)
      .set(authHeader(asker.token))
      .send({ value: 1 })
    assert.equal(accept.status, 200, accept.text)

    const inbox = await request.get('/api/notifications').set(authHeader(answerer.token))
    assert.equal(inbox.body.total, 1)
    assert.equal(inbox.body.notifications[0].type, 'answer_accepted')
    assert.equal(inbox.body.notifications[0].actor.id, String(asker.user.id))
  })

  it('does not notify anyone when the asker accepts their own answer', async () => {
    const question = await ask()
    const posted = await answer(question, asker.token)

    const accept = await request
      .post(`/api/questions/${question.id}/answers/${posted.id}/accept`)
      .set(authHeader(asker.token))
      .send({ value: 1 })
    assert.equal(accept.status, 200, accept.text)

    const inbox = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(inbox.body.total, 0)
  })

  it('notifies the question author on the transition to an upvote', async () => {
    const question = await ask()

    const vote = await request
      .post(`/api/questions/${question.id}/vote`)
      .set(authHeader(answerer.token))
      .send({ value: 1 })
    assert.equal(vote.status, 200, vote.text)

    const inbox = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(inbox.body.total, 1)
    assert.equal(inbox.body.notifications[0].type, 'content_upvoted')
    assert.equal(inbox.body.notifications[0].message, 'Your question was upvoted.')
  })

  it('does not notify the author when they upvote their own post', async () => {
    const question = await ask()

    const vote = await request
      .post(`/api/questions/${question.id}/vote`)
      .set(authHeader(asker.token))
      .send({ value: 1 })
    assert.equal(vote.status, 200, vote.text)

    const inbox = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(inbox.body.total, 0)
  })

  it('does not re-notify on a downvote, and re-notifies when an upvote returns', async () => {
    const question = await ask()

    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(answerer.token)).send({ value: -1 })
    let inbox = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(inbox.body.total, 0, 'a downvote is not something to interrupt someone about')

    // Flipping down to up re-opens the same notification rather than stacking
    // a second copy.
    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(answerer.token)).send({ value: 1 })
    inbox = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(inbox.body.total, 1)
  })

  it('keeps retracting a vote from re-notifying the author', async () => {
    const question = await ask()

    await request.post(`/api/questions/${question.id}/vote`).set(authHeader(answerer.token)).send({ value: 1 })
    const retract = await request
      .post(`/api/questions/${question.id}/vote`)
      .set(authHeader(answerer.token))
      .send({ value: 0 })
    assert.equal(retract.status, 200, retract.text)

    const inbox = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(inbox.body.total, 1, 'retracting leaves the existing alert alone')
  })

  it('does not duplicate a notification when the same event repeats', async () => {
    const question = await ask()
    const posted = await answer(question)

    // Directly re-run the same notify the answer route runs.
    const { notifyAnswerPosted } = await import('../src/services/notificationService.js')
    const { Question } = await import('../src/models/Question.js')
    const { Answer } = await import('../src/models/Answer.js')
    const storedQuestion = await Question.findById(question.id).lean()
    const storedAnswer = await Answer.findById(posted.id).lean()

    await notifyAnswerPosted({ question: storedQuestion, answer: storedAnswer, actor: answerer.user })
    await notifyAnswerPosted({ question: storedQuestion, answer: storedAnswer, actor: answerer.user })

    const inbox = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(inbox.body.total, 1)
    assert.ok(storedQuestion && storedAnswer)
  })
})

describe('notification inbox', () => {
  it('returns an envelope with pagination and an unread count', async () => {
    const res = await seedInbox()
    assert.equal(res.status, 200)
    assert.equal(typeof res.body.total, 'number')
    assert.equal(typeof res.body.page, 'number')
    assert.equal(typeof res.body.pageSize, 'number')
    assert.equal(typeof res.body.totalPages, 'number')
    assert.equal(res.body.unreadCount, 3)
    assert.ok(res.body.total >= 3)
  })

  it('orders the inbox newest first', async () => {
    const res = await seedInbox()
    const times = res.body.notifications.map((item) => new Date(item.createdAt).getTime())
    const sorted = [...times].sort((a, b) => b - a)
    assert.deepEqual(times, sorted)
  })

  it('paginates the inbox without losing the unread count', async () => {
    await seedInbox()

    const first = await request.get('/api/notifications?page=1&limit=2').set(authHeader(asker.token))
    assert.equal(first.status, 200)
    assert.equal(first.body.pageSize, 2)
    assert.equal(first.body.notifications.length, 2)
    assert.equal(first.body.unreadCount, 3)

    const second = await request.get('/api/notifications?page=2&limit=2').set(authHeader(asker.token))
    assert.equal(second.status, 200)
    assert.equal(second.body.page, 2)
    assert.ok(second.body.notifications.length >= 1)

    const firstIds = new Set(first.body.notifications.map((item) => item.id))
    for (const item of second.body.notifications) {
      assert.ok(!firstIds.has(item.id), 'pages must not repeat notifications')
    }
  })

  it('caps a client-supplied page size', async () => {
    await seedInbox()

    const res = await request.get('/api/notifications?limit=5000').set(authHeader(asker.token))
    assert.equal(res.status, 200)
    assert.ok(res.body.pageSize <= 50, `page size should be capped, got ${res.body.pageSize}`)
  })

  it('filters to unread on request', async () => {
    const seeded = await seedInbox()
    const firstId = seeded.body.notifications[0].id

    await request.post(`/api/notifications/${firstId}/read`).set(authHeader(asker.token))

    const res = await request.get('/api/notifications?unread=1').set(authHeader(asker.token))
    assert.equal(res.status, 200)
    assert.ok(res.body.notifications.length >= 1)
    for (const item of res.body.notifications) {
      assert.equal(item.read, false)
    }
    assert.equal(res.body.unreadCount, 2)
  })

  it('serves an empty inbox rather than failing for a brand new member', async () => {
    const res = await request.get('/api/notifications').set(authHeader(bystander.token))
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.notifications, [])
    assert.equal(res.body.total, 0)
    assert.equal(res.body.totalPages, 1)
    assert.equal(res.body.unreadCount, 0)
  })

  it('returns only the documented fields on each notification', async () => {
    const res = await seedInbox()
    const allowed = new Set([
      'id',
      'type',
      'message',
      'link',
      'questionId',
      'answerId',
      'actor',
      'read',
      'readAt',
      'createdAt',
    ])
    for (const item of res.body.notifications) {
      for (const key of Object.keys(item)) {
        assert.ok(allowed.has(key), `unexpected field "${key}" leaked from the stored document`)
      }
      assert.deepEqual(Object.keys(item.actor ?? {}).sort(), ['id', 'name', 'reputation'])
    }
  })
})

describe('reading notifications', () => {
  it('marks one notification read and decrements the unread count', async () => {
    const question = await ask()
    await answer(question)

    const inbox = await request.get('/api/notifications').set(authHeader(asker.token))
    const id = inbox.body.notifications[0].id
    assert.equal(inbox.body.unreadCount, 1)

    const res = await request.post(`/api/notifications/${id}/read`).set(authHeader(asker.token))
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.notification.id, id)
    assert.ok(res.body.notification.readAt)
    assert.equal(res.body.unreadCount, 0)

    const after = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(after.body.notifications[0].read, true)
    assert.equal(after.body.unreadCount, 0)
  })

  it('is idempotent when the same notification is marked read twice', async () => {
    const question = await ask()
    await answer(question)

    const inbox = await request.get('/api/notifications').set(authHeader(asker.token))
    const id = inbox.body.notifications[0].id

    const first = await request.post(`/api/notifications/${id}/read`).set(authHeader(asker.token))
    const second = await request.post(`/api/notifications/${id}/read`).set(authHeader(asker.token))

    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.equal(second.body.unreadCount, 0)

    // The original timestamp survives, so a double click cannot rewrite history.
    assert.equal(second.body.notification.readAt, first.body.notification.readAt)
  })

  it('rejects a malformed notification id before touching the database', async () => {
    const res = await request.post('/api/notifications/not-an-id/read').set(authHeader(asker.token))
    assert.equal(res.status, 422)
  })

  it('404s a well-formed id that does not belong to the caller', async () => {
    const res = await request
      .post('/api/notifications/507f1f77bcf86cd799439011/read')
      .set(authHeader(asker.token))
    assert.equal(res.status, 404)
  })

  it('marks everything read in one call and reports how many changed', async () => {
    await seedInbox()

    const res = await request.post('/api/notifications/read-all').set(authHeader(asker.token))
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.marked, 3)
    assert.equal(res.body.unreadCount, 0)

    const after = await request.get('/api/notifications').set(authHeader(asker.token))
    assert.equal(after.body.unreadCount, 0)
    for (const item of after.body.notifications) {
      assert.equal(item.read, true)
    }
  })

  it('read-all only clears the caller’s own inbox', async () => {
    // Each member authors something that earns them an alert, so the scoping is
    // provable: every inbox starts with something unread in it.
    const askerQuestion = await ask()
    const askerAnswer = await answer(askerQuestion)
    assert.ok(askerAnswer, 'asker is alerted by the answer')

    // The asker upvotes the answer, which earns the *answerer* an alert.
    const answerVote = await request
      .post(`/api/questions/${askerQuestion.id}/answers/${askerAnswer.id}/vote`)
      .set(authHeader(asker.token))
      .send({ value: 1 })
    assert.equal(answerVote.status, 200, answerVote.text)

    // The bystander asks a question of their own and the answerer replies, which
    // earns the *bystander* an alert.
    const bystanderQuestion = await createQuestion(request, bystander.token, {
      title: 'Why does my debounced search input fire twice on the same keystroke?',
      body: 'A short but sufficiently long body explaining the double dispatch problem I am hitting.',
      tags: ['react'],
    })
    const bystanderAnswer = await answer(bystanderQuestion, answerer.token)
    assert.ok(bystanderAnswer)

    for (const [who, token] of [
      ['asker', asker.token],
      ['answerer', answerer.token],
      ['bystander', bystander.token],
    ]) {
      const before = await request.get('/api/notifications/unread-count').set(authHeader(token))
      assert.ok(before.body.unreadCount > 0, `${who} inbox should start unread, got ${before.body.unreadCount}`)
    }

    const res = await request.post('/api/notifications/read-all').set(authHeader(asker.token))
    assert.equal(res.status, 200)
    assert.ok(res.body.marked >= 1)
    assert.equal(res.body.unreadCount, 0)

    assert.equal((await request.get('/api/notifications/unread-count').set(authHeader(asker.token))).body.unreadCount, 0)
    assert.ok(
      (await request.get('/api/notifications/unread-count').set(authHeader(answerer.token))).body.unreadCount > 0,
      'another member’s inbox must survive someone else’s read-all',
    )
    assert.ok(
      (await request.get('/api/notifications/unread-count').set(authHeader(bystander.token))).body.unreadCount > 0,
      'another member’s inbox must survive someone else’s read-all',
    )
  })

  it('read-all on an empty inbox is a harmless no-op', async () => {
    const res = await request.post('/api/notifications/read-all').set(authHeader(bystander.token))
    assert.equal(res.status, 200)
    assert.equal(res.body.marked, 0)
    assert.equal(res.body.unreadCount, 0)
  })

  it('keeps the unread count in step with GET /api/users/me', async () => {
    const question = await ask()
    await answer(question)

    const count = await request.get('/api/notifications/unread-count').set(authHeader(asker.token))
    const me = await request.get('/api/users/me').set(authHeader(asker.token))

    assert.equal(count.status, 200)
    assert.equal(me.status, 200)
    assert.equal(me.body.unreadCount, count.body.unreadCount)
    assert.equal(me.body.unreadCount, 1)

    await request.post('/api/notifications/read-all').set(authHeader(asker.token))
    const after = await request.get('/api/users/me').set(authHeader(asker.token))
    assert.equal(after.body.unreadCount, 0)
  })
})
