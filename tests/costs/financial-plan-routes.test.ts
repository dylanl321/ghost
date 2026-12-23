/**
 * Route-level tests for the Finance plan override endpoints, their version
 * history / revert, and the cost cache-clear authorization.
 *
 * Handlers run through h3 as Nitro mounts them. DynamoDB is an in-memory
 * fake behind DynamoDBClient.prototype.send, so the plan table and history
 * table can be inspected after each request.
 */
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createApp, toPlainHandler, type EventHandler } from 'h3'
import { DynamoDBClient, GetItemCommand, QueryCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import overridesGetHandler from '../../server/api/costs/financial-plan-overrides.get'
import overridesPutHandler from '../../server/api/costs/financial-plan-overrides.put'
import historyGetHandler from '../../server/api/costs/financial-plan-history.get'
import historyRevertHandler from '../../server/api/costs/financial-plan-history-revert.post'
import cacheClearHandler from '../../server/api/costs/cache-clear.post'
import { clearClientCache } from '../../server/lib/aws-client-factory'
import { clearConfigCache } from '../../server/lib/dynamodb-config'
import { accountCache, CacheTags, costCache, organizationCache } from '../../server/utils/cache-manager'
import { financialPlanKey } from '../../server/utils/financial-plan-history'
import { clearAllAdminCache } from '../../server/utils/user-roles'

const PLAN_TABLE = 'test-fp-plan-values'
const HISTORY_TABLE = 'test-fp-plan-history'

const financeUser = { id: 'fp-finance-user', email: 'finance.user@example.test', groups: ['AWS-Finance-Team'] }
const viewerUser = { id: 'fp-viewer-user', email: 'viewer.user@example.test', groups: [] as string[] }
const adminUser = { id: 'fp-admin-user', email: 'admin.user@example.test', groups: ['AWS-Product-Team'] }
const oidc = (user: object) => ({ isAuthenticated: true, authType: 'oidc', user })
const financeAuth = oidc(financeUser)
const apiKeyAuth = { isAuthenticated: true, authType: 'apikey', scopes: ['costs:read', 'admin'] }

// ── In-memory DynamoDB ──────────────────────────────────────────────────────

class FakeDynamo {
  tables = new Map<string, Map<string, Record<string, any>>>()
  commands: any[] = []

  table(name: string) {
    if (!this.tables.has(name)) this.tables.set(name, new Map())
    return this.tables.get(name)!
  }

  key(item: Record<string, any>) {
    return item.sk === undefined ? String(item.pk) : `${item.pk}|${item.sk}`
  }

  put(tableName: string, item: Record<string, any>) {
    this.table(tableName).set(this.key(item), structuredClone(item))
  }

  plan(department: string) {
    return this.table(PLAN_TABLE).get(department)
  }

  history() {
    return [...this.table(HISTORY_TABLE).values()]
  }

  async send(command: any) {
    this.commands.push(command)
    if (command instanceof GetItemCommand) {
      const key = unmarshall(command.input.Key!)
      const item = this.table(command.input.TableName!).get(this.key(key))
      return item ? { Item: marshall(item) } : {}
    }
    if (command instanceof QueryCommand) {
      assert.equal(command.input.KeyConditionExpression, 'pk = :pk')
      const { ':pk': pk } = unmarshall(command.input.ExpressionAttributeValues!)
      const items = [...this.table(command.input.TableName!).values()]
        .filter(item => item.pk === pk)
        .sort((a, b) => String(a.sk).localeCompare(String(b.sk)))
      if (command.input.ScanIndexForward === false) items.reverse()
      return { Items: items.map(item => marshall(item)), Count: items.length }
    }
    if (command instanceof TransactWriteItemsCommand) {
      // All-or-nothing: validate every Put before applying any
      const puts = command.input.TransactItems!.map(entry => {
        assert.ok(entry.Put, 'only Put is expected in plan transactions')
        return { table: entry.Put.TableName!, item: unmarshall(entry.Put.Item!) }
      })
      for (const { table, item } of puts) this.put(table, item)
      return {}
    }
    throw new Error(`Unexpected DynamoDB command ${command?.constructor?.name}`)
  }
}

async function setup(t: TestContext, now = '2026-06-15T12:00:00Z') {
  const overrides: Record<string, string | undefined> = {
    AWS_GOVCLOUD_ACCESS_KEY_ID: 'test-gov-key',
    AWS_GOVCLOUD_SECRET_ACCESS_KEY: 'test-gov-secret',
    AWS_GOVCLOUD_REGION: 'us-gov-west-1',
    AWS_GOVCLOUD_ORGANIZATIONS_ACCOUNT_ID: undefined,
    AWS_DEPLOYMENT_ACCOUNT_ID: undefined,
    FINANCIAL_PLAN_OVERRIDES_TABLE: PLAN_TABLE,
    FINANCIAL_PLAN_HISTORY_TABLE: HISTORY_TABLE,
    DYNAMODB_CONFIG: '{}',
    ADMIN_BYPASS: undefined
  }
  const saved = Object.keys(overrides).map(name => [name, process.env[name]] as const)
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = value
  }
  clearClientCache()
  clearConfigCache()
  clearAllAdminCache()
  await costCache.clear()
  await organizationCache.clear()
  await accountCache.clear()
  t.after(async () => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
    clearClientCache()
    clearConfigCache()
    clearAllAdminCache()
    await costCache.clear()
    await organizationCache.clear()
    await accountCache.clear()
  })
  const dynamo = new FakeDynamo()
  t.mock.method(DynamoDBClient.prototype, 'send', (command: any) => dynamo.send(command))
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) })
  // Graph group lookups for OIDC users are served from cache (seeded under the
  // pinned clock so the TTL holds): no network.
  for (const user of [financeUser, viewerUser, adminUser]) {
    await accountCache.set(`entra:usergroups:${user.id}`, [])
  }
  return dynamo
}

