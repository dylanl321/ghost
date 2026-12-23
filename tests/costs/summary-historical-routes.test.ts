import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createApp, toPlainHandler, type EventHandler } from 'h3'
import { CostExplorerClient, GetCostAndUsageCommand, type GetCostAndUsageCommandInput } from '@aws-sdk/client-cost-explorer'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { OrganizationsClient } from '@aws-sdk/client-organizations'
import { STSClient } from '@aws-sdk/client-sts'
import { marshall } from '@aws-sdk/util-dynamodb'
import summaryHandler from '../../server/api/costs/summary.get'
import historicalHandler from '../../server/api/costs/historical.get'
import dashboardHandler from '../../server/api/costs/dashboard.get'
import v1SummaryHandler from '../../server/api/v1/costs/summary.get'
import { clearClientCache } from '../../server/lib/aws-client-factory'
import { accountCache, costCache } from '../../server/utils/cache-manager'

const auth = { isAuthenticated: true, authType: 'apikey', scopes: ['costs:read'] }
const MASTER = '999999999999'
const PROFORMA = '888888888888'

const orgAccounts = [
  { Id: '111111111111', Name: 'Production', Email: 'prod@example.test', Status: 'ACTIVE' },
  { Id: '222222222222', Name: 'Development', Email: 'dev@example.test', Status: 'ACTIVE' },
  { Id: '333333333333', Name: 'Sandbox', Email: 'sandbox@example.test', Status: 'ACTIVE' }
]
const registry = [
  { requestID: 41, awsStandardAccountID: '111111111111', awsAccountEmail: 'prod@example.test', projectName: 'Production', linesOfBusiness: 'MS', departmentNumber: 'D100' },
  { requestID: 42, awsStandardAccountID: '222222222222', awsAccountEmail: 'dev@example.test', projectName: 'Development', linesOfBusiness: 'MS', departmentNumber: 'D200' },
  { requestID: 43, awsStandardAccountID: '333333333333', awsAccountEmail: 'sandbox@example.test', projectName: 'Sandbox', linesOfBusiness: 'IT', departmentNumber: 'D300' }
]

type Responder = (input: GetCostAndUsageCommandInput, client: CostExplorerClient) => any

async function request(handler: EventHandler, path: string, authentication: unknown = auth) {
  const response = await toPlainHandler(createApp().use(handler))({
    path,
    method: 'GET',
    context: { auth: authentication }
  })
  let data: any
  try {
    data = JSON.parse(String(response.body))
  } catch {
    data = response.body
  }
  return { ...response, data }
}

async function setup(t: TestContext) {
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
    AWS_GOVCLOUD_MASTER_ACCOUNT_ID: undefined,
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
  t.mock.method(OrganizationsClient.prototype, 'send', async () => ({ Accounts: orgAccounts }))
  t.mock.method(DynamoDBClient.prototype, 'send', async () => ({ Items: registry.map(row => marshall(row)) }))
  t.mock.method(STSClient.prototype, 'send', async () => ({
    Credentials: {
      AccessKeyId: 'test-assumed-key',
      SecretAccessKey: 'test-assumed-secret',
      SessionToken: 'test-session-token',
      Expiration: new Date(Date.now() + 3_600_000)
    }
  }))
}

/** Mock Cost Explorer; records each GetCostAndUsage input. */
function mockCostExplorer(t: TestContext, responder: Responder) {
  const calls: GetCostAndUsageCommandInput[] = []
  t.mock.method(CostExplorerClient.prototype, 'send', async function (this: CostExplorerClient, command: any) {
    assert.ok(command instanceof GetCostAndUsageCommand, 'only GetCostAndUsage is expected')
    calls.push(command.input)
    return responder(command.input, this)
  })
  return calls
}

const amount = (value: number | string) => ({ Amount: String(value), Unit: 'USD' })

/** Two-page grouped response plus an authoritative ungrouped totals response. */
function pagedResponder(options: {
  periods: Array<{ Start: string; End: string }>
  groupsPage1: Array<[string, number]>
  groupsPage2: Array<[string, number]>
  totals: number[]
  metric?: string
}): Responder {
  const metric = options.metric || 'UnblendedCost'
  const metricsFor = (value: number) => ({ UnblendedCost: amount(value), [metric]: amount(value), UsageQuantity: amount(1) })
  return (input) => {
    if (!input.GroupBy) {
      return {
        ResultsByTime: options.periods.map((period, index) => ({
          TimePeriod: period,
          Total: metricsFor(options.totals[index]!),
          Groups: []
        }))
      }
    }
    const page = input.NextPageToken ? options.groupsPage2 : options.groupsPage1
    return {
      ResultsByTime: options.periods.map((period, index) => ({
        TimePeriod: period,
        Total: {},
        // Distribute groups over the first period only; later periods empty
        Groups: index === 0 ? page.map(([key, value]) => ({ Keys: [key], Metrics: metricsFor(value) })) : []
      })),
      NextPageToken: input.NextPageToken ? undefined : 'page-2'
    }
  }
}

// ---------------------------------------------------------------------------
// /api/costs/summary
// ---------------------------------------------------------------------------

