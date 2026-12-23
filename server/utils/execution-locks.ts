/**
 * Execution Locks Utility
 * Prevents duplicate report execution in multi-container deployments
 *
 * Uses DynamoDB conditional writes to ensure only one container
 * can claim a report execution at a time.
 */

import { randomUUID } from 'node:crypto'
import { DeleteItemCommand, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import { getDynamoDBClient } from '../lib/aws-client-factory'
import { getItem } from './dynamodb'
import { getTableName, getTableEnvironment, getTableAccountId } from '../lib/dynamodb-config'
import { logger } from './logger'

export interface ExecutionLock {
  lockId: string              // Format: {reportId}#{scheduledTime}
  reportId: string
  scheduledTime: string       // ISO timestamp
  claimedAt: string           // ISO timestamp
  claimedBy: string           // Container/instance ID
  expiresAt: number           // Unix timestamp for TTL (1 hour from claim)
}

/**
 * Sleep for a given number of milliseconds
 */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// Containers usually run the server as PID 1, and HOSTNAME can be unset, so
// hostname + pid alone could match on two tasks; one would then "own" and
// release the other's lock. A per-process suffix makes the owner unique.
const CONTAINER_ID = `${process.env.HOSTNAME || 'local'}-${process.pid}-${randomUUID().slice(0, 8)}`

/**
 * Unique ID of this server process, written as the lock owner
 */
export function getContainerId(): string {
  return CONTAINER_ID
}

/**
 * Lock key for a job that fires on a fixed minute grid (e.g. :05, :20, :35,
 * :50). The key is the slot's start time, not the clock at the moment the
 * callback ran, so two containers that fire a few hundred milliseconds apart
 * across a minute boundary still compete for the same lock.
 */
export function slotLockKey(now: Date, periodMinutes: number, offsetMinutes = 0): string {
  const periodMs = periodMinutes * 60_000
  const offsetMs = offsetMinutes * 60_000
  // A late tick (up to half a period) still belongs to the slot it was
  // scheduled for; rounding rather than flooring also absorbs a tick that
  // fires slightly early.
  const slot = Math.round((now.getTime() - offsetMs) / periodMs) * periodMs + offsetMs
  return new Date(slot).toISOString().substring(0, 16)
}

/** True when DynamoDB rejected a write because its condition did not hold */
function isConditionalCheckFailed(error: any): boolean {
  return error?.name === 'ConditionalCheckFailedException' ||
    Boolean(error?.message?.includes('ConditionalCheckFailed'))
}

/**
 * Create lock ID from report and scheduled time
 */
export function createLockId(reportId: string, scheduledTime: string): string {
  return `${reportId}#${scheduledTime}`
}

/**
 * Try to claim an execution lock
 * Returns true if lock was successfully claimed, false if another container already has it
 *
 * Includes retry logic (2 attempts with backoff) to absorb transient DynamoDB
 * conditional-write contention or clock skew. ConditionalCheckFailedException
 * (meaning another container definitely has the lock) is never retried.
 */
export async function claimExecutionLock(
  reportId: string,
  scheduledTime: string
): Promise<boolean> {
  try {
    const tableName = await getTableName('reportExecutionLocks')
    const environment = await getTableEnvironment('reportExecutionLocks')
    const accountId = await getTableAccountId('reportExecutionLocks')
    const lockId = createLockId(reportId, scheduledTime)
    const now = new Date().toISOString()

    // TTL set to 1 hour — well above the 15-minute budget-alert-notifier job window
    // (and the ~1-hour scheduled-reports window), preventing self-eviction during slow runs.
    const expiresAt = Math.floor(Date.now() / 1000) + 3600

    const lock: ExecutionLock = {
      lockId,
      reportId,
      scheduledTime,
      claimedAt: now,
      claimedBy: getContainerId(),
      expiresAt
    }

    // Retry delays for transient failures (ms). ConditionalCheckFailed is never retried.
    const retryDelays = [100, 300]
    // Set once an attempt failed without a clear answer: the write may have
    // landed even though the response was lost.
    let previousAttemptUncertain = false

    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        const client = await getDynamoDBClient(environment, undefined, accountId)

        // A lock past its expiresAt belongs to a run that died without
        // releasing it. DynamoDB TTL can take up to 48 hours to delete it,
        // so treat it as free rather than waiting on TTL.
        //
        // The conditional write is atomic, so its success alone proves we own
        // the lock. (A follow-up eventually consistent read used to "verify"
        // it; that read could miss the new item, the retry then hit our own
        // lock, and the job was skipped by every container for that slot.)
        await client.send(new PutItemCommand({
          TableName: tableName,
          Item: marshall(lock, { removeUndefinedValues: true }),
          ConditionExpression: 'attribute_not_exists(lockId) OR expiresAt < :now',
          ExpressionAttributeValues: marshall({ ':now': Math.floor(Date.now() / 1000) })
        }))

        logger.info(`✓ Lock claimed by ${lock.claimedBy}: ${lockId}`)
        return true
      } catch (error: any) {
        if (isConditionalCheckFailed(error)) {
          // If an earlier attempt timed out after its write landed, the lock
          // that blocks us now is our own.
          if (previousAttemptUncertain && await isLockOwnedBy(lockId, lock.claimedBy, tableName, environment, accountId)) {
            logger.info(`✓ Lock claimed by ${lock.claimedBy} (confirmed after retry): ${lockId}`)
            return true
          }
          logger.info(`✗ Lock already claimed by another container: ${lockId}`)
          return false
        }

        previousAttemptUncertain = true

        // For other transient errors, retry if attempts remain
        if (attempt < retryDelays.length) {
          logger.warn(`Error claiming lock ${lockId} (attempt ${attempt + 1}/${retryDelays.length + 1}), retrying after ${retryDelays[attempt]}ms:`, error)
          await sleep(retryDelays[attempt]!)
          continue
        }

        // A write that may have landed is still ours if it did
        if (await isLockOwnedBy(lockId, lock.claimedBy, tableName, environment, accountId)) {
          logger.info(`✓ Lock claimed by ${lock.claimedBy} (confirmed after errors): ${lockId}`)
          return true
        }

        // All retries exhausted — log at warn (not error/fatal), this is a skip condition
        logger.warn(`Error claiming lock ${lockId} after ${retryDelays.length + 1} attempts — skipping this tick:`, error)
        return false
      }
    }

    // Should not reach here, but TypeScript needs a return
    return false
  } catch (error: any) {
    logger.error('Error in claimExecutionLock:', error)
    return false
  }
}

