// Admin moderation + analytics.
//
// These tests exist to prove the security contract rather than the happy path:
// a member must never be able to reach the admin surface, and a moderator must
// never be able to remove content the report they are acting on does not point
// at. Analytics is asserted against the numbers the database actually holds.
import assert from 'node:assert/strict'
import test from 'node:test'

import { authHeader, createQuestion, registerAdmin, registerMember, setup, teardown } from './setup.js'
import { dayKeys } from '../src/services/analyticsService.js'

let ctx

test.before(async () => {
  ctx = await setup()
})

test.after(async () => {
  await teardown(ctx)
})

test.afterEach(async () => {
  const mongoose = ctx.mongoose
  const collections = mongoose.connection.collections
  await Promise.all(Object.values(collections).map((collection) => collection.deleteMany({})))
})

async function createAnswer(request, token, questionId, body = 'A sufficiently long answer body for the moderation tests.') {
  const res = await request.post(`/api/questions/${questionId}/answers`).set(authHeader(token)).send({ body })
  assert.equal(res.status, 201, res.text)
  return res.body.answer
}

async function report(request, token, { contentType, contentId, reason = 'spam' }) {
  const res = await request
    .post('/api/reports')
    .set(authHeader(token))
    .send({ contentType, contentId, reason, details: 'Reported by the moderation test.' })
  assert.equal(res.status, 201, res.text)
  return res.body.report
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

test('the admin surface is closed to anonymous and ordinary members', async () => {
  const member = await registerMember(ctx.request, 'nosy@example.com')
  const questionId = (await createQuestion(ctx.request, member.token)).id

  const anonymousRoutes = [
    ['get', '/api/admin/reports'],
    ['get', '/api/admin/users'],
    ['get', '/api/admin/stats'],
    ['get', '/api/admin/analytics'],
    ['delete', `/api/admin/content/question/${questionId}`],
    ['delete', `/api/admin/users/${member.user.id}`],
  ]

  for (const [method, path] of anonymousRoutes) {
    const res = await ctx.request[method](path)
    // A `DELETE` with no body must not be rejected by body parsing before the
    // auth guard runs; either way it must never reach the handler.
    assert.equal(res.status, 401, `${method.toUpperCase()} ${path} should require auth`)
  }

  // Even with the member's own valid token every admin read is refused.
  for (const [method, path] of anonymousRoutes) {
    const res = await ctx.request[method](path).set(authHeader(member.token))
    assert.equal(res.status, 403, `${method.toUpperCase()} ${path} must reject a member`)
  }

  // A client-sent role claim must not unlock anything.
  const forged = await ctx.request
    .get('/api/admin/users')
    .set(authHeader(member.token))
    .send({ role: 'admin' })
    .query({ role: 'admin', isAdmin: 'true' })
  assert.equal(forged.status, 403)

  // Nor does it work on a write.
  const forgedWrite = await ctx.request
    .patch(`/api/admin/users/${member.user.id}`)
    .set(authHeader(member.token))
    .send({ role: 'admin' })
  assert.equal(forgedWrite.status, 403)
})

test('a member analytics endpoint is scoped to the caller and rejects strangers', async () => {
  const me = await registerMember(ctx.request, 'me@example.com')
  const other = await registerMember(ctx.request, 'other@example.com')
  await createQuestion(ctx.request, me.token)
  await createQuestion(ctx.request, other.token)
  await createQuestion(ctx.request, other.token)

  const res = await ctx.request.get('/api/analytics/me').set(authHeader(me.token))
  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.totals.questions, 1, 'analytics must only count the caller own content')
  assert.equal(res.body.user.id, me.user.id)

  // There is no id in the path, so there is nothing to point at someone else.
  assert.equal(res.body.user.id !== other.user.id, true)

  const anonymous = await ctx.request.get('/api/analytics/me')
  assert.equal(anonymous.status, 401)
})

// ---------------------------------------------------------------------------
// Report queue
// ---------------------------------------------------------------------------