test('summary rejects invalid dates, periods, account filters and proforma inputs without calling AWS', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => {
    throw new Error('validation failures must not reach AWS')
  })
  for (const query of [
    '',
    'startDate=2026-08-01',
    'endDate=2026-09-01',
    'startDate=2026-13-01&endDate=2026-14-01',
    'startDate=2026-02-30&endDate=2026-03-15',
    'startDate=08/01/2026&endDate=09/01/2026',
    'startDate=2026-09-01&endDate=2026-08-01',
    'startDate=2026-08-01&endDate=2026-08-01',
    'startDate=2025-01-01&endDate=2026-06-01',
    'startDate=2026-08-01&endDate=2026-09-01&period=lastMonth',
    'period=lastDecade',
    'startDate=2026-08-01&endDate=2026-09-01&accountIds=not-an-id',
    'startDate=2026-08-01&endDate=2026-09-01&accountIds=111111111111&departments=D100',
    'startDate=2026-08-01&endDate=2026-09-01&linesOfBusiness=X',
    'startDate=2026-08-01&endDate=2026-09-01&proforma=true&environment=govcloud',
    'startDate=2026-08-01&endDate=2026-09-01&proforma=true&proformaAccountId=123',
    'startDate=2026-08-01&endDate=2026-09-01&proforma=true&masterAccountId=abc',
    `startDate=2026-08-01&endDate=2026-09-01&proforma=true&proformaAccountId=${MASTER}&masterAccountId=${MASTER}`
  ]) {
    const response = await request(summaryHandler, `/api/costs/summary?${query}`)
    assert.equal(response.status, 400, `expected 400 for "${query}", got ${response.status}`)
    assert.equal(response.data.success, false, query)
  }
  assert.equal(calls.length, 0)
})

test('summary rejects unsupported granularity values', { todo: 'BUG: summary.get.ts passes any granularity (e.g. HOURLY/garbage) straight to Cost Explorer instead of returning 400' }, async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => ({ ResultsByTime: [] }))
  const response = await request(summaryHandler, '/api/costs/summary?startDate=2026-08-01&endDate=2026-09-01&granularity=WEEKLY&enhanced=false')
  assert.equal(response.status, 400)
  assert.equal(calls.length, 0)
})

test('summary rejects unsupported groupBy dimensions', { todo: 'BUG: summary.get.ts forwards any groupBy (e.g. BOGUS) to Cost Explorer as a DIMENSION instead of returning 400' }, async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => ({ ResultsByTime: [] }))
  const response = await request(summaryHandler, '/api/costs/summary?startDate=2026-08-01&endDate=2026-09-01&groupBy=BOGUS&enhanced=false')
  assert.equal(response.status, 400)
  assert.equal(calls.length, 0)
})

test('summary rejects an unknown environment', { todo: 'BUG: parseQueryParams (api-response.ts) casts any environment string; summary does not return 400 for environment=invalid' }, async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => ({ ResultsByTime: [] }))
  const response = await request(summaryHandler, '/api/costs/summary?startDate=2026-08-01&endDate=2026-09-01&environment=invalid&enhanced=false')
  assert.equal(response.status, 400)
  assert.equal(calls.length, 0)
})

test('summary totals equal the authoritative Cost Explorer totals across every page', async (t) => {
  await setup(t)
  const periods = [{ Start: '2026-07-01', End: '2026-08-01' }, { Start: '2026-08-01', End: '2026-09-01' }]
  const calls = mockCostExplorer(t, pagedResponder({
    periods,
    groupsPage1: [['Amazon EC2', 100.25], ['Amazon S3', 20]],
    groupsPage2: [['Amazon RDS', 30.5], ['Amazon EC2', 9.25]],
    totals: [160, 75.5]
  }))
  const response = await request(summaryHandler, '/api/costs/summary?startDate=2026-07-01&endDate=2026-09-01&groupBy=SERVICE&enhanced=false')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const data = response.data.data
  assert.equal(Number(data.total.UnblendedCost.Amount), 235.5)
  assert.equal(data.dataset.reconciliation.authoritativeTotal, 235.5)
  assert.equal(data.dataset.reconciliation.groupedTotal, 160)
  // EC2 split across pages must be summed once, not duplicated or dropped
  const july = data.resultsByTime.find((period: any) => period.TimePeriod.Start === '2026-07-01')
  const ec2 = july.Groups.find((group: any) => group.Keys[0] === 'Amazon EC2')
  assert.equal(Number(ec2.Metrics.UnblendedCost.Amount), 109.5)
  assert.equal(july.Groups.length, 3)

  // Two grouped pages + one ungrouped totals query, all for the requested window
  assert.equal(calls.length, 3)
  for (const input of calls) {
    assert.deepEqual(input.TimePeriod, { Start: '2026-07-01', End: '2026-09-01' })
    assert.equal(input.Granularity, 'MONTHLY', '>31 days auto-selects MONTHLY')
    assert.deepEqual(input.Metrics, ['UnblendedCost', 'UsageQuantity'])
    assert.equal(input.Filter, undefined, 'no account filter means organization-wide')
  }
  assert.deepEqual(calls.filter(input => input.GroupBy).map(input => input.GroupBy), [
    [{ Type: 'DIMENSION', Key: 'SERVICE' }],
    [{ Type: 'DIMENSION', Key: 'SERVICE' }]
  ])
  assert.deepEqual(calls.filter(input => input.GroupBy).map(input => input.NextPageToken), [undefined, 'page-2'])
})