/**
 * Strongly consistent check of the lock's current owner. Any error counts as
 * "not ours", so the caller skips rather than risks a double run.
 */
async function isLockOwnedBy(
  lockId: string,
  owner: string,
  tableName: string,
  environment: 'commercial' | 'govcloud',
  accountId?: string
): Promise<boolean> {
  try {
    const client = await getDynamoDBClient(environment, undefined, accountId)
    const response = await client.send(new GetItemCommand({
      TableName: tableName,
      Key: marshall({ lockId }),
      ConsistentRead: true
    }))
    return Boolean(response.Item && unmarshall(response.Item).claimedBy === owner)
  } catch (error) {
    logger.warn(`Could not read lock ${lockId} to confirm its owner:`, error)
    return false
  }
}

/**
 * Release an execution lock (optional - TTL will handle cleanup)
 * Only releases if we own the lock
 */
export async function releaseExecutionLock(
  reportId: string,
  scheduledTime: string
): Promise<boolean> {
  try {
    const tableName = await getTableName('reportExecutionLocks')
    const environment = await getTableEnvironment('reportExecutionLocks')
    const accountId = await getTableAccountId('reportExecutionLocks')
    const lockId = createLockId(reportId, scheduledTime)

    // Delete only while we still own it. A separate read-then-delete could
    // remove a lock another container claimed after ours expired.
    const client = await getDynamoDBClient(environment, undefined, accountId)
    try {
      await client.send(new DeleteItemCommand({
        TableName: tableName,
        Key: marshall({ lockId }),
        ConditionExpression: 'attribute_not_exists(lockId) OR claimedBy = :owner',
        ExpressionAttributeValues: marshall({ ':owner': getContainerId() })
      }))
    } catch (error: any) {
      if (isConditionalCheckFailed(error)) {
        logger.warn(`Cannot release lock ${lockId} - owned by another container`)
        return false
      }
      throw error
    }

    logger.info(`✓ Lock released: ${lockId}`)
    return true
  } catch (error: any) {
    logger.error('Error releasing lock:', error)
    return false
  }
}