async function call(handler: EventHandler, path: string, options: { method?: string, body?: unknown, auth?: unknown } = {}) {
  const response = await toPlainHandler(createApp().use(handler))({
    path,
    method: options.method || 'GET',
    headers: options.body === undefined ? {} : { 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    context: { auth: options.auth === undefined ? financeAuth : options.auth }
  })
  const text = String(response.body ?? '')
  return { status: response.status, data: text ? JSON.parse(text) : null }
}

const put = (body: unknown, auth?: unknown) =>
  call(overridesPutHandler, '/api/costs/financial-plan-overrides', { method: 'PUT', body, auth })
const revert = (body: unknown, auth?: unknown) =>
  call(historyRevertHandler, '/api/costs/financial-plan-history-revert', { method: 'POST', body, auth })
const getOverrides = (query: string, auth?: unknown) =>
  call(overridesGetHandler, `/api/costs/financial-plan-overrides?${query}`, { auth })
const getHistory = (query: string, auth?: unknown) =>
  call(historyGetHandler, `/api/costs/financial-plan-history?${query}`, { auth })

// ── Authorization ───────────────────────────────────────────────────────────

test('plan endpoints require costs.budget_vs_actual and never reach DynamoDB without it', async (t) => {
  const dynamo = await setup(t)
  const validPut = { department: 'DT509', year: 2026, monthlyValues: { '2026-01-01': 1 } }
  for (const auth of [null, { isAuthenticated: false }, apiKeyAuth]) {
    assert.equal((await getOverrides('department=DT509&year=2026', auth)).status, 403)
    assert.equal((await put(validPut, auth)).status, 403)
    assert.equal((await getHistory('department=DT509&year=2026', auth)).status, 403)
    assert.equal((await revert({ department: 'DT509', year: 2026, historyKey: 'x' }, auth)).status, 403)
  }
  assert.equal(dynamo.commands.length, 0)
})

test('plan overrides are writable only by Finance / Administrator roles, not every signed-in viewer', {
  todo: 'BUG: app/config/roles.ts:111 grants costs.budget_vs_actual to the default "viewer" role (applied to every authenticated user), so a user with no Finance/Admin group can PUT and revert Finance plan values; the handler docs (budget-vs-actual.get.ts:5-6) say Finance + Administrator only'
}, async (t) => {
  const dynamo = await setup(t)
  const response = await put({ department: 'DT509', year: 2026, monthlyValues: { '2026-01-01': 1 } }, oidc(viewerUser))
  assert.equal(response.status, 403)
  assert.equal(dynamo.plan('DT509'), undefined)
})

// ── GET overrides ───────────────────────────────────────────────────────────

test('GET plan overrides validates department and returns only the requested year as YYYY-MM-01 keys', async (t) => {
  const dynamo = await setup(t)
  dynamo.put(PLAN_TABLE, { pk: 'DT509', '01/2026': 1000, '12/2026': 1200.5, '01/2027': 7000, '03/2025': 5, note: 'x' })

  const missing = await getOverrides('year=2026')
  assert.equal(missing.status, 400)
  assert.equal((await getOverrides('department=%20%20&year=2026')).status, 400)

  const response = await getOverrides('department=dt509&year=2026')
  assert.equal(response.status, 200)
  assert.deepEqual(response.data.data, {
    department: 'DT509',
    year: 2026,
    monthlyValues: { '2026-01-01': 1000, '2026-12-01': 1200.5 }
  })
  // Year defaults to the current year (pinned clock: 2027 shows the forecast-year values)
  t.mock.timers.setTime(new Date('2027-02-01T00:00:00Z').getTime())
  await accountCache.set(`entra:usergroups:${financeUser.id}`, []) // keep the Graph cache fresh under the new clock
  const defaulted = await getOverrides('department=DT509')
  assert.deepEqual(defaulted.data.data, { department: 'DT509', year: 2027, monthlyValues: { '2027-01-01': 7000 } })
  // Unknown department → empty, not an error
  const empty = await getOverrides('department=DE158&year=2026')
  assert.deepEqual(empty.data.data.monthlyValues, {})
})

test('plan endpoints reject departments outside the Budget vs Actual scope', {
  todo: 'BUG: financial-plan-overrides.put.ts:23, financial-plan-overrides.get.ts:27, financial-plan-history.get.ts:9 and financial-plan-history-revert.post.ts:9 accept any department string (only budget-vs-actual.get.ts checks ALLOWED_DEPARTMENTS), so PUT {department:"ANYTHING"} writes a new plan item and history row'
}, async (t) => {
  const dynamo = await setup(t)
  assert.equal((await put({ department: 'ANYTHING', year: 2026, monthlyValues: { '2026-01-01': 1 } })).status, 400)
  assert.equal(dynamo.plan('ANYTHING'), undefined)
  assert.equal((await getOverrides('department=ANYTHING&year=2026')).status, 400)
  assert.equal((await getHistory('department=ANYTHING&year=2026')).status, 400)
})

// ── PUT overrides + history ────────────────────────────────────────────────

test('PUT plan overrides validates the body', async (t) => {
  const dynamo = await setup(t)
  for (const body of [
    {},
    { year: 2026, monthlyValues: {} },
    { department: '  ', year: 2026, monthlyValues: {} },
    { department: 'DT509', monthlyValues: {} },
    { department: 'DT509', year: 'abc', monthlyValues: {} },
    { department: 'DT509', year: 2026 },
    { department: 'DT509', year: 2026, monthlyValues: 'lots' },
    { department: 'DT509', year: 2026, monthlyValues: null }
  ]) {
    const response = await put(body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.data.success, false)
  }
  assert.equal(dynamo.commands.length, 0)
})

test('PUT plan overrides rejects non-numeric values and non-object monthlyValues', {
  todo: 'BUG: financial-plan-overrides.put.ts:29 only checks typeof monthlyValues === "object": an array is accepted (200), {"2026-01-01":"abc"} becomes NaN at financial-plan-history.ts:33 and marshall throws → HTTP 500 instead of 400, and keys not shaped YYYY-MM-01 are silently dropped from the plan (200) but kept in the history entry'
}, async (t) => {
  const dynamo = await setup(t)
  assert.equal((await put({ department: 'DT509', year: 2026, monthlyValues: { '2026-01-01': 'abc' } })).status, 400)
  assert.equal((await put({ department: 'DT509', year: 2026, monthlyValues: [1, 2, 3] })).status, 400)
  assert.equal((await put({ department: 'DT509', year: 2026, monthlyValues: { 'Jan 2026': 5 } })).status, 400)
  assert.equal(dynamo.plan('DT509'), undefined)
})

test('PUT plan overrides merges values into the plan item and records a history entry atomically', async (t) => {
  const dynamo = await setup(t)
  dynamo.put(PLAN_TABLE, { pk: 'DT509', '01/2026': 1000, '02/2026': 1100, '01/2027': 7000 })

  const response = await put({ department: ' dt509 ', year: '2026', monthlyValues: { '2026-02-01': 2222.226, '2026-03-01': 3333 } })
  assert.equal(response.status, 200)
  assert.deepEqual(response.data.data, { department: 'DT509', year: 2026, monthlyValues: { '2026-02-01': 2222.226, '2026-03-01': 3333 } })

  // One transaction: plan Put + history Put
  const writes = dynamo.commands.filter(command => command instanceof TransactWriteItemsCommand)
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].input.TransactItems.map((entry: any) => entry.Put.TableName), [PLAN_TABLE, HISTORY_TABLE])

  // Untouched months survive, edited months are rounded to cents, other years untouched
  assert.deepEqual(dynamo.plan('DT509'), { pk: 'DT509', '01/2026': 1000, '02/2026': 2222.23, '03/2026': 3333, '01/2027': 7000 })

  const [entry] = dynamo.history()
  assert.equal(entry.pk, financialPlanKey('DT509', 2026))
  assert.equal(entry.pk, 'PLAN#DT509#2026')
  assert.match(entry.sk, /^2026-06-15T12:00:00\.000Z#[0-9a-f-]{36}$/)
  assert.equal(entry.action, 'manual-save')
  assert.equal(entry.actor, financeUser.email)
  assert.equal(entry.createdAt, '2026-06-15T12:00:00.000Z')
  assert.deepEqual(entry.monthlyValues, { '2026-02-01': 2222.226, '2026-03-01': 3333 })
  // Previous snapshot covers the whole affected year (not other years)
  assert.deepEqual(entry.previousMonthlyValues, { '2026-01-01': 1000, '2026-02-01': 1100 })

  // GET reflects the save
  const after = await getOverrides('department=DT509&year=2026')
  assert.deepEqual(after.data.data.monthlyValues, { '2026-01-01': 1000, '2026-02-01': 2222.23, '2026-03-01': 3333 })
})