test('summary groupBy=NONE sums every period on every page and sends no GroupBy', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, (input) => {
    assert.equal(input.GroupBy, undefined)
    return input.NextPageToken
      ? { ResultsByTime: [{ TimePeriod: { Start: '2026-08-03', End: '2026-08-04' }, Total: { UnblendedCost: amount(7.5), UsageQuantity: amount(2) } }] }
      : {
          ResultsByTime: [
            { TimePeriod: { Start: '2026-08-01', End: '2026-08-02' }, Total: { UnblendedCost: amount(10), UsageQuantity: amount(1) } },
            { TimePeriod: { Start: '2026-08-02', End: '2026-08-03' }, Total: { UnblendedCost: amount(12.25), UsageQuantity: amount(1) }, Estimated: true }
          ],
          NextPageToken: 'next'
        }
  })
  const response = await request(summaryHandler, '/api/costs/summary?startDate=2026-08-01&endDate=2026-08-04&groupBy=NONE')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const data = response.data.data
  assert.equal(data.summary.totalCost, 29.75)
  assert.equal(data.summary.totalUsage, 4)
  assert.equal(data.summary.totalCostFormatted, '$29.75')
  assert.deepEqual(data.timePeriods.map((period: any) => period.totalCost), [10, 12.25, 7.5])
  assert.deepEqual(data.timePeriods.map((period: any) => period.estimated), [false, true, false])
  assert.equal(data.metadata.endDate, '2026-08-04')
  assert.equal(calls.length, 2)
  assert.equal(calls[0]!.Granularity, 'DAILY', '<=31 days auto-selects DAILY')
  assert.deepEqual(calls[0]!.TimePeriod, { Start: '2026-08-01', End: '2026-08-04' })
  assert.equal(response.data.metadata.dateRange.granularity, 'DAILY')
})

test('summary honours an explicit granularity override', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => ({ ResultsByTime: [{ TimePeriod: { Start: '2026-08-01', End: '2026-08-04' }, Total: { UnblendedCost: amount(5) } }] }))
  const response = await request(summaryHandler, '/api/costs/summary?startDate=2026-08-01&endDate=2026-08-04&groupBy=NONE&granularity=MONTHLY')
  assert.equal(response.status, 200)
  assert.equal(calls[0]!.Granularity, 'MONTHLY')
})

test('summary translates account selectors into a LINKED_ACCOUNT filter', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => ({ ResultsByTime: [{ TimePeriod: { Start: '2026-08-01', End: '2026-09-01' }, Total: { UnblendedCost: amount(1), UsageQuantity: amount(0) } }] }))
  const base = '/api/costs/summary?startDate=2026-08-01&endDate=2026-09-01&groupBy=NONE&enhanced=false'
  const cases: Array<[string, string[]]> = [
    ['accountIds=111111111111', ['111111111111']],
    ['accountIds=42', ['222222222222']], // request ID resolves to commercial account
    ['accountIds=sandbox%40example.test', ['333333333333']], // email resolves
    ['linesOfBusiness=MS', ['111111111111', '222222222222']],
    ['departments=D300', ['333333333333']]
  ]
  for (const [selector, expected] of cases) {
    calls.length = 0
    // Different selectors can resolve to the same scope; isolate each case from the cache
    await costCache.clear()
    const response = await request(summaryHandler, `${base}&${selector}`)
    assert.equal(response.status, 200, `${selector}: ${JSON.stringify(response.data)}`)
    assert.equal(calls.length, 1, selector)
    const filter = calls[0]!.Filter
    assert.equal(filter?.Dimensions?.Key, 'LINKED_ACCOUNT', selector)
    assert.deepEqual([...(filter?.Dimensions?.Values || [])].sort(), expected, selector)
    assert.deepEqual(filter?.Dimensions?.MatchOptions, ['EQUALS'])
  }
})

test('summary combines an account filter with a tag filter using And', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => ({ ResultsByTime: [] }))
  const response = await request(summaryHandler, '/api/costs/summary?startDate=2026-08-01&endDate=2026-09-01&groupBy=NONE&enhanced=false&accountIds=111111111111&tagFilterKey=Project&tagFilterValues=Phoenix')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const and = calls[0]!.Filter?.And
  assert.ok(Array.isArray(and) && and.length === 2, JSON.stringify(calls[0]!.Filter))
  assert.deepEqual(and[0]!.Dimensions?.Values, ['111111111111'])
  assert.equal(and[1]!.Tags?.Key, 'Project')
  assert.ok(and[1]!.Tags?.Values?.includes('Phoenix'))
})

test('summary returns 404 for an unmatched selector and never queries organization-wide costs', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => {
    throw new Error('an unmatched selector must not fall back to org-wide costs')
  })
  for (const selector of ['departments=D999', 'linesOfBusiness=ZZ', 'accountIds=777777777777', 'accountIds=nobody%40example.test']) {
    const response = await request(summaryHandler, `/api/costs/summary?startDate=2026-08-01&endDate=2026-09-01&${selector}`)
    assert.equal(response.status, 404, selector)
  }
  assert.equal(calls.length, 0)
})

test('summary applies (or rejects) advanced account filters instead of returning organization-wide costs', { todo: 'BUG: summary.get.ts only resolves accountIds/linesOfBusiness/departments; a valid `filters=[...]` advanced selector is parsed and validated but silently ignored, so org-wide costs are returned' }, async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => ({ ResultsByTime: [] }))
  const filters = encodeURIComponent(JSON.stringify([{ key: 'departmentNumber', value: 'D300', operator: 'eq' }]))
  const response = await request(summaryHandler, `/api/costs/summary?startDate=2026-08-01&endDate=2026-09-01&groupBy=NONE&enhanced=false&filters=${filters}`)
  // Correct behavior: either scope to the matching account or reject the parameter
  assert.notEqual(response.status, 500)
  if (response.status === 200) {
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0]!.Filter?.Dimensions?.Values, ['333333333333'])
  } else {
    assert.equal(response.status, 400)
  }
})