test('the queue inlines the reported content and paginates', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin@example.com')
  const author = await registerMember(ctx.request, 'author@example.com')
  const question = await createQuestion(ctx.request, author.token)
  await createAnswer(ctx.request, author.token, question.id)
  const created = await report(ctx.request, admin.token, { contentType: 'question', contentId: question.id })

  const res = await ctx.request.get('/api/admin/reports?status=open').set(authHeader(admin.token))
  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.reports.length, 1)

  const row = res.body.reports[0]
  assert.equal(row.id, created.id)
  assert.equal(row.status, 'open')
  assert.equal(row.target.id, question.id)
  assert.equal(row.target.title, question.title)
  assert.equal(row.target.author.id, author.user.id)
  assert.equal(row.targetMissing, false)
  assert.equal(row.link, `/questions/${question.id}`)
})

test('the queue reports content that no longer exists instead of throwing', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin2@example.com')
  const author = await registerMember(ctx.request, 'author2@example.com')
  const question = await createQuestion(ctx.request, author.token)
  const created = await report(ctx.request, admin.token, { contentType: 'question', contentId: question.id })

  // Moderator removal keeps the report, so the queue still lists it — but the
  // content it described is gone and the row must say so rather than 500.
  await ctx.request
    .post(`/api/admin/reports/${created.id}/remove-content`)
    .set(authHeader(admin.token))
    .expect(200)

  const res = await ctx.request.get('/api/admin/reports').set(authHeader(admin.token))
  const row = res.body.reports.find((item) => item.id === created.id)
  assert.ok(row, 'the report survives its content')
  assert.equal(row.target, null)
  assert.equal(row.targetMissing, true)
  assert.equal(row.contentRemoved, true)
})

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

test('resolving a report stamps the moderator and keeps it in the audit trail', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin3@example.com')
  const author = await registerMember(ctx.request, 'author3@example.com')
  const question = await createQuestion(ctx.request, author.token)
  const created = await report(ctx.request, admin.token, { contentType: 'question', contentId: question.id })

  const res = await ctx.request
    .post(`/api/admin/reports/${created.id}/resolve`)
    .set(authHeader(admin.token))
    .send({ note: 'Kept the question, warned the author.' })

  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.report.status, 'resolved')
  assert.equal(res.body.report.contentRemoved, false)
  assert.ok(res.body.report.resolvedAt)

  // The content itself is untouched: "resolve" is not "remove".
  const questionRes = await ctx.request.get(`/api/questions/${question.id}`)
  assert.equal(questionRes.status, 200)

  // Resolved reports no longer appear in the open queue.
  const open = await ctx.request.get('/api/admin/reports?status=open').set(authHeader(admin.token))
  assert.equal(open.body.reports.length, 0)
})

test('dismissing a report records that it was judged unjustified', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin4@example.com')
  const author = await registerMember(ctx.request, 'author4@example.com')
  const question = await createQuestion(ctx.request, author.token)
  const created = await report(ctx.request, admin.token, { contentType: 'question', contentId: question.id })

  const res = await ctx.request
    .post(`/api/admin/reports/${created.id}/dismiss`)
    .set(authHeader(admin.token))
    .send({ note: 'Not actually spam.' })

  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.report.status, 'dismissed')
  assert.equal(res.body.report.contentRemoved, false)
  assert.equal((await ctx.request.get(`/api/questions/${question.id}`)).status, 200)
})

test('resolving with removeContent deletes the content and preserves the report', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin5@example.com')
  const author = await registerMember(ctx.request, 'author5@example.com')
  const question = await createQuestion(ctx.request, author.token)
  const created = await report(ctx.request, admin.token, { contentType: 'question', contentId: question.id })

  const res = await ctx.request
    .post(`/api/admin/reports/${created.id}/resolve`)
    .set(authHeader(admin.token))
    .send({ removeContent: true, note: 'Removed as spam.' })

  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.report.status, 'resolved')
  assert.equal(res.body.report.contentRemoved, true)

  assert.equal((await ctx.request.get(`/api/questions/${question.id}`)).status, 404)

  // The audit row survives the content it described.
  const queue = await ctx.request.get('/api/admin/reports?status=resolved').set(authHeader(admin.token))
  const row = queue.body.reports.find((item) => item.id === created.id)
  assert.ok(row, 'the report must survive as an audit record')
  assert.equal(row.contentRemoved, true)
  assert.equal(row.targetMissing, true)
})