test('plan history validates its query and lists versions newest first, scoped to department + year', async (t) => {
  const dynamo = await setup(t)
  for (const query of ['', 'department=DT509', 'year=2026', 'department=DT509&year=abc', 'department=DT509&year=2026.5']) {
    assert.equal((await getHistory(query)).status, 400, query)
  }

  assert.equal((await put({ department: 'DT509', year: 2026, monthlyValues: { '2026-01-01': 100 } })).status, 200)
  t.mock.timers.tick(60_000)
  assert.equal((await put({ department: 'DT509', year: 2026, monthlyValues: { '2026-01-01': 200 } })).status, 200)
  t.mock.timers.tick(60_000)
  assert.equal((await put({ department: 'DE158', year: 2026, monthlyValues: { '2026-01-01': 999 } })).status, 200)
  assert.equal((await put({ department: 'DT509', year: 2027, monthlyValues: { '2027-01-01': 5 } })).status, 200)

  const response = await getHistory('department=dt509&year=2026')
  assert.equal(response.status, 200)
  assert.equal(response.data.data.department, 'DT509')
  const entries = response.data.data.entries
  assert.deepEqual(entries.map((e: any) => e.monthlyValues['2026-01-01']), [200, 100])
  assert.deepEqual(entries.map((e: any) => e.previousMonthlyValues), [{ '2026-01-01': 100 }, {}])
  assert.ok(entries.every((e: any) => e.department === 'DT509' && e.year === 2026))
})