test('summary reuses cache for identical queries but never across account scopes or tag filters', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, (input) => {
    const scope = input.Filter?.Dimensions?.Values?.join(',') ||
      input.Filter?.And?.[0]?.Dimensions?.Values?.join(',') ||
      (input.Filter?.Tags ? `tag:${input.Filter.Tags.Values?.join(',')}` : 'org')
    const value = scope === 'org' ? 1000 : scope === '111111111111' ? 100 : scope === '222222222222' ? 200 : 7
    return { ResultsByTime: [{ TimePeriod: { Start: '2026-08-01', End: '2026-09-01' }, Total: { UnblendedCost: amount(value), UsageQuantity: amount(0) } }] }
  })
  const base = '/api/costs/summary?startDate=2026-08-01&endDate=2026-09-01&groupBy=NONE'
  const total = (response: any) => response.data.data.summary.totalCost

  const first = await request(summaryHandler, base)
  assert.equal(total(first), 1000)
  assert.equal(first.data.metadata.cache.hit, false)
  const again = await request(summaryHandler, base)
  assert.equal(total(again), 1000)
  assert.equal(again.data.metadata.cache.hit, true)
  assert.equal(calls.length, 1, 'identical query must be served from cache')

  const prod = await request(summaryHandler, `${base}&accountIds=111111111111`)
  assert.equal(total(prod), 100)
  const dev = await request(summaryHandler, `${base}&accountIds=222222222222`)
  assert.equal(total(dev), 200)
  const tagged = await request(summaryHandler, `${base}&tagFilterKey=Project&tagFilterValues=Phoenix`)
  assert.equal(total(tagged), 7)
  const otherTag = await request(summaryHandler, `${base}&tagFilterKey=Project&tagFilterValues=Apollo`)
  assert.equal(otherTag.data.metadata.cache.hit, false)
  assert.equal(calls.length, 5)
  assert.notEqual(prod.data.metadata.cache.key, dev.data.metadata.cache.key)
})

test('summary does not share cache entries between environments', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, async (_input, client) => {
    const region = await client.config.region()
    const value = region.startsWith('us-gov') ? 5 : 50
    return { ResultsByTime: [{ TimePeriod: { Start: '2026-08-01', End: '2026-09-01' }, Total: { UnblendedCost: amount(value), UsageQuantity: amount(0) } }] }
  })
  const base = '/api/costs/summary?startDate=2026-08-01&endDate=2026-09-01&groupBy=NONE'
  const commercial = await request(summaryHandler, base)
  const govcloud = await request(summaryHandler, `${base}&environment=govcloud`)
  assert.equal(commercial.data.data.summary.totalCost, 50)
  assert.equal(govcloud.data.data.summary.totalCost, 5)
  assert.equal(calls.length, 2)
})

test('summary TAG: grouping aggregates tag values across pages and periods', async (t) => {
  await setup(t)
  const periods = [{ Start: '2026-07-01', End: '2026-08-01' }, { Start: '2026-08-01', End: '2026-09-01' }]
  const calls = mockCostExplorer(t, (input) => {
    if (!input.GroupBy) {
      return { ResultsByTime: periods.map(period => ({ TimePeriod: period, Total: { UnblendedCost: amount(90), UsageQuantity: amount(0) } })) }
    }
    assert.deepEqual(input.GroupBy, [{ Type: 'TAG', Key: 'Project' }])
    const groups = input.NextPageToken
      ? [{ Keys: ['Project$'], Metrics: { UnblendedCost: amount(10) } }]
      : [{ Keys: ['Project$Phoenix'], Metrics: { UnblendedCost: amount(40) } }, { Keys: ['Project$Apollo'], Metrics: { UnblendedCost: amount(40) } }]
    return {
      ResultsByTime: periods.map(period => ({ TimePeriod: period, Total: {}, Groups: groups })),
      NextPageToken: input.NextPageToken ? undefined : 'p2'
    }
  })
  const response = await request(summaryHandler, '/api/costs/summary?startDate=2026-07-01&endDate=2026-09-01&groupBy=TAG%3AProject')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const groups = Object.fromEntries(response.data.data.groups.map((group: any) => [group.groupKey, group.totalCost]))
  assert.deepEqual(groups, { 'Project$Phoenix': 80, 'Project$Apollo': 80, 'Project$': 20 })
  assert.equal(Number(response.data.data.total.UnblendedCost.Amount), 180)
  assert.equal(calls.length, 3)
})