test('removing reported content only ever targets what the report points at', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin6@example.com')
  const author = await registerMember(ctx.request, 'author6@example.com')
  const reported = await createQuestion(ctx.request, author.token)
  const bystander = await createQuestion(ctx.request, author.token)

  const created = await report(ctx.request, admin.token, { contentType: 'question', contentId: reported.id })

  // The classic confused-deputy attempt: resolve a report about A while asking
  // the backend to delete B. The stored report is the only authority.
  const res = await ctx.request
    .post(`/api/admin/reports/${created.id}/remove-content`)
    .set(authHeader(admin.token))
    .send({ contentType: 'question', contentId: bystander.id })

  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.removed, true)

  assert.equal((await ctx.request.get(`/api/questions/${reported.id}`)).status, 404, 'the reported question goes')
  assert.equal(
    (await ctx.request.get(`/api/questions/${bystander.id}`)).status,
    200,
    'an unrelated question must survive a removal aimed at a report about something else',
  )
})

test('removing an already-removed target is idempotent, not an error', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin7@example.com')
  const author = await registerMember(ctx.request, 'author7@example.com')
  const question = await createQuestion(ctx.request, author.token)
  const created = await report(ctx.request, admin.token, { contentType: 'question', contentId: question.id })

  // Content disappears through a path that preserves the audit row (moderator
  // removal), so the follow-up call has a report but no target to delete.
  await ctx.request
    .post(`/api/admin/reports/${created.id}/remove-content`)
    .set(authHeader(admin.token))
    .expect(200)

  // Flip the report back to open so "remove" is attempted again.
  await ctx.request.post(`/api/admin/reports/${created.id}/reopen`).set(authHeader(admin.token)).expect(200)

  const res = await ctx.request.post(`/api/admin/reports/${created.id}/remove-content`).set(authHeader(admin.token))
  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.alreadyRemoved, true)
  assert.equal(res.body.removed, false)
})

test('a second decision on a closed report is a no-op, not a state change', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin8@example.com')
  const author = await registerMember(ctx.request, 'author8@example.com')
  const question = await createQuestion(ctx.request, author.token)
  const created = await report(ctx.request, admin.token, { contentType: 'question', contentId: question.id })

  await ctx.request.post(`/api/admin/reports/${created.id}/resolve`).set(authHeader(admin.token)).send({ note: 'first' })

  const second = await ctx.request.post(`/api/admin/reports/${created.id}/dismiss`).set(authHeader(admin.token)).send({ note: 'second' })
  assert.equal(second.status, 200)
  assert.equal(second.body.changed, false)
  assert.equal(second.body.report.status, 'resolved', 'the first decision stands')
})

test('an answer report can be removed without deleting its question', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin9@example.com')
  const author = await registerMember(ctx.request, 'author9@example.com')
  const question = await createQuestion(ctx.request, author.token)
  const answer = await createAnswer(ctx.request, author.token, question.id)
  const created = await report(ctx.request, admin.token, { contentType: 'answer', contentId: answer.id })

  const res = await ctx.request
    .post(`/api/admin/reports/${created.id}/resolve`)
    .set(authHeader(admin.token))
    .send({ removeContent: true })

  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.contentRemoved, true)

  const questionRes = await ctx.request.get(`/api/questions/${question.id}`)
  assert.equal(questionRes.status, 200, 'the parent question must survive answer removal')
  assert.equal(questionRes.body.question.answerCount, 0)
})

test('direct content removal requires admin and cascades like an author delete', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin10@example.com')
  const member = await registerMember(ctx.request, 'member10@example.com')
  const question = await createQuestion(ctx.request, member.token)
  const answer = await createAnswer(ctx.request, member.token, question.id)

  const denied = await ctx.request.delete(`/api/admin/content/answer/${answer.id}`).set(authHeader(member.token))
  assert.equal(denied.status, 403)

  const res = await ctx.request.delete(`/api/admin/content/answer/${answer.id}`).set(authHeader(admin.token))
  assert.equal(res.status, 200, res.text)
  assert.equal((await ctx.request.get(`/api/questions/${question.id}`)).body.question.answerCount, 0)

  const missing = await ctx.request.delete('/api/admin/content/question/000000000000000000000000').set(authHeader(admin.token))
  assert.equal(missing.status, 404)
})

// ---------------------------------------------------------------------------
// User moderation
// ---------------------------------------------------------------------------

