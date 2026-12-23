/**
 * Route-level tests for the budget analysis and forecast endpoints:
 *   GET /api/costs/analysis, /api/costs/forecast, /api/costs/projections,
 *   GET /api/forecasts/combined, /api/forecast/data
 *
 * Handlers run through H3 with every AWS SDK client mocked at the prototype.
 */
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createApp, toPlainHandler, type EventHandler } from 'h3'
import {
  CostExplorerClient,
  DataUnavailableException,
  GetCostAndUsageCommand,
  GetCostForecastCommand
} from '@aws-sdk/client-cost-explorer'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { OrganizationsClient } from '@aws-sdk/client-organizations'
import { STSClient } from '@aws-sdk/client-sts'
import { marshall } from '@aws-sdk/util-dynamodb'
import analysisHandler from '../../server/api/costs/analysis.get'
import forecastHandler from '../../server/api/costs/forecast.get'
import projectionsHandler from '../../server/api/costs/projections.get'
import combinedHandler from '../../server/api/forecasts/combined.get'
import forecastDataHandler from '../../server/api/forecast/data.get'
import { clearClientCache } from '../../server/lib/aws-client-factory'
import { accountCache, costCache } from '../../server/utils/cache-manager'

const MASTER = '999999999999'
const PROFORMA = '888888888888'
const PROD = '111111111111'
const DEV = '222222222222'
const NO_BUDGET = '333333333333'
const ZERO_BUDGET = '444444444444'
const UNREGISTERED = '555555555555'

const orgAccounts = [
  { Id: PROD, Name: 'Production', Email: 'owner@example.test', Status: 'ACTIVE' },
  { Id: DEV, Name: 'Development', Email: 'dev@example.test', Status: 'ACTIVE' }
]

const pep = (months: Record<string, number>) => JSON.stringify(months)

const registry = [
  {
    requestID: 1, awsStandardAccountID: PROD, awsAccountEmail: 'owner@example.test', projectName: 'Production',
    linesOfBusiness: 'MAR', departmentNumber: '100',
    pepBudget2026Monthly: pep({ Jul: 3100, Aug: 1000, Sep: 3000 })
  },
  {
    requestID: 2, awsStandardAccountID: DEV, awsAccountEmail: 'dev@example.test', projectName: 'Development',
    linesOfBusiness: 'AIR', departmentNumber: '200',
    pepBudget2026Monthly: pep({ Aug: 500 })
  },
  // Legacy estimate only: never applied to a historical month
  { requestID: 3, awsStandardAccountID: NO_BUDGET, projectName: 'Estimate Only', estimatedMonthlyCharge: '$2,000' },
  // PEP year exists but August is zero
  { requestID: 4, awsStandardAccountID: ZERO_BUDGET, projectName: 'Zero August', pepBudget2026Monthly: pep({ Jan: 10, Aug: 0 }) }
]

async function request(handler: EventHandler, path: string) {
  const response = await toPlainHandler(createApp().use(handler))({
    path,
    method: 'GET',
    context: { auth: { isAuthenticated: true, authType: 'apikey', scopes: ['costs:read', 'forecast:read'] } }
  })
  return { ...response, data: JSON.parse(String(response.body)) }
}

/** Fake credentials, empty caches, STS/Organizations/DynamoDB mocks. Restored in t.after. */
async function setup(t: TestContext, now = '2026-09-15T12:00:00Z', items: Record<string, unknown>[] = registry) {
  const overrides: Record<string, string | undefined> = {
    AWS_COMMERCIAL_ACCESS_KEY_ID: 'test-access-key',
    AWS_COMMERCIAL_SECRET_ACCESS_KEY: 'test-secret-key',
    COMMERCIAL_AWS_ACCESS_KEY_ID: undefined,
    COMMERCIAL_AWS_SECRET_ACCESS_KEY: undefined,
    AWS_COMMERCIAL_REGION: 'us-east-1',
    COMMERCIAL_AWS_REGION: 'us-east-1',
    AWS_COMMERCIAL_ORGANIZATIONS_ACCOUNT_ID: undefined,
    COMMERCIAL_AWS_ORGANIZATIONS_ACCOUNT_ID: undefined,
    AWS_GOVCLOUD_ACCESS_KEY_ID: 'test-gov-key',
    AWS_GOVCLOUD_SECRET_ACCESS_KEY: 'test-gov-secret',
    AWS_GOVCLOUD_REGION: 'us-gov-west-1',
    DYNAMODB_CONFIG: '{}',
    AWS_MASTER_ACCOUNT_ID: MASTER,
    AWS_PROFORMA_ACCOUNT_ID: PROFORMA
  }
  const saved = Object.keys(overrides).map(name => [name, process.env[name]] as const)
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = value
  }
  clearClientCache()
  await costCache.clear()
  await accountCache.clear()
  t.after(async () => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
    clearClientCache()
    await costCache.clear()
    await accountCache.clear()
  })
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) })
  t.mock.method(OrganizationsClient.prototype, 'send', async () => ({ Accounts: orgAccounts }))
  // Each assumed role gets its own key so CE mocks can tell accounts apart
  t.mock.method(STSClient.prototype, 'send', async (command: any) => ({
    Credentials: {
      AccessKeyId: `assumed-${/::(\d{12}):/.exec(command.input.RoleArn)?.[1]}`,
      SecretAccessKey: 'test-assumed-secret',
      SessionToken: 'test-session-token',
      Expiration: new Date(Date.now() + 3_600_000)
    }
  }))
  const dynamo = t.mock.method(DynamoDBClient.prototype, 'send', async () => ({
    Items: items.map(item => marshall(item)),
    Count: items.length
  }))
  return { dynamo }
}