test('summary proforma=true queries both billing domains and reports independent totals', async (t) => {
  await setup(t)
  const period = { Start: '2026-08-01', End: '2026-09-01' }
  // Replace with a domain-aware responder keyed on the STS RoleArn
  const roleCalls: string[] = []
  t.mock.method(STSClient.prototype, 'send', async (command: any) => {
    const arn = String(command.input?.RoleArn || '')
    roleCalls.push(arn)
    const id = arn.includes(PROFORMA) ? 'proforma-key' : arn.includes(MASTER) ? 'master-key' : 'other-key'
    return {
      Credentials: { AccessKeyId: id, SecretAccessKey: 's', SessionToken: 't', Expiration: new Date(Date.now() + 3_600_000) }
    }
  })
  t.mock.method(CostExplorerClient.prototype, 'send', async function (this: CostExplorerClient, command: any) {
    const credentials = await this.config.credentials()
    const isProforma = credentials.accessKeyId === 'proforma-key'
    assert.deepEqual(command.input.TimePeriod, period)
    return { ResultsByTime: [{ TimePeriod: period, Total: { UnblendedCost: amount(isProforma ? 80 : 100), UsageQuantity: amount(0) } }] }
  })
  const response = await request(summaryHandler, '/api/costs/summary?startDate=2026-08-01&endDate=2026-09-01&groupBy=NONE&proforma=true&enhanced=false')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const data = response.data.data
  assert.equal(Number(data.billable.total.UnblendedCost.Amount), 100)
  assert.equal(Number(data.proforma.total.UnblendedCost.Amount), 80)
  assert.deepEqual(data.comparison.totals, { billable: 100, proforma: 80, difference: -20, percentChange: -20 })
  assert.equal(data.datasets.billable.accountId, MASTER)
  assert.equal(data.datasets.proforma.accountId, PROFORMA)
  assert.equal(response.data.metadata.dataSource.type, 'proforma')
  assert.ok(roleCalls.some(arn => arn.includes(PROFORMA)), `proforma role must be assumed: ${roleCalls}`)
  assert.ok(roleCalls.some(arn => arn.includes(MASTER)), `master role must be assumed: ${roleCalls}`)
})

test('summary pins relative periods to the exclusive-end window', async (t) => {
  await setup(t)
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T18:00:00Z') })
  const calls = mockCostExplorer(t, () => ({ ResultsByTime: [] }))
  const cases: Array<[string, { Start: string; End: string }]> = [
    ['lastMonth', { Start: '2026-11-01', End: '2026-12-01' }],
    ['thisMonth', { Start: '2026-12-01', End: '2026-12-15' }],
    ['last7days', { Start: '2026-12-08', End: '2026-12-15' }],
    ['lastQuarter', { Start: '2026-07-01', End: '2026-10-01' }]
  ]
  for (const [period, expected] of cases) {
    calls.length = 0
    const response = await request(summaryHandler, `/api/costs/summary?period=${period}&groupBy=NONE&enhanced=false`)
    assert.equal(response.status, 200, period)
    assert.deepEqual(calls[0]!.TimePeriod, expected, period)
    assert.equal(response.data.metadata.dateRange.isRelativePeriod, true)
  }
})

test('summary returns an empty dataset on the first day of the month without calling AWS', async (t) => {
  await setup(t)
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-01T12:00:00Z') })
  const calls = mockCostExplorer(t, () => {
    throw new Error('empty period must not reach AWS')
  })
  const response = await request(summaryHandler, '/api/costs/summary?period=thisMonth&groupBy=NONE')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.data.summary.totalCost, 0)
  assert.equal(response.data.metadata.dateRange.empty, true)
  assert.equal(calls.length, 0)
})

// ---------------------------------------------------------------------------
// /api/v1/costs/summary
// ---------------------------------------------------------------------------

test('v1 summary enforces authentication and costs:read scope before calling providers', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => {
    throw new Error('unauthorized requests must not reach AWS')
  })
  const path = '/api/v1/costs/summary?startDate=2026-08-01&endDate=2026-09-01'
  assert.equal((await request(v1SummaryHandler, path, null)).status, 401)
  assert.equal((await request(v1SummaryHandler, path, { isAuthenticated: false })).status, 401)
  assert.equal((await request(v1SummaryHandler, path, { ...auth, scopes: ['accounts:read'] })).status, 403)
  assert.equal(calls.length, 0)
})

test('v1 summary returns the legacy payload and maps integration account selectors', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => ({
    ResultsByTime: [{ TimePeriod: { Start: '2026-08-01', End: '2026-09-01' }, Total: { UnblendedCost: amount(42), UsageQuantity: amount(0) } }]
  }))
  const response = await request(v1SummaryHandler, '/api/v1/costs/summary?startDate=2026-08-01&endDate=2026-09-01&groupBy=NONE&ownedBy=dev%40example.test')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.data.summary.totalCost, 42)
  assert.deepEqual(calls[0]!.Filter?.Dimensions?.Values, ['222222222222'])
  const bad = await request(v1SummaryHandler, '/api/v1/costs/summary?startDate=2026-09-01&endDate=2026-08-01')
  assert.equal(bad.status, 400)
})

// ---------------------------------------------------------------------------
// /api/costs/historical
// ---------------------------------------------------------------------------

test('historical rejects missing/invalid period, granularity, metric and proforma inputs', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => {
    throw new Error('validation failures must not reach AWS')
  })
  for (const query of [
    '',
    'startDate=2026-08-01&endDate=2026-09-01',
    'period=lastDecade',
    'period=lastMonth&granularity=HOURLY',
    'period=lastMonth&metric=BlendedCost',
    'period=lastMonth&proforma=true&environment=govcloud',
    'period=lastMonth&proforma=true&proformaAccountId=12',
    `period=lastMonth&proforma=true&proformaAccountId=${MASTER}&masterAccountId=${MASTER}`,
    'period=lastMonth&accountIds=bad-id',
    'period=lastMonth&linesOfBusiness=MS&departments=D100'
  ]) {
    const response = await request(historicalHandler, `/api/costs/historical?${query}`)
    assert.equal(response.status, 400, `expected 400 for "${query}", got ${response.status}`)
  }
  assert.equal(calls.length, 0)
})