// ── Revert ──────────────────────────────────────────────────────────────────

test('history revert validates input and 404s an unknown version', async (t) => {
  const dynamo = await setup(t)
  for (const body of [{}, { department: 'DT509', year: 2026 }, { department: 'DT509', historyKey: 'k' }, { year: 2026, historyKey: 'k' }, { department: 'DT509', year: 2026.5, historyKey: 'k' }]) {
    assert.equal((await revert(body)).status, 400, JSON.stringify(body))
  }
  const missing = await revert({ department: 'DT509', year: 2026, historyKey: 'nope' })
  assert.equal(missing.status, 404)
  assert.equal(dynamo.commands.filter(command => command instanceof TransactWriteItemsCommand).length, 0)
})

test('history revert re-applies a version, or restores the values it replaced, and records the revert', async (t) => {
  const dynamo = await setup(t)
  dynamo.put(PLAN_TABLE, { pk: 'DT509', '01/2026': 1000, '02/2026': 1100 })
  await put({ department: 'DT509', year: 2026, monthlyValues: { '2026-01-01': 1500, '2026-02-01': 1600 } })
  const [firstSave] = dynamo.history()
  t.mock.timers.tick(60_000)
  await put({ department: 'DT509', year: 2026, monthlyValues: { '2026-01-01': 9000 } })
  assert.deepEqual(dynamo.plan('DT509'), { pk: 'DT509', '01/2026': 9000, '02/2026': 1600 })

  // Re-apply the first save
  t.mock.timers.tick(60_000)
  const reapplied = await revert({ department: 'DT509', year: 2026, historyKey: firstSave.sk })
  assert.equal(reapplied.status, 200)
  assert.deepEqual(reapplied.data.data.monthlyValues, { '2026-01-01': 1500, '2026-02-01': 1600 })
  assert.deepEqual(dynamo.plan('DT509'), { pk: 'DT509', '01/2026': 1500, '02/2026': 1600 })
  assert.equal(reapplied.data.data.entry.action, 'reverted')
  assert.equal(reapplied.data.data.entry.sourceHistoryKey, firstSave.sk)
  assert.equal(reapplied.data.data.entry.actor, financeUser.email)
  assert.deepEqual(reapplied.data.data.entry.previousMonthlyValues, { '2026-01-01': 9000, '2026-02-01': 1600 })

  // Undo the first save: restore what it replaced
  t.mock.timers.tick(60_000)
  const restored = await revert({ department: 'DT509', year: 2026, historyKey: firstSave.sk, restorePrevious: true })
  assert.equal(restored.status, 200)
  assert.deepEqual(restored.data.data.monthlyValues, { '2026-01-01': 1000, '2026-02-01': 1100 })
  assert.deepEqual(dynamo.plan('DT509'), { pk: 'DT509', '01/2026': 1000, '02/2026': 1100 })

  // Every change is in the history, newest first
  const history = await getHistory('department=DT509&year=2026')
  assert.deepEqual(history.data.data.entries.map((e: any) => e.action), ['reverted', 'reverted', 'manual-save', 'manual-save'])
  // GET overrides agrees with the restored plan
  const current = await getOverrides('department=DT509&year=2026')
  assert.deepEqual(current.data.data.monthlyValues, { '2026-01-01': 1000, '2026-02-01': 1100 })
})