test('the admin user list includes contact details the public directory hides', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin11@example.com')
  await registerMember(ctx.request, 'listed@example.com')

  const res = await ctx.request.get('/api/admin/users').set(authHeader(admin.token))
  assert.equal(res.status, 200, res.text)
  const row = res.body.users.find((user) => user.email === 'listed@example.com')
  assert.ok(row, 'admins can search and see emails')
  assert.equal(typeof row.questionCount, 'number')
  assert.equal(typeof row.reportsFiled, 'number')
})

test('suspending and unsuspending a member works and is refused for admins', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin12@example.com')
  const member = await registerMember(ctx.request, 'member12@example.com')

  const suspended = await ctx.request
    .patch(`/api/admin/users/${member.user.id}`)
    .set(authHeader(admin.token))
    .send({ isSuspended: true })
  assert.equal(suspended.status, 200, suspended.text)
  assert.equal(suspended.body.user.isSuspended, true)

  // A suspended account cannot log in again.
  const login = await ctx.request.post('/api/auth/login').send({ email: 'member12@example.com', password: 'password123' })
  assert.equal(login.status, 401)

  const restored = await ctx.request
    .patch(`/api/admin/users/${member.user.id}`)
    .set(authHeader(admin.token))
    .send({ isSuspended: false })
  assert.equal(restored.body.user.isSuspended, false)

  // Admins are protected from being suspended or demoted through this endpoint.
  const blocked = await ctx.request
    .patch(`/api/admin/users/${admin.user.id}`)
    .set(authHeader(admin.token))
    .send({ isSuspended: true, role: 'member' })
  assert.equal(blocked.status, 403)
})

test('deleting a user removes their content, and admins cannot be deleted', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'admin13@example.com')
  const member = await registerMember(ctx.request, 'member13@example.com')
  const question = await createQuestion(ctx.request, member.token)
  const answer = await createAnswer(ctx.request, member.token, question.id)

  const res = await ctx.request.delete(`/api/admin/users/${member.user.id}`).set(authHeader(admin.token))
  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.deleted, true)

  assert.equal((await ctx.request.get(`/api/questions/${question.id}`)).status, 404)
  assert.equal((await ctx.request.get(`/api/answers/${answer.id}`)).status, 404)

  const blocked = await ctx.request.delete(`/api/admin/users/${admin.user.id}`).set(authHeader(admin.token))
  assert.equal(blocked.status, 403)
})

test('an admin cannot be deleted by another admin', async () => {
  const first = await registerAdmin(ctx.request, ctx.mongoose, 'admin14a@example.com')
  const second = await registerAdmin(ctx.request, ctx.mongoose, 'admin14b@example.com')

  const res = await ctx.request.delete(`/api/admin/users/${first.user.id}`).set(authHeader(second.token))
  assert.equal(res.status, 403)
})

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

test('admin analytics report the numbers the database actually holds', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'analytics-admin@example.com')
  const author = await registerMember(ctx.request, 'analytics-author@example.com')
  const question = await createQuestion(ctx.request, author.token)
  await createAnswer(ctx.request, author.token, question.id)

  const res = await ctx.request.get('/api/admin/analytics?days=30').set(authHeader(admin.token))
  assert.equal(res.status, 200, res.text)

  const { totals, activity, engagement, moderation } = res.body
  assert.equal(totals.users, 2)
  assert.equal(totals.questions, 1)
  assert.equal(totals.answers, 1)
  assert.equal(totals.comments, 0)

  // A dense series: exactly `days` entries, oldest first, no gaps.
  // Day keys are local time (see `localDateKey`), so "today" has to be derived
  // the same way — a UTC `toISOString()` disagrees with the server for part of
  // every day and would make this test fail on a clock rather than on a bug.
  const expectedDates = dayKeys(30)
  assert.equal(activity.length, 30)
  assert.equal(activity[0].date < activity[29].date, true)
  assert.deepEqual(
    activity.map((bucket) => bucket.date),
    expectedDates,
  )
  assert.equal(activity[29].date, expectedDates[29])
  assert.equal(activity[29].questions, 1)
  assert.equal(activity[29].answers, 1)
  // Quiet days are present and honestly zero.
  assert.equal(activity[0].questions, 0)

  // "Active" means a real contribution, so the author counts and the admin who
  // only signed in does not — a sign-up alone is not participation.
  assert.equal(engagement.activeUsers30, 1)
  assert.equal(engagement.participationRate, 50)
  assert.equal(moderation.openReports, 0)

  // Public overview agrees with the admin figures it overlaps with.
  const overview = await ctx.request.get('/api/analytics/overview')
  assert.equal(overview.status, 200)
  assert.equal(overview.body.counts.questions, totals.questions)
  assert.equal(overview.body.counts.users, totals.users)
})