test('historical rejects explicit dates combined with a period', { todo: 'BUG: historical.get.ts silently ignores startDate/endDate when period is present (summary returns 400 for the same input)' }, async (t) => {
  await setup(t)
  mockCostExplorer(t, () => ({ ResultsByTime: [{ TimePeriod: { Start: '2026-11-01', End: '2026-12-01' }, Total: { UnblendedCost: amount(1) } }] }))
  const response = await request(historicalHandler, '/api/costs/historical?period=lastMonth&startDate=2026-01-01&endDate=2026-02-01')
  assert.equal(response.status, 400)
})

test('historical totals use authoritative period totals across pages and count distinct accounts', async (t) => {
  await setup(t)
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T12:00:00Z') })
  const period = { Start: '2026-11-01', End: '2026-12-01' }
  const calls = mockCostExplorer(t, pagedResponder({
    periods: [period],
    groupsPage1: [['111111111111', 60], ['222222222222', 25]],
    groupsPage2: [['333333333333', 10], ['111111111111', 5]],
    totals: [104.5] // authoritative total includes un-grouped charges
  }))
  const response = await request(historicalHandler, '/api/costs/historical?period=lastMonth')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const data = response.data.data
  assert.equal(data.totalCost, 104.5)
  assert.equal(data.totalCostFormatted, '$104.50')
  assert.equal(data.accountCount, 3)
  assert.equal(data.averageCostPerAccount, 104.5 / 3)
  assert.deepEqual(data.monthlyBreakdown.map((month: any) => [month.month, month.cost]), [['2026-11', 104.5]])
  const breakdown = Object.fromEntries(data.monthlyBreakdown[0].accountBreakdown.map((row: any) => [row.accountId, row.cost]))
  assert.deepEqual(breakdown, { '111111111111': 65, '222222222222': 25, '333333333333': 10 })
  assert.deepEqual(data.dateRange, { start: '2026-11-01', end: '2026-12-01' })
  assert.equal(calls.length, 3)
  for (const input of calls) {
    assert.deepEqual(input.TimePeriod, period)
    assert.equal(input.Granularity, 'MONTHLY')
    assert.deepEqual(input.Metrics, ['UnblendedCost'])
  }
  assert.deepEqual(calls.find(input => input.GroupBy)!.GroupBy, [{ Type: 'DIMENSION', Key: 'LINKED_ACCOUNT' }])
  assert.equal(response.data.metadata.mode, 'billable')
})

test('historical supports NetUnblendedCost and DAILY granularity', async (t) => {
  await setup(t)
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T12:00:00Z') })
  const calls = mockCostExplorer(t, (input) => ({
    ResultsByTime: [
      { TimePeriod: { Start: '2026-12-08', End: '2026-12-09' }, Total: { UnblendedCost: amount(10), NetUnblendedCost: amount(8) }, Groups: input.GroupBy ? [{ Keys: ['111111111111'], Metrics: { UnblendedCost: amount(10), NetUnblendedCost: amount(8) } }] : [] },
      { TimePeriod: { Start: '2026-12-09', End: '2026-12-10' }, Total: { UnblendedCost: amount(20), NetUnblendedCost: amount(15) }, Groups: [] }
    ]
  }))
  const response = await request(historicalHandler, '/api/costs/historical?period=last7days&metric=NetUnblendedCost&granularity=daily')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.data.costMetric, 'NetUnblendedCost')
  assert.equal(response.data.data.totalCost, 23)
  assert.deepEqual(response.data.data.monthlyBreakdown.map((month: any) => [month.month, month.cost]), [['2026-12', 23]])
  assert.deepEqual(calls[0]!.TimePeriod, { Start: '2026-12-08', End: '2026-12-15' })
  assert.equal(calls[0]!.Granularity, 'DAILY')
  assert.deepEqual(calls[0]!.Metrics, ['UnblendedCost', 'NetUnblendedCost'])
})

test('historical last24months splits into two contiguous <=12 month queries and merges them', async (t) => {
  await setup(t)
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T12:00:00Z') })
  const calls = mockCostExplorer(t, (input) => {
    const start = input.TimePeriod!.Start!
    const value = start === '2024-12-01' ? 1000 : 2000
    return {
      ResultsByTime: [{
        TimePeriod: { Start: start, End: start.slice(0, 8) === '2024-12-' ? '2025-01-01' : '2026-01-01' },
        Total: { UnblendedCost: amount(value) },
        Groups: input.GroupBy ? [{ Keys: [start === '2024-12-01' ? '111111111111' : '222222222222'], Metrics: { UnblendedCost: amount(value) } }] : []
      }]
    }
  })
  const response = await request(historicalHandler, '/api/costs/historical?period=last24months')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const windows = [...new Set(calls.map(input => `${input.TimePeriod!.Start}..${input.TimePeriod!.End}`))].sort()
  assert.deepEqual(windows, ['2024-12-01..2025-12-01', '2025-12-01..2026-12-01'])
  assert.equal(response.data.data.totalCost, 3000)
  assert.equal(response.data.data.accountCount, 2)
  assert.deepEqual(response.data.data.dateRange, { start: '2024-12-01', end: '2026-12-01' })
})