/**
 * Check if a lock exists for a report execution
 */
export async function hasExecutionLock(
  reportId: string,
  scheduledTime: string
): Promise<{ locked: boolean; lock?: ExecutionLock }> {
  try {
    const tableName = await getTableName('reportExecutionLocks')
    const environment = await getTableEnvironment('reportExecutionLocks')
    const accountId = await getTableAccountId('reportExecutionLocks')
    const lockId = createLockId(reportId, scheduledTime)

    const lock = await getItem(
      tableName,
      { lockId },
      environment,
      accountId
    ) as ExecutionLock | null

    if (lock) {
      return {
        locked: true,
        lock
      }
    }

    return { locked: false }
  } catch (error: any) {
    logger.error('Error checking lock:', error)
    // If we can't determine lock status, assume it's locked for safety
    return { locked: true }
  }
}

/**
 * Lock age after which startup cleanup treats a lock as abandoned. It must be
 * longer than the longest job: a shorter threshold lets a task that starts
 * while another task is mid-job delete that job's live lock and run it twice.
 * Matches the 1-hour expiresAt written by claimExecutionLock.
 */
export const STALE_LOCK_MAX_AGE_MINUTES = 60

/**
 * Clean up stale locks on startup
 * Removes locks that are older than the specified age (default 60 minutes)
 * This handles the case where a container restarts and leaves behind old locks
 */
export async function cleanupStaleLocks(maxAgeMinutes: number = STALE_LOCK_MAX_AGE_MINUTES): Promise<number> {
  try {
    const tableName = await getTableName('reportExecutionLocks')
    const environment = await getTableEnvironment('reportExecutionLocks')
    const accountId = await getTableAccountId('reportExecutionLocks')

    logger.info(`Cleaning up execution locks older than ${maxAgeMinutes} minutes...`)

    // Import scanAllItems for scanning the table
    const { scanAllItems } = await import('./dynamodb')

    // Every page: a single scan stops at 1 MB and left older locks behind
    const locks = await scanAllItems(tableName, undefined, environment, undefined, undefined, accountId) as ExecutionLock[]

    if (!locks || locks.length === 0) {
      logger.debug('  No locks found to clean up')
      return 0
    }

    const cutoffTime = Date.now() - (maxAgeMinutes * 60 * 1000)
    let deletedCount = 0
    const client = await getDynamoDBClient(environment, undefined, accountId)

    // Delete locks older than cutoff
    for (const lock of locks) {
      const lockAge = new Date(lock.claimedAt).getTime()

      if (lockAge < cutoffTime) {
        logger.info(`  → Deleting stale lock: ${lock.lockId} (claimed by ${lock.claimedBy} at ${lock.claimedAt})`)

        // Conditional on the claim we saw: if another container re-claimed
        // the lock after the scan, its fresh lock is left alone.
        try {
          await client.send(new DeleteItemCommand({
            TableName: tableName,
            Key: marshall({ lockId: lock.lockId }),
            ConditionExpression: 'claimedAt = :claimedAt',
            ExpressionAttributeValues: marshall({ ':claimedAt': lock.claimedAt })
          }))
          deletedCount++
        } catch (error: any) {
          if (!isConditionalCheckFailed(error)) throw error
        }
      }
    }

    if (deletedCount > 0) {
      logger.info(`✓ Cleaned up ${deletedCount} stale execution lock(s)`)
    } else {
      logger.debug('  No stale locks found')
    }

    return deletedCount
  } catch (error: any) {
    logger.error('Error cleaning up stale locks:', error)
    return 0
  }
}