/** Account a mocked CE call was made against (from the STS-assumed key). */
async function callerAccount(client: any): Promise<string> {
  const credentials = typeof client.config.credentials === 'function'
    ? await client.config.credentials()
    : client.config.credentials
  return String(credentials.accessKeyId).replace('assumed-', '')
}

const money = (amount: number) => ({ UnblendedCost: { Amount: String(amount), Unit: 'USD' } })
const group = (accountId: string, amount: number) => ({ Keys: [accountId], Metrics: money(amount) })

interface Period { start: string, end: string, total: number, groups: Array<[string, number]> }

/**
 * Cost Explorer mock for analysis: grouped calls return `periods` groups, ungrouped
 * analysis calls return authoritative totals, and month-over-month calls (MONTHLY,
 * UnblendedCost only) return `momTotal` per period.
 */
function mockCostExplorer(t: TestContext, periods: Period[] | ((filterValues?: string[]) => Period[]), momTotal = 7) {
  const calls: Array<{ input: any, account: string }> = []
  const provider = t.mock.method(CostExplorerClient.prototype, 'send', async function (this: any, command: any) {
    assert.ok(command instanceof GetCostAndUsageCommand, 'analysis only reads cost and usage')
    const input = command.input
    calls.push({ input, account: await callerAccount(this) })
    const isMonthOverMonth = input.Metrics.length === 1
    if (isMonthOverMonth) {
      return { ResultsByTime: [{ TimePeriod: input.TimePeriod, Total: money(momTotal) }] }
    }
    const list = typeof periods === 'function' ? periods(input.Filter?.Dimensions?.Values) : periods
    return {
      ResultsByTime: list.map(period => input.GroupBy
        ? { TimePeriod: { Start: period.start, End: period.end }, Total: {}, Groups: period.groups.map(([id, amount]) => group(id, amount)) }
        : { TimePeriod: { Start: period.start, End: period.end }, Total: money(period.total) })
    }
  })
  return { calls, provider, grouped: () => calls.filter(call => call.input.GroupBy && call.input.Metrics.length > 1) }
}

const byId = (rows: any[]) => Object.fromEntries(rows.map(row => [row.accountId, row]))

// =====================================================================
// /api/costs/analysis
// =====================================================================

test('analysis rejects invalid dates, ranges and options before calling AWS', async (t) => {
  await setup(t)
  const { provider } = mockCostExplorer(t, [])
  const cases = [
    '',
    'period=bogus',
    'period=lastMonth&startDate=2026-08-01&endDate=2026-09-01',
    'startDate=2026-08-01',
    'endDate=2026-09-01',
    'startDate=2026/08/01&endDate=2026/09/01',
    'startDate=2026-02-30&endDate=2026-03-15',
    'startDate=2026-09-01&endDate=2026-08-01',
    'startDate=2026-08-01&endDate=2026-08-01',
    'startDate=2025-01-01&endDate=2026-09-01', // > 365 days
    'startDate=2026-10-01&endDate=2026-11-01', // starts in the future
    'startDate=2026-05-01&endDate=2026-09-01&granularity=DAILY', // daily > 90 days
    'startDate=2026-08-01&endDate=2026-09-01&proforma=true&environment=govcloud',
    'startDate=2026-08-01&endDate=2026-09-01&proforma=true&proformaAccountId=123',
    `startDate=2026-08-01&endDate=2026-09-01&proforma=true&proformaAccountId=${MASTER}&masterAccountId=${MASTER}`,
    'startDate=2026-08-01&endDate=2026-09-01&anomalyThreshold=150',
    'startDate=2026-08-01&endDate=2026-09-01&accountIds=not-an-account',
    `startDate=2026-08-01&endDate=2026-09-01&accountIds=${PROD}&departments=100`,
    'startDate=2026-08-01&endDate=2026-09-01&filters=not-json'
  ]
  for (const query of cases) {
    const response = await request(analysisHandler, `/api/costs/analysis?${query}`)
    assert.equal(response.status, 400, `expected 400 for "${query}", got ${response.status}`)
    assert.equal(response.data.success, false)
    assert.equal(response.data.error.code, 'BAD_REQUEST')
  }
  assert.equal(provider.mock.callCount(), 0)
})

