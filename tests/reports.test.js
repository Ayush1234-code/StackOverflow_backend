import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { Report } from '../src/models/Report.js'
import {
  authHeader,
  createQuestion,
  registerAdmin,
  registerMember,
  setup,
  teardown,
} from './setup.js'

let ctx

before(async () => {
  ctx = await setup()
})

after(async () => {
  await teardown(ctx)
})

test('reporting requires auth and a valid reason', async () => {
  const { token } = await registerMember(ctx.request, 'reporter@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const unauth = await ctx.request.post('/api/reports').send({ contentType: 'question', contentId: questionId, reason: 'spam' })
  assert.equal(unauth.status, 401)

  const noReason = await ctx.request
    .post('/api/reports')
    .set(authHeader(token))
    .send({ contentType: 'question', contentId: questionId, reason: '' })
  assert.equal(noReason.status, 422)

  const missing = await ctx.request
    .post('/api/reports')
    .set(authHeader(token))
    .send({ contentType: 'question', contentId: '000000000000000000000000', reason: 'spam' })
  assert.equal(missing.status, 404)
})

test('creating a report stores a summary and links it to the reporter', async () => {
  const { token, user } = await registerMember(ctx.request, 'reporter2@example.com')
  const question = await createQuestion(ctx.request, token)

  const res = await ctx.request
    .post('/api/reports')
    .set(authHeader(token))
    .send({ contentType: 'question', contentId: question.id, reason: 'off-topic', details: 'Looks like a duplicate.' })

  assert.equal(res.status, 201)
  assert.equal(res.body.report.contentType, 'question')
  assert.equal(res.body.report.contentSummary, question.title)
  assert.equal(res.body.report.reason, 'off-topic')
  assert.equal(res.body.report.status, 'open')
  assert.equal(res.body.report.reportedBy.id, user.id)
  assert.equal(res.body.report.reportedBy.email, undefined)
})

test('GET /api/reports is admin-only and filters by status', async () => {
  const { token } = await registerMember(ctx.request, 'reporter3@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  await ctx.request.post('/api/reports').set(authHeader(token)).send({ contentType: 'question', contentId: questionId, reason: 'spam' })

  // One report already exists from the earlier scenario test.
  const pending = await Report.countDocuments({ status: 'open' })
  assert.equal(pending, 2)

  const memberView = await ctx.request.get('/api/reports').set(authHeader(token))
  assert.equal(memberView.status, 403)

  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'report-admin@example.com')
  const open = await ctx.request.get('/api/reports?status=open').set(authHeader(admin.token))
  assert.equal(open.status, 200)
  assert.equal(open.body.reports.length, 2)
  for (const report of open.body.reports) {
    assert.equal(report.status, 'open')
  }

  const all = await ctx.request.get('/api/reports?status=all').set(authHeader(admin.token))
  assert.equal(all.body.reports.length, 2)
})

test('resolving a report is admin-only and stamps resolvedAt', async () => {
  const { token } = await registerMember(ctx.request, 'reporter4@example.com')
  const questionId = (await createQuestion(ctx.request, token)).id

  const report = await ctx.request
    .post('/api/reports')
    .set(authHeader(token))
    .send({ contentType: 'question', contentId: questionId, reason: 'spam' })
  const reportId = report.body.report.id

  const memberResolve = await ctx.request.post(`/api/reports/${reportId}/resolve`).set(authHeader(token))
  assert.equal(memberResolve.status, 403)

  const admin = await registerAdmin(ctx.request, ctx.mongoose, 'resolve-admin@example.com')
  const resolved = await ctx.request.post(`/api/reports/${reportId}/resolve`).set(authHeader(admin.token))
  assert.equal(resolved.status, 200)
  assert.equal(resolved.body.report.status, 'resolved')
  assert.ok(resolved.body.report.resolvedAt)

  // Resolving twice is idempotent.
  const again = await ctx.request.post(`/api/reports/${reportId}/resolve`).set(authHeader(admin.token))
  assert.equal(again.body.report.status, 'resolved')

  const stored = await Report.findById(reportId).lean()
  assert.equal(stored.status, 'resolved')
  assert.ok(stored.resolvedAt)
})