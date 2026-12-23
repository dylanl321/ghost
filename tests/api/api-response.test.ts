import assert from 'node:assert/strict'
import test from 'node:test'
import { createApp, defineEventHandler, toPlainHandler, type EventHandler } from 'h3'
import { clampQueryInt, errors, handleAsync } from '../../server/utils/api-response'
import { normalizeResponses } from '../../server/plugins/swagger'

async function request(handler: EventHandler) {
  const response = await toPlainHandler(createApp().use(handler))({ path: '/api/test', method: 'GET' })
  return { status: response.status, data: JSON.parse(String(response.body)) }
}

test('handleAsync keeps a thrown errors.* envelope and its status', async () => {
  // lookupAccountOptimized throws errors.notFound(...) for an unknown account.
  const notFound = defineEventHandler(handleAsync(async (event) => {
    throw errors.notFound(event, 'Account not found with identifier: 999999999999')
  }))
  const missing = await request(notFound)
  assert.equal(missing.status, 404)
  assert.equal(missing.data.error.code, 'NOT_FOUND')
  assert.equal(missing.data.error.message, 'Account not found with identifier: 999999999999')

  const badRequest = defineEventHandler(handleAsync(async (event) => {
    throw errors.badRequest(event, 'Invalid identifier format')
  }))
  const invalid = await request(badRequest)
  assert.equal(invalid.status, 400)
  assert.equal(invalid.data.error.code, 'BAD_REQUEST')
})

test('handleAsync still answers unexpected errors with a 500', async () => {
  const response = await request(defineEventHandler(handleAsync(async () => {
    throw new Error('boom')
  })))
  assert.equal(response.status, 500)
  assert.equal(response.data.error.code, 'INTERNAL_ERROR')
})

test('errors.notFound does not repeat "not found"', async () => {
  const cases: Array<[string, string]> = [
    ['Report', 'Report not found'],
    ['Account 123 not found', 'Account 123 not found'],
    ['No departments found', 'No departments found']
  ]
  for (const [input, expected] of cases) {
    const response = await request(defineEventHandler(event => errors.notFound(event, input)))
    assert.equal(response.status, 404)
    assert.equal(response.data.error.message, expected)
  }
})

test('clampQueryInt bounds query integers', () => {
  assert.equal(clampQueryInt(undefined, 20, 1, 50), 20)
  assert.equal(clampQueryInt('abc', 20, 1, 50), 20)
  assert.equal(clampQueryInt('-5', 20, 1, 50), 1)
  assert.equal(clampQueryInt('0', 20, 1, 50), 1)
  assert.equal(clampQueryInt('99999', 20, 1, 50), 50)
  assert.equal(clampQueryInt('7.9', 20, 1, 50), 7)
})

test('normalizeResponses turns schema shorthands into valid response objects', () => {
  const normalized = normalizeResponses({
    200: { description: 'OK' },
    404: { $ref: '#/components/schemas/Error' },
    502: { content: { 'application/json': { schema: { type: 'object' } } } },
    503: { $ref: '#/components/responses/Unavailable' }
  })
  assert.deepEqual(normalized['200'], { description: 'OK' })
  assert.deepEqual(normalized['404'], {
    description: 'Not found',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } }
  })
  assert.equal(normalized['502'].description, 'Upstream AWS service error')
  assert.deepEqual(normalized['503'], { $ref: '#/components/responses/Unavailable' })
})