test('historical scopes by account selector, 404s on no match, and keys cache by scope', async (t) => {
  await setup(t)
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T12:00:00Z') })
  const calls = mockCostExplorer(t, (input) => {
    const ids = input.Filter?.Dimensions?.Values || []
    const value = ids.length === 0 ? 500 : ids.length * 10
    return { ResultsByTime: [{ TimePeriod: { Start: '2026-11-01', End: '2026-12-01' }, Total: { UnblendedCost: amount(value) }, Groups: [] }] }
  })
  const org = await request(historicalHandler, '/api/costs/historical?period=lastMonth')
  const orgAgain = await request(historicalHandler, '/api/costs/historical?period=lastMonth')
  assert.equal(org.data.data.totalCost, 500)
  assert.equal(orgAgain.data.metadata.cache.hit, true)
  const callsAfterOrg = calls.length
  assert.equal(callsAfterOrg, 2, 'grouped + totals query once; second request is cached')

  const lob = await request(historicalHandler, '/api/costs/historical?period=lastMonth&linesOfBusiness=MS')
  assert.equal(lob.status, 200)
  assert.equal(lob.data.data.totalCost, 20)
  assert.equal(lob.data.metadata.cache.hit, false)
  assert.deepEqual([...(calls.at(-1)!.Filter?.Dimensions?.Values || [])].sort(), ['111111111111', '222222222222'])

  const before = calls.length
  const none = await request(historicalHandler, '/api/costs/historical?period=lastMonth&departments=NOPE')
  assert.equal(none.status, 404)
  assert.equal(calls.length, before, 'unmatched selector must not query org-wide costs')
})

test('historical proforma returns billable and proforma datasets', async (t) => {
  await setup(t)
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T12:00:00Z') })
  t.mock.method(STSClient.prototype, 'send', async (command: any) => {
    const arn = String(command.input?.RoleArn || '')
    const id = arn.includes(PROFORMA) ? 'proforma-key' : 'master-key'
    return { Credentials: { AccessKeyId: id, SecretAccessKey: 's', SessionToken: 't', Expiration: new Date(Date.now() + 3_600_000) } }
  })
  const period = { Start: '2026-11-01', End: '2026-12-01' }
  t.mock.method(CostExplorerClient.prototype, 'send', async function (this: CostExplorerClient, command: any) {
    const credentials = await this.config.credentials()
    const value = credentials.accessKeyId === 'proforma-key' ? 70 : 90
    return {
      ResultsByTime: [{
        TimePeriod: period,
        Total: { UnblendedCost: amount(value) },
        Groups: command.input.GroupBy ? [{ Keys: ['111111111111'], Metrics: { UnblendedCost: amount(value) } }] : []
      }]
    }
  })
  const response = await request(historicalHandler, '/api/costs/historical?period=lastMonth&proforma=true')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.data.billable.totalCost, 90)
  assert.equal(response.data.data.proforma.totalCost, 70)
  assert.equal(response.data.metadata.mode, 'proforma')
})

// ---------------------------------------------------------------------------
// /api/costs/dashboard
// ---------------------------------------------------------------------------

test('dashboard rejects invalid dates, filters and proforma outside commercial', async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => {
    throw new Error('validation failures must not reach AWS')
  })
  for (const query of [
    '',
    'startDate=2026-09-01&endDate=2026-08-01',
    'startDate=2026-8-1&endDate=2026-09-01',
    'startDate=2026-08-01&endDate=2026-09-01&period=lastMonth',
    'startDate=2026-08-01&endDate=2026-09-01&mode=proforma&environment=govcloud',
    'startDate=2026-08-01&endDate=2026-09-01&accountIds=xyz'
  ]) {
    const response = await request(dashboardHandler, `/api/costs/dashboard?${query}`)
    assert.equal(response.status, 400, `expected 400 for "${query}", got ${response.status}`)
  }
  assert.equal(calls.length, 0)
})

test('dashboard rejects an unknown environment', { todo: 'BUG: dashboard.get.ts casts query.environment without validation; environment=invalid is not a 400' }, async (t) => {
  await setup(t)
  const calls = mockCostExplorer(t, () => ({ ResultsByTime: [] }))
  const response = await request(dashboardHandler, '/api/costs/dashboard?startDate=2026-08-01&endDate=2026-09-01&environment=invalid')
  assert.equal(response.status, 400)
  assert.equal(calls.length, 0)
})

test('dashboard actual spend is the authoritative total; accounts and services aggregate every page', async (t) => {
  await setup(t)
  const period = { Start: '2026-08-01', End: '2026-09-01' }
  const calls = mockCostExplorer(t, (input) => {
    assert.deepEqual(input.TimePeriod, period)
    assert.equal(input.Granularity, 'MONTHLY')
    assert.deepEqual(input.Metrics, ['UnblendedCost'])
    if (!input.GroupBy) return { ResultsByTime: [{ TimePeriod: period, Total: { UnblendedCost: amount(130) } }] }
    const key = input.GroupBy[0]!.Key
    const groups = key === 'LINKED_ACCOUNT'
      ? (input.NextPageToken ? [['222222222222', 30]] : [['111111111111', 90]])
      : (input.NextPageToken ? [['Amazon S3', 20], ['Amazon EC2', 15]] : [['Amazon EC2', 85]])
    return {
      ResultsByTime: [{ TimePeriod: period, Total: {}, Groups: groups.map(([k, v]) => ({ Keys: [k], Metrics: { UnblendedCost: amount(v!) } })) }],
      NextPageToken: input.NextPageToken ? undefined : 'p2'
    }
  })
  const response = await request(dashboardHandler, '/api/costs/dashboard?startDate=2026-08-01&endDate=2026-09-01')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const data = response.data.data
  assert.equal(data.mode, 'billable')
  assert.equal(data.budget.actualSpend, 130)
  assert.equal(data.comparisons.currentMtd, 130)
  assert.equal(data.comparisons.previousMonthMtd, null)
  assert.deepEqual(data.accounts.map((account: any) => [account.accountId, account.accountName, account.actualSpend]), [
    ['111111111111', 'Production', 90],
    ['222222222222', 'Development', 30]
  ])
  assert.deepEqual(data.services, [{ service: 'Amazon EC2', cost: 100 }, { service: 'Amazon S3', cost: 20 }])
  assert.equal(data.actuals.reconciliation.authoritativeTotal, 130)
  assert.equal(data.actuals.reconciliation.groupedTotal, 120)
  assert.equal(data.actuals.reconciliation.reconciled, false)
  // 2 grouped queries x 2 pages + 2 totals queries
  assert.equal(calls.length, 6)
  assert.ok(calls.every(input => input.Filter === undefined))
})