test('history revert with restorePrevious undoes months the version added', {
  todo: 'BUG: financial-plan-history-revert.post.ts:15-17 falls back to entry.monthlyValues when previousMonthlyValues is empty, so "restore previous" on the first-ever save re-applies the new values instead of clearing them; and saveFinancialPlan (financial-plan-history.ts:75) only merges keys, so months the version added are never removed on restore'
}, async (t) => {
  const dynamo = await setup(t)
  await put({ department: 'DT509', year: 2026, monthlyValues: { '2026-03-01': 500 } })
  const [firstSave] = dynamo.history()
  t.mock.timers.tick(60_000)
  const restored = await revert({ department: 'DT509', year: 2026, historyKey: firstSave.sk, restorePrevious: true })
  assert.equal(restored.status, 200)
  const current = await getOverrides('department=DT509&year=2026')
  assert.deepEqual(current.data.data.monthlyValues, {})
})

// ── cache-clear authorization ───────────────────────────────────────────────

test('cache-clear requires an authenticated administrator', async (t) => {
  await setup(t)
  await costCache.set('bva-probe', { value: 1 }, { tags: [CacheTags.COSTS] })
  const clear = (auth: unknown) => call(cacheClearHandler, '/api/costs/cache-clear', { method: 'POST', body: {}, auth })

  assert.equal((await clear(null)).status, 401)
  assert.equal((await clear({ isAuthenticated: false })).status, 401)
  // API keys have no user → no admin membership, even with an "admin" scope
  assert.equal((await clear(apiKeyAuth)).status, 403)
  assert.equal((await clear(financeAuth)).status, 403)
  assert.equal((await clear(oidc(viewerUser))).status, 403)
  assert.deepEqual(await costCache.get('bva-probe'), { value: 1 }, 'denied calls must not clear anything')

  const allowed = await clear(oidc(adminUser))
  assert.equal(allowed.status, 200)
  assert.deepEqual(allowed.data.data.tags, [CacheTags.COSTS])
  assert.ok(allowed.data.data.clearedEntries >= 1)
  assert.equal(await costCache.get('bva-probe'), null)
})
