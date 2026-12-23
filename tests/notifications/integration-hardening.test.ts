import assert from 'node:assert/strict'
import test from 'node:test'
import { SESClient } from '@aws-sdk/client-ses'
import { SQSClient } from '@aws-sdk/client-sqs'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { STSClient } from '@aws-sdk/client-sts'

import { collectAllAlertPages } from '../../server/utils/budget-alert-retry'
import { chunkRecipients, sendReportEmail, stripHtml } from '../../server/utils/email-service'
import { graphRetryDelayMs, isRetryableGraphError } from '../../server/utils/entra/graph-client'

process.env.AWS_GOVCLOUD_ACCESS_KEY_ID = 'AKIAEXAMPLEGOVCLOUD0'
process.env.AWS_GOVCLOUD_SECRET_ACCESS_KEY = 'test-secret'

test('the budget alert notifier reads past the first page of a burst', async () => {
  const pages: Record<string, { alerts: number[], nextToken?: string }> = {
    start: { alerts: [5, 4], nextToken: 'p2' },
    p2: { alerts: [3, 2], nextToken: 'p3' },
    p3: { alerts: [1] }
  }
  const seen: Array<string | undefined> = []
  const result = await collectAllAlertPages(async (token) => {
    seen.push(token)
    return pages[token ?? 'start']!
  })
  assert.deepEqual(result, { alerts: [5, 4, 3, 2, 1], truncated: false })
  assert.deepEqual(seen, [undefined, 'p2', 'p3'])
})

test('alert paging stops at its cap and says so', async () => {
  const result = await collectAllAlertPages(async () => ({ alerts: [1, 2, 3], nextToken: 'more' }), 5)
  assert.equal(result.alerts.length, 6)
  assert.equal(result.truncated, true)
})

test('report recipients are split into SES-sized batches', () => {
  const recipients = Array.from({ length: 120 }, (_, i) => `user${i}@example.com`)
  assert.deepEqual(chunkRecipients(recipients).map(b => b.length), [50, 50, 20])
  assert.deepEqual(chunkRecipients([]), [])
})

test('a report to more than 50 people is sent in batches with per-recipient results', async (t) => {
  const destinations: number[] = []
  // Site config falls back to its defaults when the table cannot be read
  const offline = async () => { throw new Error('offline in tests') }
  t.mock.method(DynamoDBClient.prototype, 'send', offline)
  t.mock.method(STSClient.prototype, 'send', offline)
  t.mock.method(SESClient.prototype, 'send', async (command: any) => {
    destinations.push(command.input.Destinations.length)
    if (destinations.length === 2) throw new Error('Throttling: Maximum sending rate exceeded')
    return { MessageId: `msg-${destinations.length}` }
  })
  const recipients = Array.from({ length: 60 }, (_, i) => `user${i}@example.com`)
  const result = await sendReportEmail(recipients, 'Report', '<p>Hi</p>', Buffer.from('x'), 'r.csv', 'csv')

  assert.deepEqual(destinations, [50, 10])
  assert.equal(result.success, false)
  assert.equal(result.deliveryDetails?.totalSent, 50)
  assert.equal(result.deliveryDetails?.totalFailed, 10)
  assert.equal(result.deliveryDetails?.recipients[0]?.messageId, 'msg-1')
  assert.equal(result.deliveryDetails?.recipients[59]?.status, 'failed')
  assert.match(result.error || '', /^Sent to 50 of 60 recipients/)
})

test('multi-line style blocks are dropped from the plain-text part', () => {
  const html = '<style>\n  .a { color: red; }\n</style><p>Hello</p>'
  assert.equal(stripHtml(html), 'Hello')
})

test('Graph Retry-After is honoured in seconds or as a date, and capped', () => {
  const now = Date.parse('2026-12-23T00:00:00Z')
  assert.equal(graphRetryDelayMs('5', 0, now), 5000)
  assert.equal(graphRetryDelayMs('Wed, 23 Dec 2026 00:00:10 GMT', 0, now), 10_000)
  assert.equal(graphRetryDelayMs('3600', 0, now), 30_000)
  assert.equal(graphRetryDelayMs('garbage', 2, now), 4000)
  assert.equal(graphRetryDelayMs(null, 1, now), 2000)
})

test('Graph errors that cannot succeed on retry fail at once', () => {
  assert.equal(isRetryableGraphError({ statusCode: 401 }), false)
  assert.equal(isRetryableGraphError({ status: 404 }), false)
  assert.equal(isRetryableGraphError({ status: 503 }), true)
  assert.equal(isRetryableGraphError({ status: 429 }), true)
  assert.equal(isRetryableGraphError(new TypeError('fetch failed')), true)
  const controller = new AbortController()
  controller.abort()
  assert.equal(isRetryableGraphError(new Error('aborted'), controller.signal), false)
})

test('an export message with a malformed body is deleted, not retried forever', async (t) => {
  process.env.DATASET_EXPORT_JOBS_QUEUE_URL = 'https://sqs.us-gov-west-1.amazonaws.com/000000000000/test'
  const sent: string[] = []
  t.mock.method(SQSClient.prototype, 'send', async (command: any) => {
    sent.push(command.constructor.name)
    return {}
  })
  const { processDatasetExportMessage } = await import('../../server/utils/dataset-export-worker')
  await processDatasetExportMessage({ Body: 'not json', ReceiptHandle: 'r-1' })
  assert.deepEqual(sent, ['DeleteMessageCommand'])
})