test('analysis rejects an unknown environment with 400', { todo: 'BUG: analysis.get.ts:314 casts query.environment without validation; "invalid" reaches the AWS client factory and returns 500' }, async (t) => {
  await setup(t)
  const { provider } = mockCostExplorer(t, [])
  const response = await request(analysisHandler, '/api/costs/analysis?startDate=2026-08-01&endDate=2026-09-01&environment=invalid')
  assert.equal(response.status, 400)
  assert.equal(provider.mock.callCount(), 0)
})

const augustPeriods: Period[] = [{
  start: '2026-08-01',
  end: '2026-09-01',
  total: 1700, // includes 15 of unallocated cost (tax/support) not in any group
  groups: [[PROD, 1200], [DEV, 400], [NO_BUDGET, 50], [ZERO_BUDGET, 25], [UNREGISTERED, 10]]
}]

test('analysis compares each account with its PEP budget for a closed month', async (t) => {
  await setup(t)
  const { grouped, calls } = mockCostExplorer(t, augustPeriods)
  const response = await request(analysisHandler, '/api/costs/analysis?startDate=2026-08-01&endDate=2026-09-01&granularity=MONTHLY')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const data = response.data.data

  // Cost Explorer request: exclusive end, org-wide, master account, grouped by account
  const [costQuery] = grouped()
  assert.deepEqual(costQuery.input.TimePeriod, { Start: '2026-08-01', End: '2026-09-01' })
  assert.equal(costQuery.input.Granularity, 'MONTHLY')
  assert.deepEqual(costQuery.input.GroupBy, [{ Type: 'DIMENSION', Key: 'LINKED_ACCOUNT' }])
  assert.equal(costQuery.input.Filter, undefined)
  assert.equal(costQuery.account, MASTER)
  assert.ok(calls.every(call => call.account === MASTER))

  const rows = byId(data.budgetAnalysis.byAccount)
  assert.equal(data.budgetAnalysis.byAccount.length, 5)

  assert.equal(rows[PROD].accountName, 'Production')
  assert.equal(rows[PROD].actualCost, 1200)
  assert.equal(rows[PROD].budgetedCost, 1000)
  assert.equal(rows[PROD].paceToDateBudget, 1000)
  assert.equal(rows[PROD].variance, 200)
  assert.equal(rows[PROD].variancePercent, 20)
  assert.equal(rows[PROD].status, 'over')
  assert.equal(rows[PROD].budgetSource, 'pep-monthly')

  assert.equal(rows[DEV].actualCost, 400)
  assert.equal(rows[DEV].budgetedCost, 500)
  assert.equal(rows[DEV].variance, -100)
  assert.equal(rows[DEV].variancePercent, -20)
  assert.equal(rows[DEV].status, 'under')

  // Legacy estimate is not a historical budget
  assert.equal(rows[NO_BUDGET].actualCost, 50)
  assert.equal(rows[NO_BUDGET].budgetedCost, 0)
  assert.equal(rows[NO_BUDGET].paceToDateBudget, null)
  assert.equal(rows[NO_BUDGET].budgetSource, 'unavailable')
  assert.equal(rows[NO_BUDGET].healthBasis, 'unavailable')
  assert.equal(rows[NO_BUDGET].variance, 0)
  assert.equal(rows[NO_BUDGET].status, 'on_target')

  // Zero budget: no division by zero
  assert.equal(rows[ZERO_BUDGET].budgetedCost, 0)
  assert.equal(rows[ZERO_BUDGET].paceToDateBudget, 0)
  assert.equal(rows[ZERO_BUDGET].variance, 25)
  assert.equal(rows[ZERO_BUDGET].variancePercent, 0)
  assert.ok(Number.isFinite(rows[ZERO_BUDGET].variancePercent))
  assert.equal(rows[ZERO_BUDGET].status, 'on_target')

  // Accounts with spend but no registry entry still appear
  assert.equal(rows[UNREGISTERED].accountName, 'Unknown')
  assert.equal(rows[UNREGISTERED].actualCost, 10)
  assert.equal(rows[UNREGISTERED].budgetSource, 'unavailable')

  assert.deepEqual(data.budgetAnalysis.overBudgetAccounts.map((row: any) => row.accountId), [PROD])
  assert.deepEqual(data.budgetAnalysis.underBudgetAccounts.map((row: any) => row.accountId), [DEV])

  // Summary: total cost is AWS's authoritative total (includes unallocated)
  const rowSum = data.budgetAnalysis.byAccount.reduce((sum: number, row: any) => sum + row.actualCost, 0)
  assert.equal(rowSum, 1685)
  assert.equal(data.summary.totalCost, 1700)
  assert.equal(data.summary.totalBudget, 1500)
  assert.equal(data.summary.totalBudget, data.budgetAnalysis.byAccount.reduce((sum: number, row: any) => sum + row.budgetedCost, 0))
  assert.equal(data.summary.paceToDateBudget, 1500)
  assert.equal(data.summary.accountsAnalyzed, 5)
  assert.equal(data.summary.averageDailyCost, 1700 / 31)
  assert.equal(data.costDataset.reconciliation.authoritativeTotal, 1700)
  assert.equal(data.costDataset.reconciliation.groupedTotal, 1685)
  assert.equal(data.dataSource.accountId, MASTER)
  assert.equal(response.data.metadata.billingDomain, 'billable')
  assert.equal(response.data.metadata.dateRange.dataThroughDate, '2026-08-31')

  // Month-over-month window is month-to-date as of the pinned "today"
  const mom = calls.filter(call => call.input.Metrics.length === 1).map(call => call.input.TimePeriod)
  assert.deepEqual(mom.sort((a: any, b: any) => (a.Start + a.End).localeCompare(b.Start + b.End)), [
    { Start: '2026-08-01', End: '2026-08-15' },
    { Start: '2026-08-01', End: '2026-09-01' },
    { Start: '2026-09-01', End: '2026-09-15' }
  ])
})

