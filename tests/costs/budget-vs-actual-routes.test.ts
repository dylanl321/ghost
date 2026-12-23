/**
 * Route-level tests for the Budget vs Actual report and its Excel export.
 *
 * Handlers run through h3 exactly as Nitro mounts them; only the AWS SDK
 * `send` methods are replaced. Cost Explorer calls are told apart by the
 * account whose (fake) assumed-role credentials signed them, so the master
 * (billable), proforma (Billing Conductor) and Enterprise Support queries can
 * each return their own figures.
 */
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createApp, toPlainHandler, type EventHandler } from 'h3'
import ExcelJS from 'exceljs'
import { BillingClient } from '@aws-sdk/client-billing'
import { CostExplorerClient, GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer'
import { DynamoDBClient, GetItemCommand, ScanCommand } from '@aws-sdk/client-dynamodb'
import { OrganizationsClient } from '@aws-sdk/client-organizations'
import { STSClient } from '@aws-sdk/client-sts'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import budgetVsActualHandler from '../../server/api/costs/budget-vs-actual.get'
import budgetVsActualExportHandler from '../../server/api/costs/budget-vs-actual-export.get'
import { __setAssumeRoleForTests, clearClientCache } from '../../server/lib/aws-client-factory'
import { clearConfigCache } from '../../server/lib/dynamodb-config'
import { accountCache, costCache } from '../../server/utils/cache-manager'

const PAYER = '205950196477'
const PROFORMA = '253821132832'
const ACCOUNTS_TABLE = 'test-bva-accounts'
const PLAN_TABLE = 'test-bva-plan-values'
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

const financeUser = { id: 'bva-finance-user', email: 'finance.user@example.test', groups: ['AWS-Finance-Team'] }
const financeAuth = { isAuthenticated: true, authType: 'oidc', user: financeUser }
const apiKeyAuth = { isAuthenticated: true, authType: 'apikey', scopes: ['costs:read'] }

// ── Fixtures ────────────────────────────────────────────────────────────────

const pep2026 = JSON.stringify({
  Jan: 1000, Feb: 1100, Mar: 1200, Apr: 1300, May: 1400, Jun: 1500,
  Jul: 1600, Aug: 1700, Sep: 1800, Oct: 1900, Nov: 2000, Dec: 2100
})

const registry = [
  // DT509: has PEP monthly budgets → plan comes from PEP, only for months with actuals
  { requestID: 1, awsStandardAccountID: '111111111111', projectName: 'Software Engineering Solutions', pepDepartment: 'DT509', pepBudget2026Monthly: pep2026 },
  // DT509: no PEP → plan falls back to the proforma figure
  { requestID: 2, awsStandardAccountID: '222222222222', projectName: 'GDMS ITS SOC Prod', pepDepartment: 'DT509' },
  // DT509 (lower-case / padded department is normalised) → own category row
  { requestID: 3, awsStandardAccountID: '333333333333', projectName: 'Payments Sandbox', pepDepartment: ' dt509 ' },
  // DT328
  { requestID: 4, awsStandardAccountID: '444444444444', projectName: 'Radar', pepDepartment: 'DT328' },
  // Department outside the report scope
  { requestID: 5, awsStandardAccountID: '555555555555', projectName: 'Elsewhere', pepDepartment: 'XX100' },
  // DT509 account with no Cost Explorer data at all → must not produce a row
  { requestID: 6, awsStandardAccountID: '666666666666', projectName: 'Idle Account', pepDepartment: 'DT509' },
  // LAS-APNT-CLD is excluded from the report even if registered to a department
  { requestID: 7, awsStandardAccountID: '767397758347', projectName: 'LAS-APNT-CLD', pepDepartment: 'DT509' },
  // DE158 named category
  { requestID: 8, awsStandardAccountID: '777777777777', projectName: 'External Access VPC', pepDepartment: 'DE158' },
  // Proforma management account: always DE158, pending PEP → $0 plan
  { requestID: 9, awsStandardAccountID: PROFORMA, projectName: 'GDMS Account Monitoring', pepDepartment: 'DT328' },
  // Payer is never an account row
  { requestID: 10, awsStandardAccountID: PAYER, projectName: 'GDMS Cloud', pepDepartment: 'DE158' }
]

/** Invoice-month key (CE End month) → CE TimePeriod.Start of the usage month. */
function usageStart(invoiceKey: string): string {
  const date = new Date(`${invoiceKey}T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() - 1)
  return date.toISOString().slice(0, 10)
}

type ByInvoiceMonth = Record<string, Record<string, number>>

// Proforma (Billing Conductor) per-account figures, keyed by invoice month.
const proforma2026: ByInvoiceMonth = {
  '2026-01-01': { '111111111111': 900, '222222222222': 200, '444444444444': 400, '555555555555': 9999, [PAYER]: 5000, '767397758347': 777 },
  '2026-02-01': { '111111111111': 1150, '222222222222': 300 },
  '2026-04-01': { '111111111111': 1250 },
  '2026-05-01': { '333333333333': 50 },
  // June usage invoices in July: after the YTD cap, but part of the full-year monthly series
  '2026-07-01': { '111111111111': 700 }
}

interface CostFixture {
  proforma: ByInvoiceMonth
  /** Billable (payer org) per-account figures; deliberately different from proforma. */
  billable?: ByInvoiceMonth
  /** Override for authoritative totals of the master (billable) account. */
  billableTotals?: Record<string, number>
  /** Override for authoritative totals of the proforma account. */
  proformaTotals?: Record<string, number>
  enterpriseSupport?: Record<string, number>
}

function monthsBetween(start: string, end: string): string[] {
  const out: string[] = []
  const cursor = new Date(`${start}T00:00:00Z`)
  while (cursor.toISOString().slice(0, 10) < end) {
    out.push(cursor.toISOString().slice(0, 10))
    cursor.setUTCMonth(cursor.getUTCMonth() + 1)
  }
  return out
}

function nextMonth(start: string): string {
  const date = new Date(`${start}T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + 1)
  return date.toISOString().slice(0, 10)
}

const money = (amount: number) => ({ UnblendedCost: { Amount: String(amount), Unit: 'USD' } })

interface CeCall { account: string, input: any }

function mockCostExplorer(t: TestContext, fixture: CostFixture) {
  const calls: CeCall[] = []
  const byStart = (data: ByInvoiceMonth | undefined) => {
    const out: ByInvoiceMonth = {}
    for (const [key, groups] of Object.entries(data || {})) out[usageStart(key)] = groups
    return out
  }
  const totalsByStart = (data: Record<string, number> | undefined) => {
    const out: Record<string, number> = {}
    for (const [key, value] of Object.entries(data || {})) out[usageStart(key)] = value
    return out
  }
  const proforma = byStart(fixture.proforma)
  const billable = byStart(fixture.billable)
  const billableTotals = totalsByStart(fixture.billableTotals)
  const proformaTotals = totalsByStart(fixture.proformaTotals)
  const enterprise = totalsByStart(fixture.enterpriseSupport)

  t.mock.method(CostExplorerClient.prototype, 'send', async function (this: CostExplorerClient, command: any) {
    assert.ok(command instanceof GetCostAndUsageCommand, 'only GetCostAndUsage is expected')
    const credentials = await (this.config.credentials as () => Promise<{ accessKeyId: string }>)()
    const account = credentials.accessKeyId.replace(/^assumed-/, '')
    const input = command.input
    calls.push({ account, input })
    const starts = monthsBetween(input.TimePeriod.Start, input.TimePeriod.End)
    const groupKey = input.GroupBy?.[0]?.Key
    const isEnterprise = input.Filter?.Dimensions?.Key === 'SERVICE'

    const ResultsByTime = starts.map(start => {
      const TimePeriod = { Start: start, End: nextMonth(start) }
      if (isEnterprise) {
        assert.equal(account, PAYER, 'Enterprise Support comes from the payer')
        const amount = enterprise[start] ?? 0
        return groupKey === 'SERVICE'
          ? { TimePeriod, Total: {}, Groups: amount ? [{ Keys: ['AWS Support (Enterprise)'], Metrics: money(amount) }] : [] }
          : { TimePeriod, Total: money(amount) }
      }
      const source = account === PROFORMA ? proforma : account === PAYER ? billable : null
      assert.ok(source, `unexpected Cost Explorer account ${account}`)
      const groups = source[start] || {}
      if (groupKey === 'LINKED_ACCOUNT') {
        return {
          TimePeriod,
          Total: {},
          Groups: Object.entries(groups).map(([id, amount]) => ({ Keys: [id], Metrics: money(amount) }))
        }
      }
      assert.equal(groupKey, undefined)
      const override = account === PROFORMA ? proformaTotals[start] : billableTotals[start]
      const sum = Object.values(groups).reduce((total, value) => total + value, 0)
      return { TimePeriod, Total: money(override ?? sum) }
    })
    return { ResultsByTime }
  })
  return calls
}

function mockDynamo(t: TestContext, planItems: Record<string, Record<string, any>> = {}) {
  const calls: any[] = []
  t.mock.method(DynamoDBClient.prototype, 'send', async (command: any) => {
    calls.push(command)
    if (command instanceof ScanCommand) {
      assert.equal(command.input.TableName, ACCOUNTS_TABLE)
      return { Items: registry.map(item => marshall(item)) }
    }
    if (command instanceof GetItemCommand) {
      assert.equal(command.input.TableName, PLAN_TABLE)
      const { pk } = unmarshall(command.input.Key!)
      return planItems[pk] ? { Item: marshall(planItems[pk]) } : {}
    }
    throw new Error(`Unexpected DynamoDB command ${command?.constructor?.name}`)
  })
  return calls
}

async function setup(t: TestContext, now: string) {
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
    AWS_GOVCLOUD_ORGANIZATIONS_ACCOUNT_ID: undefined,
    AWS_DEPLOYMENT_ACCOUNT_ID: undefined,
    AWS_MASTER_ACCOUNT_ID: PAYER,
    AWS_PROFORMA_ACCOUNT_ID: PROFORMA,
    PROFORMA_ACCOUNT_ID: undefined,
    AWS_ACCOUNTS_TABLE_NAME: ACCOUNTS_TABLE,
    FINANCIAL_PLAN_OVERRIDES_TABLE: PLAN_TABLE,
    DYNAMODB_CONFIG: '{}',
    ADMIN_BYPASS: undefined
  }
  const saved = Object.keys(overrides).map(name => [name, process.env[name]] as const)
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = value
  }
  __setAssumeRoleForTests(async (accountId) => ({
    accessKeyId: `assumed-${accountId}`,
    secretAccessKey: 'assumed-secret',
    sessionToken: 'assumed-token',
    expiration: new Date(Date.now() + 3_600_000)
  }))
  clearClientCache()
  clearConfigCache()
  await costCache.clear()
  await accountCache.clear()
  t.after(async () => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
    __setAssumeRoleForTests()
    clearClientCache()
    clearConfigCache()
    await costCache.clear()
    await accountCache.clear()
  })
  t.mock.method(OrganizationsClient.prototype, 'send', async () => ({ Accounts: [] }))
  t.mock.method(STSClient.prototype, 'send', async () => {
    throw new Error('STS must not be called: assume-role is stubbed')
  })
  // DevOrg billing-view lookup: unavailable → module falls back to manual charges
  t.mock.method(BillingClient.prototype, 'send', async () => {
    throw new Error('billing:ListBillingViews denied (test)')
  })
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) })
  // Graph group lookup for the OIDC user is served from cache (seeded under the
  // pinned clock so its TTL holds): no network.
  await accountCache.set(`entra:usergroups:${financeUser.id}`, [])
}