test('dashboard scopes by selector, lists selected zero-spend accounts, and 404s on no match', async (t) => {
  await setup(t)
  const period = { Start: '2026-08-01', End: '2026-09-01' }
  const calls = mockCostExplorer(t, (input) => {
    assert.deepEqual(input.Filter?.Dimensions?.Values, ['111111111111', '222222222222'])
    if (!input.GroupBy) return { ResultsByTime: [{ TimePeriod: period, Total: { UnblendedCost: amount(40) } }] }
    return {
      ResultsByTime: [{
        TimePeriod: period,
        Total: {},
        Groups: input.GroupBy[0]!.Key === 'LINKED_ACCOUNT'
          ? [{ Keys: ['111111111111'], Metrics: { UnblendedCost: amount(40) } }]
          : [{ Keys: ['Amazon EC2'], Metrics: { UnblendedCost: amount(40) } }]
      }]
    }
  })
  const response = await request(dashboardHandler, '/api/costs/dashboard?startDate=2026-08-01&endDate=2026-09-01&linesOfBusiness=MS')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.deepEqual(response.data.data.accounts.map((account: any) => [account.accountId, account.actualSpend]), [
    ['111111111111', 40],
    ['222222222222', 0]
  ])
  assert.equal(calls.length, 4)

  const before = calls.length
  const none = await request(dashboardHandler, '/api/costs/dashboard?startDate=2026-08-01&endDate=2026-09-01&departments=D999')
  assert.equal(none.status, 404)
  assert.equal(calls.length, before)
})

test('dashboard reuses cache for identical queries but not across account scopes', async (t) => {
  await setup(t)
  const period = { Start: '2026-08-01', End: '2026-09-01' }
  const calls = mockCostExplorer(t, (input) => {
    const scope = input.Filter?.Dimensions?.Values?.join(',') || 'org'
    const value = scope === 'org' ? 300 : 30
    return { ResultsByTime: [{ TimePeriod: period, Total: { UnblendedCost: amount(value) }, Groups: [] }] }
  })
  const base = '/api/costs/dashboard?startDate=2026-08-01&endDate=2026-09-01'
  assert.equal((await request(dashboardHandler, base)).data.data.budget.actualSpend, 300)
  const callsAfterFirst = calls.length
  assert.equal((await request(dashboardHandler, base)).data.data.budget.actualSpend, 300)
  assert.equal(calls.length, callsAfterFirst, 'identical query must be cached')
  assert.equal((await request(dashboardHandler, `${base}&accountIds=111111111111`)).data.data.budget.actualSpend, 30)
  assert.ok(calls.length > callsAfterFirst)
})

test('dashboard does not share cache between commercial and GovCloud', { todo: 'BUG: dashboard.get.ts cacheKey omits `environment`, so a GovCloud request for the same dates/scope is served commercial totals from cache' }, async (t) => {
  await setup(t)
  const period = { Start: '2026-08-01', End: '2026-09-01' }
  mockCostExplorer(t, async (_input, client) => {
    const region = await client.config.region()
    const value = region.startsWith('us-gov') ? 5 : 500
    return { ResultsByTime: [{ TimePeriod: period, Total: { UnblendedCost: amount(value) }, Groups: [] }] }
  })
  const base = '/api/costs/dashboard?startDate=2026-08-01&endDate=2026-09-01'
  const commercial = await request(dashboardHandler, base)
  const govcloud = await request(dashboardHandler, `${base}&environment=govcloud`)
  assert.equal(commercial.data.data.budget.actualSpend, 500)
  assert.equal(govcloud.data.data.budget.actualSpend, 5)
})

test('dashboard does not reuse an explicit-date entry for period=thisMonth comparisons', { todo: 'BUG: dashboard.get.ts cacheKey omits query.period; period=thisMonth (which adds previous-month comparisons and full-month budgets) is served the cached explicit-date response with previousMonthMtd=null' }, async (t) => {
  await setup(t)
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T12:00:00Z') })
  mockCostExplorer(t, (input) => ({
    ResultsByTime: [{ TimePeriod: input.TimePeriod, Total: { UnblendedCost: amount(input.TimePeriod!.Start === '2026-12-01' ? 100 : 80) }, Groups: [] }]
  }))
  const explicit = await request(dashboardHandler, '/api/costs/dashboard?startDate=2026-12-01&endDate=2026-12-15')
  assert.equal(explicit.data.data.comparisons.previousMonthMtd, null)
  const relative = await request(dashboardHandler, '/api/costs/dashboard?period=thisMonth')
  assert.equal(relative.data.data.comparisons.previousMonthMtd, 80)
})