test('analysis summary budgetVariance reconciles with budgeted accounts only', { todo: 'BUG: analysis.get.ts:710 budgetVariance = totalCost (all accounts + unallocated) - pace budget of budgeted accounts; spend from accounts with no budget and unallocated cost is counted as overspend (200 instead of 125)' }, async (t) => {
  await setup(t)
  mockCostExplorer(t, augustPeriods)
  const response = await request(analysisHandler, '/api/costs/analysis?startDate=2026-08-01&endDate=2026-09-01&granularity=MONTHLY')
  const data = response.data.data
  const budgeted = data.budgetAnalysis.byAccount.filter((row: any) => row.paceToDateBudget !== null)
  const expected = budgeted.reduce((sum: number, row: any) => sum + row.variance, 0)
  assert.equal(expected, 125)
  assert.equal(data.summary.budgetVariance, expected)
})

test('analysis sums an account across months and prorates partial-month budgets', async (t) => {
  await setup(t)
  mockCostExplorer(t, [
    { start: '2026-07-16', end: '2026-08-01', total: 1000, groups: [[PROD, 1000]] },
    { start: '2026-08-01', end: '2026-09-01', total: 1500, groups: [[PROD, 1500]] }
  ])
  const response = await request(analysisHandler, '/api/costs/analysis?startDate=2026-07-16&endDate=2026-09-01')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const [row] = response.data.data.budgetAnalysis.byAccount
  assert.equal(row.actualCost, 2500)
  // Jul 3100 * 16/31 + Aug 1000
  assert.equal(row.budgetedCost, 2600)
  assert.equal(row.paceToDateBudget, 2600)
  assert.equal(row.variance, -100)
  assert.ok(Math.abs(row.variancePercent - (-100 / 2600) * 100) < 1e-9)
  assert.equal(row.status, 'on_target')
  assert.equal(response.data.data.summary.totalCost, 2500)
  assert.equal(response.data.data.summary.averageDailyCost, 2500 / 47)
})

test('analysis for the current month uses the full monthly budget and pace-to-date variance', async (t) => {
  await setup(t)
  const { grouped } = mockCostExplorer(t, [
    { start: '2026-09-01', end: '2026-09-02', total: 950, groups: [[PROD, 540], [NO_BUDGET, 400]] },
    { start: '2026-09-02', end: '2026-09-03', total: 1600, groups: [[PROD, 1000], [NO_BUDGET, 600]] }
  ])
  const response = await request(analysisHandler, '/api/costs/analysis?period=thisMonth')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const data = response.data.data

  // thisMonth = 1st through today (exclusive), auto DAILY for <= 31 days
  assert.deepEqual(grouped()[0].input.TimePeriod, { Start: '2026-09-01', End: '2026-09-15' })
  assert.equal(grouped()[0].input.Granularity, 'DAILY')

  const rows = byId(data.budgetAnalysis.byAccount)
  assert.equal(rows[PROD].actualCost, 1540)
  assert.equal(rows[PROD].budgetedCost, 3000)
  assert.equal(rows[PROD].paceToDateBudget, 1400) // 3000 * 14/30
  assert.equal(rows[PROD].variance, 140)
  assert.equal(rows[PROD].variancePercent, 10)
  assert.equal(rows[PROD].status, 'on_target', 'exactly 10% over pace is within tolerance')

  // The legacy estimate applies to the current month only
  assert.equal(rows[NO_BUDGET].budgetSource, 'estimated-monthly')
  assert.equal(rows[NO_BUDGET].budgetedCost, 2000)
  assert.ok(Math.abs(rows[NO_BUDGET].paceToDateBudget - 2000 * 14 / 30) < 1e-9)

  assert.equal(data.summary.totalCost, 2550)
  assert.equal(data.summary.totalBudget, 5000)
  assert.ok(Math.abs(data.summary.paceToDateBudget - (1400 + 2000 * 14 / 30)) < 1e-9)
  assert.deepEqual(data.trends.dailyAverages, [
    { date: '2026-09-01', cost: 950, cumulativeCost: 950 },
    { date: '2026-09-02', cost: 1600, cumulativeCost: 2550 }
  ])
})