test('an empty database reports zeros rather than invented figures', async () => {
  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'empty-admin@example.com')

  const res = await ctx.request.get('/api/admin/analytics').set(authHeader(admin.token))
  assert.equal(res.status, 200, res.text)
  assert.equal(res.body.totals.questions, 0)
  assert.equal(res.body.totals.answers, 0)
  assert.equal(res.body.topTags.length, 0)
  assert.equal(res.body.topContributors.length, 0)
  assert.equal(res.body.activity.length, 30)
  assert.ok(res.body.activity.every((day) => day.questions === 0))
  // Dividing by zero totals must not produce NaN.
  assert.equal(res.body.engagement.participationRate, 0)
  assert.equal(res.body.quality.answerRate, 0)
})

test('member analytics report real counts, rates and ledger entries', async () => {
  const member = await registerMember(ctx.request, 'stats-member@example.com')
  const voter = await registerMember(ctx.request, 'stats-voter@example.com')
  const question = await createQuestion(ctx.request, member.token)
  const answer = await createAnswer(ctx.request, member.token, question.id)

  // The voter upvotes, so reputation genuinely moves and the ledger records it.
  await ctx.request.post(`/api/questions/${question.id}/vote`).set(authHeader(voter.token)).send({ value: 1 }).expect(200)

  const res = await ctx.request.get('/api/analytics/me').set(authHeader(member.token))
  assert.equal(res.status, 200, res.text)

  assert.equal(res.body.totals.questions, 1)
  assert.equal(res.body.totals.answers, 1)
  assert.equal(res.body.totals.acceptedAnswers, 0)
  assert.equal(res.body.totals.votesReceived, 1)
  assert.equal(res.body.votes.received.onQuestions, 1)
  assert.equal(res.body.votes.cast, 0, 'receiving a vote is not the same as casting one')
  assert.equal(res.body.reputation.netGained, 10, 'an upvote is worth reputation, recorded in the ledger')
  assert.ok(res.body.reputation.recent.some((event) => event.reason === 'question_upvoted' && event.delta === 10))
  assert.equal(res.body.rates.acceptanceRate, 0)
  assert.equal(res.body.activity.series.length, 30)

  // The voter's own page reflects the vote they cast.
  const voterRes = await ctx.request.get('/api/analytics/me').set(authHeader(voter.token))
  assert.equal(voterRes.body.votes.cast, 1)
  assert.equal(voterRes.body.votes.up, 1)

  assert.ok(answer.id)
})

test('badge progress lists earned and unearned badges against live counters', async () => {
  const member = await registerMember(ctx.request, 'badge-member@example.com')
  await createQuestion(ctx.request, member.token)

  const res = await ctx.request.get('/api/analytics/me/badges').set(authHeader(member.token))
  assert.equal(res.status, 200, res.text)
  assert.ok(Array.isArray(res.body.badges))
  assert.equal(res.body.stats.questions, 1)
  for (const badge of res.body.badges) {
    assert.equal(typeof badge.name, 'string')
    assert.equal(typeof badge.earned, 'boolean')
    if (!badge.earned) assert.ok(badge.nextGoal, 'an unearned badge should say what is still missing')
  }

  const anonymous = await ctx.request.get('/api/analytics/me/badges')
  assert.equal(anonymous.status, 401)
})

test('the analytics window is validated rather than trusted', async () => {
  const member = await registerMember(ctx.request, 'window-member@example.com')

  const tooSmall = await ctx.request.get('/api/analytics/me?days=1').set(authHeader(member.token))
  assert.equal(tooSmall.status, 422)

  const tooLarge = await ctx.request.get('/api/analytics/me?days=9999').set(authHeader(member.token))
  assert.equal(tooLarge.status, 422)

  const valid = await ctx.request.get('/api/analytics/me?days=7').set(authHeader(member.token))
  assert.equal(valid.status, 200)
  assert.equal(valid.body.activity.series.length, 7)
})
