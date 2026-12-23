import assert from 'node:assert/strict'
import test from 'node:test'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'

import { clearAllClients, getClient } from '../../server/lib/aws-client-factory'
import {
  claimExecutionLock,
  cleanupStaleLocks,
  getContainerId,
  releaseExecutionLock,
  slotLockKey
} from '../../server/utils/execution-locks'

process.env.AWS_GOVCLOUD_ACCESS_KEY_ID = 'AKIAEXAMPLEGOVCLOUD0'
process.env.AWS_GOVCLOUD_SECRET_ACCESS_KEY = 'test-secret'

type Handler = (command: any) => any
const calls: any[] = []

async function stubDynamoSend(handler: Handler) {
  const client: any = await getClient('govcloud', 'dynamodb')
  client.send = async (command: any) => {
    calls.push(command)
    return handler(command)
  }
}

function conditionalFailure() {
  return Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' })
}

const name = (command: any) => command.constructor.name

test.afterEach(() => {
  clearAllClients()
  calls.length = 0
})

test('a successful conditional put claims the lock without a follow-up read', async () => {
  await stubDynamoSend(() => ({}))
  assert.equal(await claimExecutionLock('email-digest', '2026-12-23T01'), true)
  // The old verification read was eventually consistent: it could miss the
  // item we had just written and make every container skip the slot.
  assert.deepEqual(calls.map(name), ['PutItemCommand'])
  assert.equal(unmarshall(calls[0].input.Item).claimedBy, getContainerId())
})

test('a lock held by another container is not claimed', async () => {
  await stubDynamoSend(() => { throw conditionalFailure() })
  assert.equal(await claimExecutionLock('email-digest', '2026-12-23T01'), false)
  assert.deepEqual(calls.map(name), ['PutItemCommand'])
})

test('a put that timed out but landed is recognised as ours on retry', async () => {
  let puts = 0
  await stubDynamoSend((command) => {
    if (name(command) === 'PutItemCommand') {
      puts++
      if (puts === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
      throw conditionalFailure()
    }
    assert.equal(command.input.ConsistentRead, true)
    return { Item: marshall({ lockId: 'email-digest#2026-12-23T01', claimedBy: getContainerId() }) }
  })
  assert.equal(await claimExecutionLock('email-digest', '2026-12-23T01'), true)
  assert.deepEqual(calls.map(name), ['PutItemCommand', 'PutItemCommand', 'GetItemCommand'])
})

test('after a transient error, a lock owned by someone else is still refused', async () => {
  let puts = 0
  await stubDynamoSend((command) => {
    if (name(command) === 'PutItemCommand') {
      puts++
      if (puts === 1) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' })
      throw conditionalFailure()
    }
    return { Item: marshall({ lockId: 'x', claimedBy: 'other-task-1-abcdef12' }) }
  })
  assert.equal(await claimExecutionLock('email-digest', '2026-12-23T01'), false)
})

test('release deletes only while this process still owns the lock', async () => {
  await stubDynamoSend(() => ({}))
  assert.equal(await releaseExecutionLock('ai-usage-collector', 'active'), true)
  assert.deepEqual(calls.map(name), ['DeleteItemCommand'])
  const input = calls[0].input
  assert.match(input.ConditionExpression, /claimedBy = :owner/)
  assert.equal(unmarshall(input.ExpressionAttributeValues)[':owner'], getContainerId())

  calls.length = 0
  await stubDynamoSend(() => { throw conditionalFailure() })
  assert.equal(await releaseExecutionLock('ai-usage-collector', 'active'), false)
})

test('startup cleanup reads every page and leaves a re-claimed lock alone', async () => {
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()
  const fresh = new Date().toISOString()
  const deleted: string[] = []
  await stubDynamoSend((command) => {
    if (name(command) === 'ScanCommand') {
      if (!command.input.ExclusiveStartKey) {
        return { Items: [marshall({ lockId: 'a', claimedAt: old })], LastEvaluatedKey: marshall({ lockId: 'a' }) }
      }
      return { Items: [marshall({ lockId: 'b', claimedAt: old }), marshall({ lockId: 'c', claimedAt: fresh })] }
    }
    const key = unmarshall(command.input.Key).lockId
    assert.match(command.input.ConditionExpression, /claimedAt = :claimedAt/)
    // Another container claimed "b" again between the scan and the delete
    if (key === 'b') throw conditionalFailure()
    deleted.push(key)
    return {}
  })
  assert.equal(await cleanupStaleLocks(60), 1)
  assert.deepEqual(deleted, ['a'])
})

test('slot keys match for ticks on either side of a minute boundary', () => {
  const early = slotLockKey(new Date('2026-12-23T01:04:59.900Z'), 15, 5)
  const onTime = slotLockKey(new Date('2026-12-23T01:05:00.200Z'), 15, 5)
  const late = slotLockKey(new Date('2026-12-23T01:11:00.000Z'), 15, 5)
  assert.equal(early, '2026-12-23T01:05')
  assert.equal(onTime, early)
  assert.equal(late, early)
  assert.equal(slotLockKey(new Date('2026-12-23T01:20:00.100Z'), 15, 5), '2026-12-23T01:20')
  assert.equal(slotLockKey(new Date('2026-12-23T00:50:01.000Z'), 15, 5), '2026-12-23T00:50')
})