test('analysis on the first of the month returns an empty period without a grouped AWS query', async (t) => {
  await setup(t, '2026-09-01T08:00:00Z')
  const { grouped } = mockCostExplorer(t, [])
  const response = await request(analysisHandler, '/api/costs/analysis?period=thisMonth')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(grouped().length, 0)
  assert.equal(response.data.data.summary.totalCost, 0)
  assert.equal(response.data.data.summary.averageDailyCost, 0)
  assert.deepEqual(response.data.data.budgetAnalysis.byAccount, [])
  assert.equal(response.data.metadata.dateRange.empty, true)
})

test('analysis returns 404 when AWS has no data for a non-empty range', async (t) => {
  await setup(t)
  mockCostExplorer(t, [])
  const response = await request(analysisHandler, '/api/costs/analysis?startDate=2026-08-01&endDate=2026-09-01')
  assert.equal(response.status, 404)
})

test('analysis account filters scope the AWS query and are cached per scope', async (t) => {
  await setup(t)
  const all: Period = augustPeriods[0]!
  const { grouped } = mockCostExplorer(t, (values) => {
    if (!values) return [all]
    const groups = all.groups.filter(([id]) => values.includes(id))
    return [{ ...all, groups, total: groups.reduce((sum, [, amount]) => sum + amount, 0) }]
  })
  const base = '/api/costs/analysis?startDate=2026-08-01&endDate=2026-09-01&granularity=MONTHLY'

  const prod = await request(analysisHandler, `${base}&accountIds=${PROD}`)
  assert.equal(prod.status, 200, JSON.stringify(prod.data))
  assert.deepEqual(grouped()[0].input.Filter, { Dimensions: { Key: 'LINKED_ACCOUNT', Values: [PROD], MatchOptions: ['EQUALS'] } })
  assert.deepEqual(prod.data.data.budgetAnalysis.byAccount.map((row: any) => row.accountId), [PROD])
  assert.equal(prod.data.data.summary.totalCost, 1200)

  // Email and line-of-business selectors resolve to commercial IDs
  const dev = await request(analysisHandler, `${base}&accountIds=dev%40example.test`)
  assert.equal(dev.status, 200)
  assert.deepEqual(dev.data.data.budgetAnalysis.byAccount.map((row: any) => row.accountId), [DEV])
  assert.equal(dev.data.data.summary.totalCost, 400)
  const lob = await request(analysisHandler, `${base}&linesOfBusiness=AIR`)
  assert.equal(lob.data.data.summary.totalCost, 400)

  // Org-wide afterwards must not be served from a scoped cache entry, and vice versa
  const org = await request(analysisHandler, base)
  assert.equal(org.data.data.summary.totalCost, 1700)
  assert.equal(org.data.data.budgetAnalysis.byAccount.length, 5)
  const prodAgain = await request(analysisHandler, `${base}&accountIds=${PROD}`)
  assert.equal(prodAgain.data.data.summary.totalCost, 1200)
  assert.equal(prodAgain.data.metadata.cache.costData.hit, true)
  assert.equal(grouped().length, 3, 'PROD, DEV (email and LOB share a scope) and org-wide')
})

test('analysis selectors that match no account return 404 without an org-wide query', async (t) => {
  await setup(t)
  const { provider } = mockCostExplorer(t, augustPeriods)
  const base = '/api/costs/analysis?startDate=2026-08-01&endDate=2026-09-01'
  for (const selector of ['accountIds=777777777777', 'accountIds=missing%40example.test', 'linesOfBusiness=ZZZ', 'departments=999']) {
    const response = await request(analysisHandler, `${base}&${selector}`)
    assert.equal(response.status, 404, selector)
  }
  assert.equal(provider.mock.callCount(), 0)
})

test('analysis advanced filters scope the AWS query', { todo: 'BUG: analysis.get.ts:399 only resolves accountIds/linesOfBusiness/departments; validated advanced filters (filters=[...] or key/value) are ignored and org-wide data is returned' }, async (t) => {
  await setup(t)
  const { grouped } = mockCostExplorer(t, augustPeriods)
  const filters = encodeURIComponent(JSON.stringify([{ key: 'projectName', operator: 'eq', value: 'Production' }]))
  const response = await request(analysisHandler, `/api/costs/analysis?startDate=2026-08-01&endDate=2026-09-01&filters=${filters}`)
  assert.equal(response.status, 200)
  assert.deepEqual(grouped()[0]?.input.Filter?.Dimensions?.Values, [PROD])
})