async function request(handler: EventHandler, path: string, auth: unknown = financeAuth) {
  const response = await toPlainHandler(createApp().use(handler))({
    path,
    method: 'GET',
    headers: {},
    context: { auth }
  })
  return response
}

async function requestJson(handler: EventHandler, path: string, auth: unknown = financeAuth) {
  const response = await request(handler, path, auth)
  return { ...response, data: JSON.parse(String(response.body)) }
}

const months2026 = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}-01`)
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

// ── Authorization & validation ─────────────────────────────────────────────

test('budget-vs-actual requires the costs.budget_vs_actual permission before touching AWS', async (t) => {
  await setup(t, '2026-06-15T12:00:00Z')
  const ce = mockCostExplorer(t, { proforma: proforma2026 })
  mockDynamo(t)
  // Without a session user the permission set is empty (the auth middleware
  // answers 401 before the handler in production; the handler itself returns 403).
  assert.equal((await requestJson(budgetVsActualHandler, '/api/costs/budget-vs-actual', null)).status, 403)
  assert.equal((await requestJson(budgetVsActualHandler, '/api/costs/budget-vs-actual', { isAuthenticated: false })).status, 403)
  // API keys carry scopes, not roles → no costs.budget_vs_actual permission
  const apiKey = await requestJson(budgetVsActualHandler, '/api/costs/budget-vs-actual', apiKeyAuth)
  assert.equal(apiKey.status, 403)
  assert.equal(ce.length, 0, 'no Cost Explorer call before authorization')
})

test('budget-vs-actual rejects departments outside the fixed Finance scope', async (t) => {
  await setup(t, '2026-06-15T12:00:00Z')
  const ce = mockCostExplorer(t, { proforma: proforma2026 })
  mockDynamo(t)
  for (const department of ['XX100', 'DT5090', 'DE158,DT509', 'ALL']) {
    const response = await requestJson(budgetVsActualHandler, `/api/costs/budget-vs-actual?department=${encodeURIComponent(department)}`)
    assert.equal(response.status, 400, department)
    assert.equal(response.data.success, false)
    assert.match(response.data.error.message, /DE158, DT509, DT328/)
  }
  assert.equal(ce.length, 0)
})

test('budget-vs-actual rejects a malformed year instead of silently using the current year', {
  todo: 'BUG: server/api/costs/budget-vs-actual.get.ts:45 uses parseInt(year) || currentYear, so year=abc / year=0 return the current year and year=2025abc returns 2025 with HTTP 200'
}, async (t) => {
  await setup(t, '2026-06-15T12:00:00Z')
  mockCostExplorer(t, { proforma: proforma2026 })
  mockDynamo(t)
  for (const year of ['abc', '0', '2025abc', '-1']) {
    const response = await requestJson(budgetVsActualHandler, `/api/costs/budget-vs-actual?department=DT509&year=${year}`)
    assert.equal(response.status, 400, `year=${year}`)
  }
})

test('budget-vs-actual rejects an unknown environment', {
  todo: 'BUG: server/api/costs/budget-vs-actual.get.ts:46 casts any environment string; environment=bogus returns 200 and echoes environment:"bogus"'
}, async (t) => {
  await setup(t, '2026-06-15T12:00:00Z')
  mockCostExplorer(t, { proforma: proforma2026 })
  mockDynamo(t)
  const response = await requestJson(budgetVsActualHandler, '/api/costs/budget-vs-actual?department=DT509&environment=bogus')
  assert.equal(response.status, 400)
})

// ── Math ────────────────────────────────────────────────────────────────────

test('budget-vs-actual DT509: monthly actuals, PEP and proforma budgets, YTD categories and totals reconcile', async (t) => {
  await setup(t, '2026-06-15T12:00:00Z')
  const ce = mockCostExplorer(t, {
    proforma: proforma2026,
    // Billable figures are 10x proforma: actuals must NOT come from here
    billable: Object.fromEntries(Object.entries(proforma2026).map(([m, g]) => [m, Object.fromEntries(Object.entries(g).map(([id, v]) => [id, v * 10]))]))
  })
  mockDynamo(t)

  const response = await requestJson(budgetVsActualHandler, '/api/costs/budget-vs-actual?department=dt509&year=2026')
  assert.equal(response.status, 200)
  const report = response.data.data
  assert.equal(report.year, 2026)
  assert.equal(report.environment, 'commercial')
  assert.deepEqual(report.months, months2026)
  assert.deepEqual(report.departments.map((d: any) => d.department), ['DT509'])

  // Only proforma + billable grouped queries; no payer/Enterprise/DevOrg work for DT509
  assert.ok(ce.every(call => call.input.GroupBy?.[0]?.Key === 'LINKED_ACCOUNT' || call.input.GroupBy === undefined))
  assert.ok(ce.every(call => call.input.Filter === undefined), 'no Enterprise Support query outside DE158')
  assert.deepEqual([...new Set(ce.map(call => call.account))].sort(), [PAYER, PROFORMA])
  // Query window: Dec prior year → first day of the month after "now"
  for (const call of ce) assert.deepEqual(call.input.TimePeriod, { Start: '2025-12-01', End: '2026-07-01' })

  const dept = report.departments[0]
  // Every month is present, including those with no data
  assert.deepEqual(dept.monthly.map((m: any) => m.month), months2026)
  const byMonth = Object.fromEntries(dept.monthly.map((m: any) => [m.month, m]))
  // Actual = proforma per-account amounts; budget = PEP (acct 1, months with actuals) + proforma (acct 2, 3)
  assert.deepEqual(byMonth['2026-01-01'], { month: '2026-01-01', budget: 1000 + 200, actual: 900 + 200 })
  assert.deepEqual(byMonth['2026-02-01'], { month: '2026-02-01', budget: 1100 + 300, actual: 1150 + 300 })
  assert.deepEqual(byMonth['2026-03-01'], { month: '2026-03-01', budget: 0, actual: 0 }, 'no data → zero, not PEP')
  assert.deepEqual(byMonth['2026-04-01'], { month: '2026-04-01', budget: 1300, actual: 1250 })
  assert.deepEqual(byMonth['2026-05-01'], { month: '2026-05-01', budget: 50, actual: 50 })
  assert.deepEqual(byMonth['2026-06-01'], { month: '2026-06-01', budget: 0, actual: 0 })
  // Post-YTD in-progress month: actual shown, PEP plan not applied
  assert.deepEqual(byMonth['2026-07-01'], { month: '2026-07-01', budget: 0, actual: 700 })
  for (const month of months2026.slice(7)) assert.deepEqual(byMonth[month], { month, budget: 0, actual: 0 })

  // Department totals are the sum of the monthly series
  assert.equal(dept.budgetTotal, sum(dept.monthly.map((m: any) => m.budget)))
  assert.equal(dept.actualTotal, sum(dept.monthly.map((m: any) => m.actual)))
  assert.equal(dept.budgetTotal, 3950)
  assert.equal(dept.actualTotal, 4550)
  assert.equal(dept.variance, 600)
  assert.ok(Math.abs(dept.variancePercent - (600 / 3950) * 100) < 1e-9)

  // Categories: named defs first (in spreadsheet order), then remaining accounts
  assert.deepEqual(dept.categories.map((c: any) => c.name), ['Software Engineering Solutions', 'GDMS ITS SOC', 'Payments Sandbox'])
  const [ses, soc, sandbox] = dept.categories
  assert.deepEqual([ses.ytdBudget, ses.ytdActual, ses.ytdVariance], [3400, 3300, -100])
  assert.deepEqual(ses.accounts.map((a: any) => a.accountId), ['111111111111'])
  assert.equal(ses.accounts[0].pepExpectedSpend, 3400)
  assert.deepEqual(ses.accounts[0].pepMonthlyExpected, { '2026-01-01': 1000, '2026-02-01': 1100, '2026-04-01': 1300 })
  assert.deepEqual(ses.accounts[0].monthlyActuals, { '2026-01-01': 900, '2026-02-01': 1150, '2026-04-01': 1250, '2026-07-01': 700 })
  assert.deepEqual([soc.ytdBudget, soc.ytdActual, soc.ytdVariance], [500, 500, 0])
  assert.deepEqual(soc.accounts.map((a: any) => [a.accountId, a.name]), [['222222222222', 'GDMS ITS SOC Prod']])
  assert.equal(soc.accounts[0].pepExpectedSpend, undefined, 'no PEP fields without a PEP budget')
  assert.deepEqual([sandbox.ytdBudget, sandbox.ytdActual], [50, 50])

  // YTD (months ≤ current month) of the monthly series equals the category sums
  const ytd = dept.monthly.filter((m: any) => m.month <= '2026-06-01')
  assert.equal(sum(dept.categories.map((c: any) => c.ytdBudget)), sum(ytd.map((m: any) => m.budget)))
  assert.equal(sum(dept.categories.map((c: any) => c.ytdActual)), sum(ytd.map((m: any) => m.actual)))
  for (const category of dept.categories) {
    assert.equal(category.ytdVariance, category.ytdActual - category.ytdBudget, category.name)
    assert.equal(category.ytdBudget, sum(category.accounts.map((a: any) => a.ytdBudget)), category.name)
    assert.equal(category.ytdActual, sum(category.accounts.map((a: any) => a.ytdActual)), category.name)
  }

  // Scoping: other departments, idle, excluded and payer accounts never appear
  const accountIds = dept.categories.flatMap((c: any) => c.accounts.map((a: any) => a.accountId))
  for (const id of ['444444444444', '555555555555', '666666666666', '767397758347', PAYER, PROFORMA]) {
    assert.ok(!accountIds.includes(id), `${id} must not be in DT509`)
  }
})

test('budget-vs-actual without a department returns every allowed department, each scoped to its own accounts', async (t) => {
  await setup(t, '2026-06-15T12:00:00Z')
  mockCostExplorer(t, { proforma: proforma2026 })
  mockDynamo(t)
  const all = await requestJson(budgetVsActualHandler, '/api/costs/budget-vs-actual?year=2026')
  assert.equal(all.status, 200)
  assert.deepEqual(all.data.data.departments.map((d: any) => d.department), ['DE158', 'DT509', 'DT328'])

  await costCache.clear()
  const single = await requestJson(budgetVsActualHandler, '/api/costs/budget-vs-actual?year=2026&department=DT328')
  assert.equal(single.status, 200)
  assert.deepEqual(single.data.data.departments.map((d: any) => d.department), ['DT328'])
  const dt328 = single.data.data.departments[0]
  // The proforma account is forced into DE158 even though its registry entry says DT328
  assert.deepEqual(dt328.categories.map((c: any) => c.accounts.map((a: any) => a.accountId)), [['444444444444']])
  assert.deepEqual(dt328.monthly.find((m: any) => m.month === '2026-01-01'), { month: '2026-01-01', budget: 400, actual: 400 })
  assert.equal(dt328.budgetTotal, 400)
  assert.equal(dt328.actualTotal, 400)
  assert.equal(dt328.variancePercent, 0)

  // The same department inside the "all" report carries identical numbers
  const fromAll = all.data.data.departments.find((d: any) => d.department === 'DT328')
  assert.deepEqual(fromAll, dt328)
  const dt509FromAll = all.data.data.departments.find((d: any) => d.department === 'DT509')
  assert.equal(dt509FromAll.budgetTotal, 3950)
  assert.equal(dt509FromAll.actualTotal, 4550)
})

test('budget-vs-actual for a year with no Cost Explorer data returns twelve zero months and no rows', async (t) => {
  await setup(t, '2026-06-15T12:00:00Z')
  const ce = mockCostExplorer(t, { proforma: {} })
  mockDynamo(t)
  const response = await requestJson(budgetVsActualHandler, '/api/costs/budget-vs-actual?department=DT509&year=2024')
  assert.equal(response.status, 200)
  const dept = response.data.data.departments[0]
  assert.equal(dept.monthly.length, 12)
  assert.ok(dept.monthly.every((m: any) => m.budget === 0 && m.actual === 0))
  assert.equal(dept.budgetTotal, 0)
  assert.equal(dept.variancePercent, 0, 'no divide-by-zero')
  // Named categories are still listed (with zeroes); no account rows
  assert.deepEqual(dept.categories.map((c: any) => [c.name, c.ytdBudget, c.ytdActual, c.accounts.length]), [
    ['Software Engineering Solutions', 0, 0, 0],
    ['GDMS ITS SOC', 0, 0, 0]
  ])
  // A past year queries the whole year and nothing beyond it
  for (const call of ce) assert.deepEqual(call.input.TimePeriod, { Start: '2023-12-01', End: '2025-01-01' })
})

// DE158 fixture for 2025 (no hard-coded Finance data applies to 2025).
const de158Fixture: CostFixture = {
  proforma: {
    '2025-01-01': { '777777777777': 1000, [PROFORMA]: 200, [PAYER]: 300 },
    '2025-02-01': { '777777777777': 500 }
  },
  billableTotals: { '2025-01-01': 2600, '2025-02-01': 800 },
  enterpriseSupport: { '2025-01-01': 400 }
}

test('budget-vs-actual DE158: GDMS Cloud actual = billable − proforma − Enterprise Support; payer proforma is its plan', async (t) => {
  await setup(t, '2026-12-23T12:00:00Z')
  const ce = mockCostExplorer(t, de158Fixture)
  mockDynamo(t)
  const response = await requestJson(budgetVsActualHandler, '/api/costs/budget-vs-actual?department=DE158&year=2025')
  assert.equal(response.status, 200)
  const dept = response.data.data.departments[0]
  assert.equal(response.data.data.meta.payerAccountId, PAYER)

  // Calls: grouped proforma + billable (each with a totals call), payer totals,
  // proforma org totals, Enterprise Support (grouped + totals) — all for 2025 only.
  for (const call of ce) assert.deepEqual(call.input.TimePeriod, { Start: '2024-12-01', End: '2026-01-01' })
  assert.equal(ce.filter(call => call.input.Filter?.Dimensions?.Values?.[0] === 'AWS Support (Enterprise)').length, 2)

  const byMonth = Object.fromEntries(dept.monthly.map((m: any) => [m.month, m]))
  // Jan: VPC 1000 + pending-PEP proforma account 200 + GDMS Cloud (2600−1500−400=700) + Ent Support 400
  assert.deepEqual(byMonth['2025-01-01'], { month: '2025-01-01', budget: 1000 + 0 + 300, actual: 1000 + 200 + 700 + 400 })
  // Feb: VPC 500 + GDMS Cloud (800−500=300); residual plan max(0, 500−500−56900)=0
  assert.deepEqual(byMonth['2025-02-01'], { month: '2025-02-01', budget: 500, actual: 800 })
  assert.equal(dept.actualTotal, 3100)
  assert.equal(dept.budgetTotal, 1800)

  const categories = Object.fromEntries(dept.categories.map((c: any) => [c.name, c]))
  assert.deepEqual(Object.keys(categories), [
    'External Access VPC', 'Enterprise Support', 'DevSecOps - Engineering Solutions',
    'GDMS-DevOrg', 'GDMS Account Monitoring', 'GDMS Cloud'
  ])
  assert.deepEqual([categories['External Access VPC'].ytdBudget, categories['External Access VPC'].ytdActual], [1500, 1500])
  // Enterprise Support: hard-coded $56,900/month plan for each month with a charge
  assert.deepEqual([categories['Enterprise Support'].ytdBudget, categories['Enterprise Support'].ytdActual], [56900, 400])
  assert.deepEqual(categories['Enterprise Support'].accounts[0].monthlyActuals, { '2025-01-01': 400 })
  // Pending PEP account: $0 plan, flagged
  const monitoring = categories['GDMS Account Monitoring']
  assert.deepEqual([monitoring.ytdBudget, monitoring.ytdActual], [0, 200])
  assert.equal(monitoring.accounts[0].pendingPep, true)
  // DevOrg: no 2025 data (manual charges are 2026 only) → $0/$0
  assert.deepEqual([categories['GDMS-DevOrg'].ytdBudget, categories['GDMS-DevOrg'].ytdActual], [0, 0])
  // GDMS Cloud: actual 700+300; plan = dept YTD plan − linked-account plans = 1800 − 1500
  const cloud = categories['GDMS Cloud']
  assert.deepEqual([cloud.ytdBudget, cloud.ytdActual, cloud.ytdVariance], [300, 1000, 700])
  assert.deepEqual(cloud.accounts[0].monthlyActuals, { '2025-01-01': 700, '2025-02-01': 300 })
  assert.ok(!('Secret Cloud' in categories), 'Finance-supplied Secret Cloud actuals are 2026-only')

  // Category actuals reconcile with the department's YTD actual
  assert.equal(sum(dept.categories.map((c: any) => c.ytdActual)), dept.actualTotal)
})

test('budget-vs-actual DE158: category plans reconcile with the department plan', {
  todo: 'BUG: server/utils/budget-vs-actual.ts:544-551 gives Enterprise Support a $56,900/month category plan (and GDMS-DevOrg $10,000/month, line 607-613) that is never added to the department monthly budget, so sum(categories.ytdBudget) exceeds budgetTotal by those amounts (1800 vs 58700 in this fixture); the export then folds the gap into GDMS Cloud (budget-vs-actual-export.get.ts:270-279) and shows a negative plan'
}, async (t) => {
  await setup(t, '2026-12-23T12:00:00Z')
  mockCostExplorer(t, de158Fixture)
  mockDynamo(t)
  const response = await requestJson(budgetVsActualHandler, '/api/costs/budget-vs-actual?department=DE158&year=2025')
  const dept = response.data.data.departments[0]
  assert.equal(sum(dept.categories.map((c: any) => c.ytdBudget)), dept.budgetTotal)
})

// ── Export ──────────────────────────────────────────────────────────────────

async function readWorkbook(body: unknown) {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Buffer.from(body as Uint8Array) as any)
  return workbook
}

function rowValues(sheet: ExcelJS.Worksheet, rowNumber: number, from = 2, to = 25) {
  const out: (number | null)[] = []
  for (let col = from; col <= to; col++) {
    const value = sheet.getRow(rowNumber).getCell(col).value
    out.push(value === null || value === undefined ? null : Number(value))
  }
  return out
}

test('budget-vs-actual export returns an xlsx whose numbers match the JSON report and plan overrides', async (t) => {
  await setup(t, '2026-06-15T12:00:00Z')
  mockCostExplorer(t, { proforma: proforma2026 })
  const dynamo = mockDynamo(t, {
    // Overrides: Feb 2026 replaces the computed plan; Jan 2027 fills the forecast year; 2025 is ignored
    DT509: { pk: 'DT509', '02/2026': 5000, '01/2027': 7000, '03/2025': 123 }
  })

  const json = await requestJson(budgetVsActualHandler, '/api/costs/budget-vs-actual?department=DT509&year=2026')
  const dept = json.data.data.departments[0]
  await costCache.clear()

  const response = await request(budgetVsActualExportHandler, '/api/costs/budget-vs-actual-export?department=dt509&year=2026')
  assert.equal(response.status, 200)
  const headers = Object.fromEntries((response.headers as unknown as [string, string][]).map(([k, v]) => [k.toLowerCase(), String(v)]))
  assert.equal(headers['content-type'], XLSX)
  assert.match(headers['content-disposition'], /^attachment; filename="?DT509-AWS-Forecast-Review-2026/)
  assert.equal(Number(headers['content-length']), (response.body as Uint8Array).byteLength)
  // Plan overrides looked up for the report year and the forecast year
  assert.equal(dynamo.filter(command => command instanceof GetItemCommand).length, 2)

  const workbook = await readWorkbook(response.body)
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['DT509'])
  const sheet = workbook.getWorksheet('DT509')!
  assert.equal(sheet.getRow(3).getCell(2).value, 'Jan-26')
  assert.equal(sheet.getRow(3).getCell(25).value, 'Dec-27')
  assert.equal(sheet.getRow(4).getCell(1).value, 'Plan / Forecast By Month')
  assert.equal(sheet.getRow(5).getCell(1).value, 'Actual By Month')

  const plan = rowValues(sheet, 4)
  const actual = rowValues(sheet, 5)
  const jsonMonthly = Object.fromEntries(dept.monthly.map((m: any) => [m.month, m]))
  // Report year: override wins, otherwise the JSON budget (rounded)
  assert.deepEqual(plan.slice(0, 12), months2026.map(m => m === '2026-02-01' ? 5000 : Math.round(jsonMonthly[m].budget)))
  // Forecast year: only overrides; no Cost Explorer actuals are requested for it
  assert.deepEqual(plan.slice(12), [7000, ...Array(11).fill(0)])
  // Actuals through the last month with data (July), blank afterwards
  assert.deepEqual(actual.slice(0, 7), months2026.slice(0, 7).map(m => Math.round(jsonMonthly[m].actual)))
  assert.ok(actual.slice(7).every(value => value === null))

  // YTD summary: department total uses overrides and stops at the current month
  let totalRow: ExcelJS.Row | undefined
  sheet.eachRow(row => { if (row.getCell(1).value === 'Total IT DT509 AWS') totalRow = row })
  assert.ok(totalRow, 'YTD total row present')
  assert.equal(totalRow!.getCell(4).value, 1200 + 5000 + 1300 + 50)
  assert.equal(totalRow!.getCell(5).value, 1100 + 1450 + 1250 + 50)
  assert.equal(totalRow!.getCell(6).value, (1100 + 1450 + 1250 + 50) - (1200 + 5000 + 1300 + 50))
  const categoryRows = new Map<string, number[]>()
  for (let r = totalRow!.number + 1; r <= totalRow!.number + dept.categories.length; r++) {
    const row = sheet.getRow(r)
    categoryRows.set(String(row.getCell(1).value).trim(), [4, 5, 6].map(c => Number(row.getCell(c).value)))
  }
  for (const category of dept.categories) {
    assert.deepEqual(categoryRows.get(category.name), [
      Math.round(category.ytdBudget), Math.round(category.ytdActual), Math.round(category.ytdActual) - Math.round(category.ytdBudget)
    ], category.name)
  }
})

test('budget-vs-actual export rejects departments outside the Finance scope', async (t) => {
  await setup(t, '2026-06-15T12:00:00Z')
  const ce = mockCostExplorer(t, { proforma: proforma2026 })
  mockDynamo(t)
  const response = await requestJson(budgetVsActualExportHandler, '/api/costs/budget-vs-actual-export?department=XX100')
  assert.equal(response.status, 400)
  assert.equal(ce.length, 0)
})

test('budget-vs-actual export denies callers without the permission with 403 and no stack trace', {
  todo: 'BUG: server/api/costs/budget-vs-actual-export.get.ts:520-524 catches every error (including the 403 thrown by requirePermission at line 226) and replies HTTP 200 application/json {error, stack}, leaking the server stack trace; AWS failures are also reported as 200'
}, async (t) => {
  await setup(t, '2026-06-15T12:00:00Z')
  const ce = mockCostExplorer(t, { proforma: proforma2026 })
  mockDynamo(t)
  const response = await request(budgetVsActualExportHandler, '/api/costs/budget-vs-actual-export?department=DT509', apiKeyAuth)
  assert.equal(ce.length, 0)
  assert.equal(response.status, 403)
  assert.doesNotMatch(String(response.body), /"stack"/)
})

test('budget-vs-actual export: current (documented) failure shape is 200 JSON with error and stack', async (t) => {
  // Pins today's behaviour so a fix is noticed; see the todo test above.
  await setup(t, '2026-06-15T12:00:00Z')
  mockCostExplorer(t, { proforma: proforma2026 })
  mockDynamo(t)
  const response = await request(budgetVsActualExportHandler, '/api/costs/budget-vs-actual-export?department=DT509', apiKeyAuth)
  const payload = JSON.parse(String(response.body))
  assert.equal(response.status, 200)
  assert.match(payload.error, /costs\.budget_vs_actual/)
  assert.equal(typeof payload.stack, 'string')
})