test('analysis with includeBudget=false skips the registry and budget rows', async (t) => {
  const { dynamo } = await setup(t)
  mockCostExplorer(t, augustPeriods)
  const response = await request(analysisHandler, '/api/costs/analysis?startDate=2026-08-01&endDate=2026-09-01&includeBudget=false')
  assert.equal(response.status, 200)
  assert.deepEqual(response.data.data.budgetAnalysis.byAccount, [])
  assert.equal(response.data.data.summary.totalBudget, 0)
  assert.equal(response.data.data.summary.totalCost, 1700)
  assert.equal(response.data.metadata.cache.accountData, null)
  assert.equal(dynamo.mock.callCount(), 0)
})

test('proforma analysis uses the Billing Conductor account for actuals and keeps billable for comparison', async (t) => {
  await setup(t)
  const { calls } = mockCostExplorer(t, () => augustPeriods)
  // Same mock data for both accounts, then override proforma totals by account
  t.mock.method(CostExplorerClient.prototype, 'send', async function (this: any, command: any) {
    const input = command.input
    const account = await callerAccount(this)
    calls.push({ input, account })
    const scale = account === PROFORMA ? 0.5 : 1
    const period = augustPeriods[0]!
    if (input.Metrics.length === 1) return { ResultsByTime: [{ TimePeriod: input.TimePeriod, Total: money(1) }] }
    return {
      ResultsByTime: [input.GroupBy
        ? { TimePeriod: { Start: period.start, End: period.end }, Groups: period.groups.map(([id, amount]) => group(id, amount * scale)) }
        : { TimePeriod: { Start: period.start, End: period.end }, Total: money(period.total * scale) }]
    }
  })
  const response = await request(analysisHandler, '/api/costs/analysis?startDate=2026-08-01&endDate=2026-09-01&granularity=MONTHLY&proforma=true')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const data = response.data.data
  assert.equal(data.summary.totalCost, 850)
  assert.equal(byId(data.budgetAnalysis.byAccount)[PROD].actualCost, 600)
  assert.equal(data.proformaAnalysis.proformaAccount.costs, 850)
  assert.equal(data.proformaAnalysis.masterAccount.costs, 1700)
  assert.equal(response.data.metadata.billingDomain, 'proforma')
  const groupedAccounts = new Set(calls.filter(call => call.input.GroupBy).map(call => call.account))
  assert.deepEqual([...groupedAccounts].sort(), [PROFORMA, MASTER].sort())
})

// =====================================================================
// /api/costs/forecast and /api/costs/projections
// =====================================================================

function mockForecast(t: TestContext, respond?: (input: any, account: string) => any) {
  const calls: Array<{ input: any, account: string }> = []
  const provider = t.mock.method(CostExplorerClient.prototype, 'send', async function (this: any, command: any) {
    assert.ok(command instanceof GetCostForecastCommand)
    const account = await callerAccount(this)
    calls.push({ input: command.input, account })
    if (respond) return respond(command.input, account)
    return {
      Total: { Amount: '300', Unit: 'USD' },
      ForecastResultsByTime: [{ TimePeriod: command.input.TimePeriod, MeanValue: '300' }]
    }
  })
  return { calls, provider }
}

const forecastWindows: Array<[string, string, string, string]> = [
  // [now, query, Start, End(exclusive)]
  ['2026-01-31T15:00:00Z', 'period=current-month-remainder', '2026-01-31', '2026-02-01'],
  ['2026-01-31T15:00:00Z', '', '2026-02-01', '2026-03-01'],
  ['2026-01-31T15:00:00Z', 'period=3-months', '2026-02-01', '2026-05-01'],
  ['2026-01-31T15:00:00Z', 'period=6-months', '2026-02-01', '2026-08-01'],
  ['2026-01-31T15:00:00Z', 'period=12-months', '2026-02-01', '2027-02-01'],
  ['2026-01-31T15:00:00Z', 'period=rest-of-year', '2026-02-01', '2027-01-01'],
  ['2026-01-31T15:00:00Z', 'period=custom&months=2', '2026-02-01', '2026-04-01'],
  ['2026-11-10T00:00:00Z', 'period=rest-of-year', '2026-12-01', '2027-01-01'],
  ['2026-12-23T23:59:00Z', 'period=rest-of-year', '2027-01-01', '2027-02-01'],
  ['2026-12-23T23:59:00Z', 'period=current-month-remainder', '2026-12-23', '2027-01-01']
]

for (const [now, query, start, end] of forecastWindows) {
  test(`forecast window ${query || '(default next-month)'} at ${now} is ${start}..${end}`, async (t) => {
    await setup(t, now)
    const { calls } = mockForecast(t)
    const response = await request(forecastHandler, `/api/costs/forecast?${query}`)
    assert.equal(response.status, 200, JSON.stringify(response.data))
    assert.equal(calls.length, 1)
    const input = calls[0]!.input
    assert.deepEqual(input.TimePeriod, { Start: start, End: end })
    assert.ok(input.TimePeriod.Start >= now.slice(0, 10), 'forecast must not start in the past')
    assert.equal(input.Metric, 'UNBLENDED_COST')
    assert.equal(input.Granularity, 'MONTHLY')
    assert.equal(input.Filter, undefined)
    assert.equal(calls[0]!.account, MASTER)
    assert.equal(response.data.data.period.startDate, start)
    assert.equal(response.data.data.period.endDate, end)
    assert.equal(response.data.data.forecast.total.Amount, '300')
    assert.equal(response.data.data.forecastMetadata.scope, 'organization')
  })
}

test('forecast and projections reject bad periods and options before calling AWS', async (t) => {
  await setup(t)
  const { provider } = mockForecast(t)
  for (const handler of [forecastHandler, projectionsHandler]) {
    for (const query of [
      'period=bogus',
      'period=custom&months=13',
      'period=custom&months=-1',
      'proforma=true&environment=govcloud',
      'accountIds=not-an-account',
      'accountIds=missing%40example.test'
    ]) {
      const response = await request(handler, `/api/costs/forecast?${query}`)
      assert.equal(response.status, 400, query)
      assert.equal(response.data.error.code, 'BAD_REQUEST')
    }
  }
  assert.equal(provider.mock.callCount(), 0)
})

test('forecast rejects unknown environment, metric, granularity and months=0 with 400', { todo: 'BUG: forecast-handler.ts:90-93 casts environment/metric/granularity without validation and `parseInt(months) || 1` turns months=0 into 1; invalid values reach AWS (500) or are silently replaced' }, async (t) => {
  await setup(t)
  const { provider } = mockForecast(t)
  for (const query of ['environment=invalid', 'metric=FOO', 'granularity=HOURLY', 'period=custom&months=0']) {
    const response = await request(forecastHandler, `/api/costs/forecast?${query}`)
    assert.equal(response.status, 400, query)
  }
  assert.equal(provider.mock.callCount(), 0)
})

test('forecast account scope filters by resolved commercial IDs', async (t) => {
  await setup(t, '2026-03-10T00:00:00Z')
  const { calls } = mockForecast(t)
  const response = await request(forecastHandler, `/api/costs/forecast?accountIds=${DEV},owner%40example.test,${DEV}`)
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.deepEqual(calls[0]!.input.Filter, { Dimensions: { Key: 'LINKED_ACCOUNT', Values: [DEV, PROD] } })
  assert.equal(response.data.data.forecastMetadata.scope, 'filtered-aggregate')
  assert.match(response.data.data.note, /2 selected account/)
})

test('forecast surfaces DataUnavailableException as a structured AWS error', async (t) => {
  await setup(t)
  mockForecast(t, () => {
    throw new DataUnavailableException({ message: 'Insufficient amount of historical data', $metadata: { httpStatusCode: 400 } })
  })
  const response = await request(forecastHandler, `/api/costs/forecast?accountIds=${PROD}`)
  assert.equal(response.status, 500)
  assert.equal(response.data.success, false)
  assert.equal(response.data.error.code, 'DataUnavailableException')
  assert.match(response.data.error.message, /historical data/)
})

test('projections share the forecast window and use the projection response key', async (t) => {
  await setup(t, '2026-06-30T10:00:00Z')
  const { calls } = mockForecast(t)
  const response = await request(projectionsHandler, '/api/costs/projections?period=3-months&granularity=DAILY&metric=AMORTIZED_COST')
  assert.equal(response.status, 200)
  assert.deepEqual(calls[0]!.input.TimePeriod, { Start: '2026-07-01', End: '2026-10-01' })
  assert.equal(calls[0]!.input.Granularity, 'DAILY')
  assert.equal(calls[0]!.input.Metric, 'AMORTIZED_COST')
  assert.equal(response.data.data.projection.total.Amount, '300')
  assert.equal(response.data.data.forecast, undefined)
  assert.match(response.data.data.note, /AWS ML projection/)
})

test('proforma forecast returns the proforma account forecast and master-only difference', async (t) => {
  await setup(t, '2026-06-30T10:00:00Z')
  const { calls } = mockForecast(t, (input, account) => {
    const amount = account === PROFORMA ? 700 : 1000
    return {
      Total: { Amount: String(amount), Unit: 'USD' },
      ForecastResultsByTime: [{ TimePeriod: input.TimePeriod, MeanValue: String(amount) }]
    }
  })
  const response = await request(forecastHandler, '/api/costs/forecast?proforma=true')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.deepEqual(calls.map(call => call.account).sort(), [MASTER, PROFORMA].sort())
  assert.ok(calls.every(call => call.input.TimePeriod.Start === '2026-07-01' && call.input.TimePeriod.End === '2026-08-01'))
  const data = response.data.data
  assert.equal(data.forecast.total.Amount, '700')
  assert.deepEqual(data.combinedTotals, { master: 1000, proforma: 700, masterOnly: 300, grandTotal: 1000 })
  assert.equal(data.masterOnlyForecast.forecastResultsByTime[0].MeanValue, '300')
})

// =====================================================================
// /api/forecasts/combined (stub) and /api/forecast/data
// =====================================================================

test('combined forecasts return the documented shape without calling AWS', async (t) => {
  await setup(t)
  const ce = t.mock.method(CostExplorerClient.prototype, 'send', async () => { throw new Error('unexpected AWS call') })
  const response = await request(combinedHandler, `/api/forecasts/combined?year=2026&accountIds=${PROD}`)
  assert.equal(response.status, 200)
  const data = response.data.data
  for (const key of ['mlProjections', 'gdmsForecasts', 'variance', 'comparison']) assert.ok(key in data, key)
  assert.deepEqual(Object.keys(data.variance).sort(), ['monthly', 'yearEnd', 'ytd'])
  assert.equal(ce.mock.callCount(), 0)
})

function forecastItem(accountId: string, id: string, forecasts: Record<string, number>) {
  return { id, accountId, PK: `FORECAST#${accountId}`, SK: `ACCOUNT#${id}`, status: 'active', forecasts }
}

test('forecast data queries each selected account by partition key and applies the limit', async (t) => {
  await setup(t)
  const commands: any[] = []
  t.mock.method(DynamoDBClient.prototype, 'send', async (command: any) => {
    commands.push(command.input)
    const pk = command.input.ExpressionAttributeValues[':pk'].S
    const accountId = pk.replace('FORECAST#', '')
    const items = [forecastItem(accountId, `${accountId}-a`, { '2026-12': 1 }), forecastItem(accountId, `${accountId}-b`, { '2027-01': 2 })]
    return { Items: items.map(item => marshall(item)), Count: items.length }
  })
  const response = await request(forecastDataHandler, `/api/forecast/data?accountIds=${PROD},${DEV}&limit=3`)
  assert.equal(response.status, 200)
  assert.deepEqual(commands.map(input => input.TableName), ['ghost-dashboard-forecast-data', 'ghost-dashboard-forecast-data'])
  assert.deepEqual(commands.map(input => input.KeyConditionExpression), ['PK = :pk', 'PK = :pk'])
  assert.deepEqual(commands.map(input => input.ExpressionAttributeValues[':pk'].S).sort(), [`FORECAST#${PROD}`, `FORECAST#${DEV}`])
  assert.equal(response.data.data.length, 3)
  assert.ok(response.data.data.every((item: any) => [PROD, DEV].includes(item.accountId)))
})

test('forecast data by status queries GSI1 and full scans filter by forecast month', async (t) => {
  await setup(t)
  const commands: any[] = []
  t.mock.method(DynamoDBClient.prototype, 'send', async (command: any) => {
    commands.push(command.input)
    if (command.input.IndexName === 'GSI1') {
      return { Items: [marshall(forecastItem(PROD, 'a', { '2026-12': 1 }))], Count: 1 }
    }
    // Full scan: two pages
    return command.input.ExclusiveStartKey
      ? { Items: [marshall(forecastItem(DEV, 'b', { '2027-01': 2 }))], Count: 1 }
      : { Items: [marshall(forecastItem(PROD, 'a', { '2026-12': 1 }))], Count: 1, LastEvaluatedKey: { PK: { S: 'FORECAST#111111111111' } } }
  })
  const byStatus = await request(forecastDataHandler, '/api/forecast/data?status=active')
  assert.equal(byStatus.status, 200)
  assert.equal(commands[0].KeyConditionExpression, 'GSI1PK = :gsi1pk')
  assert.equal(commands[0].ExpressionAttributeValues[':gsi1pk'].S, 'STATUS#active')

  commands.length = 0
  const all = await request(forecastDataHandler, '/api/forecast/data?limit=1000&period=2027-01')
  assert.equal(all.status, 200)
  assert.equal(commands.length, 2, 'every scan page is read')
  assert.deepEqual(all.data.data.map((item: any) => item.id), ['b'])
  assert.equal(all.data.pagination.total, 1)
})

test('forecast data for one account honours the period filter', { todo: 'BUG: forecast/data.get.ts:124-150 accountId (and status) branches ignore `period`; items for other months are returned' }, async (t) => {
  await setup(t)
  t.mock.method(DynamoDBClient.prototype, 'send', async () => ({
    Items: [marshall(forecastItem(PROD, 'a', { '2026-12': 1 })), marshall(forecastItem(PROD, 'b', { '2027-01': 2 }))],
    Count: 2
  }))
  const response = await request(forecastDataHandler, `/api/forecast/data?accountId=${PROD}&period=2027-01`)
  assert.equal(response.status, 200)
  assert.deepEqual(response.data.data.map((item: any) => item.id), ['b'])
})

test('forecast data reports DynamoDB failures as 500', async (t) => {
  await setup(t)
  t.mock.method(DynamoDBClient.prototype, 'send', async () => { throw new Error('table unavailable') })
  const response = await request(forecastDataHandler, `/api/forecast/data?accountId=${PROD}`)
  assert.equal(response.status, 500)
  assert.equal(response.data.success, false)
  assert.match(response.data.error.message, /table unavailable/)
})
