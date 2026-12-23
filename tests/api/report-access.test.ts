import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createApp, createError, eventHandler, toPlainHandler, type H3Event } from 'h3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { STSClient } from '@aws-sdk/client-sts'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import { clearClientCache } from '../../server/lib/aws-client-factory'
import { clearConfigCache } from '../../server/lib/dynamodb-config'
import { clearAllAdminCache } from '../../server/utils/user-roles'
import { isDatasetReport, requireDatasetReportAccess, requireScheduledReportAccess } from '../../server/utils/dataset-report-access'
import { NON_ADMIN_REPORT_LIMIT, assertCanCreateReport, assertSelfOnlyRecipients } from '../../server/utils/report-limits'
import { resolveSharedReportDownload } from '../../server/utils/shared-report-download'
import { shortLinkUrl } from '../../server/utils/short-link-url'

// report-limits.ts and shared-report-download.ts rely on Nitro's auto-imported
// createError; outside Nitro it has to be provided as a global.
const g = globalThis as any
const hadCreateError = 'createError' in g
const previousCreateError = g.createError
g.createError = createError
test.after(() => {
  if (hadCreateError) g.createError = previousCreateError
  else delete g.createError
})

const OWNER = 'owner@example.test'
const OTHER = 'someone.else@example.test'
const ADMIN = 'admin@example.test'

function userEvent(email: string | undefined, groups: string[] = []): H3Event {
  return {
    context: {
      auth: { isAuthenticated: true, authType: 'local', user: { id: `id-${email}`, email, groups } }
    }
  } as unknown as H3Event
}
const ownerEvent = () => userEvent(OWNER)
const otherEvent = () => userEvent(OTHER)
const adminEvent = () => userEvent(ADMIN, ['AWS-Product-Team'])
const anonymousEvent = () => ({ context: {} }) as unknown as H3Event

type Store = { reports: Record<string, any>[], shared: Record<string, any>[] }
type Calls = { commands: any[] }

/**
 * Point every AWS client at fakes: STS hands back credentials, DynamoDB is an
 * in-memory store that understands the few commands these utils send.
 */
function mockAws(t: TestContext, store: Store, options: { failScan?: boolean, failGet?: boolean } = {}): Calls {
  const overrides: Record<string, string | undefined> = {
    AWS_GOVCLOUD_ACCESS_KEY_ID: 'test-govcloud-key',
    AWS_GOVCLOUD_SECRET_ACCESS_KEY: 'test-govcloud-secret',
    AWS_GOVCLOUD_REGION: 'us-gov-west-1',
    AWS_S3_STORAGE_BUCKET: 'test-report-bucket',
    AWS_S3_STORAGE_REGION: 'us-gov-west-1',
    DYNAMODB_CONFIG: '{}',
    ADMIN_BYPASS: undefined,
    SCHEDULED_REPORTS_TABLE: 'test-scheduled-reports',
    SHARED_REPORTS_TABLE: 'test-shared-reports'
  }
  const saved = Object.keys(overrides).map(name => [name, process.env[name]] as const)
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = value
  }
  clearClientCache()
  clearConfigCache()
  clearAllAdminCache()
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
    clearClientCache()
    clearConfigCache()
    clearAllAdminCache()
  })
  t.mock.method(STSClient.prototype, 'send', async () => ({
    Credentials: {
      AccessKeyId: 'test-assumed-key',
      SecretAccessKey: 'test-assumed-secret',
      SessionToken: 'test-session',
      Expiration: new Date(Date.now() + 3_600_000)
    }
  }))
  const calls: Calls = { commands: [] }
  t.mock.method(DynamoDBClient.prototype, 'send', async (command: any) => {
    calls.commands.push(command)
    const input = command.input
    const values = input.ExpressionAttributeValues ? unmarshall(input.ExpressionAttributeValues) : {}
    switch (command.constructor.name) {
      case 'QueryCommand': {
        const items = store.reports.filter(item => item.reportId === values[':reportId'])
        return { Items: items.slice(0, input.Limit ?? items.length).map(item => marshall(item, { removeUndefinedValues: true })) }
      }
      case 'ScanCommand': {
        if (options.failScan) throw new Error('DynamoDB unavailable')
        let items = store.reports
        if (values[':userId']) items = items.filter(item => item.createdBy === values[':userId'])
        return { Items: items.map(item => marshall(item, { removeUndefinedValues: true })) }
      }
      case 'GetItemCommand': {
        if (options.failGet) throw new Error('secret internal detail: arn:aws-us-gov:dynamodb:table/x')
        const key = unmarshall(input.Key)
        const item = store.shared.find(row => row.shareId === key.shareId)
        return item ? { Item: marshall(item, { removeUndefinedValues: true }) } : {}
      }
      case 'UpdateItemCommand': {
        const key = unmarshall(input.Key)
        const item = store.shared.find(row => row.shareId === key.shareId)
        if (item) {
          for (const [alias, field] of Object.entries(input.ExpressionAttributeNames as Record<string, string>)) {
            const valueKey = alias.replace('#attr', ':val')
            if (valueKey in values) item[field] = values[valueKey]
          }
        }
        return { Attributes: item ? marshall(item, { removeUndefinedValues: true }) : undefined }
      }
      default:
        throw new Error(`Unexpected DynamoDB command ${command.constructor.name}`)
    }
  })
  return calls
}

function report(overrides: Record<string, any> = {}) {
  return {
    reportId: 'rpt-1',
    reportName: 'Monthly costs',
    reportType: 'cost',
    createdBy: OWNER,
    createdAt: '2026-11-01T00:00:00.000Z',
    status: 'active',
    recipients: [OWNER],
    reportConfig: { format: 'pdf' },
    ...overrides
  }
}

async function rejectsWith(promise: Promise<unknown>, statusCode: number, message?: RegExp) {
  await assert.rejects(promise, (error: any) => {
    assert.equal(error.statusCode, statusCode, `expected ${statusCode}, got ${error.statusCode}: ${error.message}`)
    if (message) assert.match(error.statusMessage || error.message, message)
    return true
  })
}

// ---------------------------------------------------------------------------
// requireScheduledReportAccess
// ---------------------------------------------------------------------------

test('report access: anonymous callers get 401 before any lookup', async (t) => {
  const calls = mockAws(t, { reports: [report()], shared: [] })
  await rejectsWith(requireScheduledReportAccess(anonymousEvent(), 'rpt-1'), 401)
  await rejectsWith(requireScheduledReportAccess(userEvent(undefined), 'rpt-1'), 401)
  assert.equal(calls.commands.length, 0)
})

test('report access: a missing report is 404', async (t) => {
  mockAws(t, { reports: [], shared: [] })
  await rejectsWith(requireScheduledReportAccess(ownerEvent(), 'nope'), 404, /^Report not found$/)
  await rejectsWith(requireDatasetReportAccess(ownerEvent(), 'nope'), 404, /Dataset report not found/)
})

test('report access: datasetOnly hides cost reports as 404, even from their owner and admins', async (t) => {
  mockAws(t, { reports: [report()], shared: [] })
  await rejectsWith(requireDatasetReportAccess(ownerEvent(), 'rpt-1'), 404, /Dataset report not found/)
  await rejectsWith(requireDatasetReportAccess(adminEvent(), 'rpt-1'), 404)
})

test('report access: a non-owner who is not an admin is denied with 403', async (t) => {
  mockAws(t, { reports: [report()], shared: [] })
  await rejectsWith(requireScheduledReportAccess(otherEvent(), 'rpt-1'), 403, /Access denied/)
})

test('report access: owner email must match exactly (no case-folding)', async (t) => {
  mockAws(t, { reports: [report()], shared: [] })
  await rejectsWith(requireScheduledReportAccess(userEvent(OWNER.toUpperCase()), 'rpt-1'), 403)
})

test('report access: the owner gets their report back', async (t) => {
  mockAws(t, { reports: [report()], shared: [] })
  const loaded = await requireScheduledReportAccess(ownerEvent(), 'rpt-1')
  assert.equal(loaded.reportId, 'rpt-1')
  assert.equal(loaded.createdBy, OWNER)
})

test('report access: an admin can load anyone\'s report', async (t) => {
  mockAws(t, { reports: [report()], shared: [] })
  const loaded = await requireScheduledReportAccess(adminEvent(), 'rpt-1')
  assert.equal(loaded.createdBy, OWNER)
})

test('report access: dataset reports (typed or legacy) pass datasetOnly for the owner', async (t) => {
  mockAws(t, {
    reports: [
      report({ reportId: 'ds-typed', reportType: 'dataset' }),
      report({ reportId: 'ds-legacy', reportType: undefined, reportConfig: { datasets: ['ec2'] } })
    ],
    shared: []
  })
  assert.equal((await requireDatasetReportAccess(ownerEvent(), 'ds-typed')).reportId, 'ds-typed')
  assert.equal((await requireDatasetReportAccess(ownerEvent(), 'ds-legacy')).reportId, 'ds-legacy')
  await rejectsWith(requireDatasetReportAccess(otherEvent(), 'ds-typed'), 403)
})

test('isDatasetReport classifies explicit and legacy report types', () => {
  assert.equal(isDatasetReport({ reportType: 'dataset', reportConfig: {} as any }), true)
  assert.equal(isDatasetReport({ reportType: undefined as any, reportConfig: { datasets: [] } as any }), true)
  assert.equal(isDatasetReport({ reportType: 'cost', reportConfig: { datasets: [] } as any }), false)
  assert.equal(isDatasetReport({ reportType: undefined as any, reportConfig: undefined as any }), false)
})

// ---------------------------------------------------------------------------
// report-limits
// ---------------------------------------------------------------------------

function ownedReports(count: number, owner = OWNER) {
  return Array.from({ length: count }, (_, i) => report({ reportId: `r-${owner}-${i}`, createdBy: owner, createdAt: `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00.000Z` }))
}

test('report limit: a non-admin below the cap may create a report', async (t) => {
  mockAws(t, { reports: [...ownedReports(NON_ADMIN_REPORT_LIMIT - 1), ...ownedReports(5, OTHER)], shared: [] })
  assert.equal(NON_ADMIN_REPORT_LIMIT, 10)
  await assertCanCreateReport(ownerEvent())
})

test('report limit: a non-admin at the cap is refused with 403', async (t) => {
  mockAws(t, { reports: ownedReports(NON_ADMIN_REPORT_LIMIT), shared: [] })
  await rejectsWith(assertCanCreateReport(ownerEvent()), 403, /at most 10/)
})

test('report limit: only the caller\'s own reports count toward the cap', async (t) => {
  mockAws(t, { reports: ownedReports(25, OTHER), shared: [] })
  await assertCanCreateReport(ownerEvent())
})

test('report limit: admins are exempt and never trigger a scan', async (t) => {
  const calls = mockAws(t, { reports: ownedReports(30, ADMIN), shared: [] })
  await assertCanCreateReport(adminEvent())
  assert.equal(calls.commands.length, 0)
})

test('report limit: a caller with no email gets 401', async (t) => {
  mockAws(t, { reports: [], shared: [] })
  await rejectsWith(assertCanCreateReport(userEvent(undefined)), 401)
})

test('report limit: a DynamoDB failure must not let a non-admin past the cap', {
  todo: 'BUG: listUserReports swallows scan errors and returns total 0, so assertCanCreateReport fails open'
}, async (t) => {
  mockAws(t, { reports: ownedReports(NON_ADMIN_REPORT_LIMIT), shared: [] }, { failScan: true })
  await assert.rejects(assertCanCreateReport(ownerEvent()))
})

test('recipients: non-admins may send only to themselves, ignoring case and whitespace', async (t) => {
  mockAws(t, { reports: [], shared: [] })
  await assertSelfOnlyRecipients(ownerEvent(), [OWNER])
  await assertSelfOnlyRecipients(ownerEvent(), ['  Owner@Example.TEST  ', OWNER])
  await assertSelfOnlyRecipients(ownerEvent(), [])
})

test('recipients: any other address, or a non-string entry, is refused for non-admins', async (t) => {
  mockAws(t, { reports: [], shared: [] })
  await rejectsWith(assertSelfOnlyRecipients(ownerEvent(), [OWNER, OTHER]), 403, /Only administrators/)
  await rejectsWith(assertSelfOnlyRecipients(ownerEvent(), [OWNER, 42]), 403)
  await rejectsWith(assertSelfOnlyRecipients(ownerEvent(), [{ email: OWNER }]), 403)
  await rejectsWith(assertSelfOnlyRecipients(ownerEvent(), [null]), 403)
  await rejectsWith(assertSelfOnlyRecipients(ownerEvent(), [`${OWNER},${OTHER}`]), 403)
})

test('recipients: a caller without an email cannot send to anyone', async (t) => {
  mockAws(t, { reports: [], shared: [] })
  await rejectsWith(assertSelfOnlyRecipients(userEvent(undefined), ['']), 403)
  await rejectsWith(assertSelfOnlyRecipients(userEvent(undefined), []), 403)
})

test('recipients: admins may send to anyone', async (t) => {
  mockAws(t, { reports: [], shared: [] })
  await assertSelfOnlyRecipients(adminEvent(), [OTHER, 'team@example.test'])
})

test('recipients: a non-array value is left to the request validator', async (t) => {
  mockAws(t, { reports: [], shared: [] })
  await assertSelfOnlyRecipients(ownerEvent(), undefined)
  await assertSelfOnlyRecipients(ownerEvent(), OTHER)
})

// ---------------------------------------------------------------------------
// resolveSharedReportDownload
// ---------------------------------------------------------------------------

function shared(overrides: Record<string, any> = {}) {
  return {
    shareId: 'share-1',
    reportName: 'Costs Nov',
    reportType: 'cost',
    s3Key: 'reports/share-1/costs.pdf',
    reportSize: 2048,
    reportConfig: { format: 'xlsx' },
    downloadCount: 3,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    ...overrides
  }
}

test('shared download: a missing shareId is 400 without touching DynamoDB', async (t) => {
  const calls = mockAws(t, { reports: [], shared: [] })
  await rejectsWith(resolveSharedReportDownload(undefined), 400, /Missing shareId/)
  await rejectsWith(resolveSharedReportDownload(''), 400)
  assert.equal(calls.commands.length, 0)
})

test('shared download: an unknown share is 404', async (t) => {
  mockAws(t, { reports: [], shared: [] })
  await rejectsWith(resolveSharedReportDownload('missing'), 404, /not found/)
})

test('shared download: dataset-only route rejects cost shares with 400', async (t) => {
  const store = { reports: [], shared: [shared()] }
  const calls = mockAws(t, store)
  await rejectsWith(resolveSharedReportDownload('share-1', { datasetOnly: true }), 400, /Invalid report type/)
  assert.equal(calls.commands.some(c => c.constructor.name === 'UpdateItemCommand'), false)
  assert.equal(store.shared[0].downloadCount, 3)
})

test('shared download: an expired share is 410 and the counter is untouched', async (t) => {
  const store = { reports: [], shared: [shared({ expiresAt: '2020-01-01T00:00:00.000Z' })] }
  mockAws(t, store)
  await rejectsWith(resolveSharedReportDownload('share-1'), 410, /expired/)
  assert.equal(store.shared[0].downloadCount, 3)
})

test('shared download: success increments downloadCount and returns a presigned URL', async (t) => {
  const store = { reports: [], shared: [shared()] }
  mockAws(t, store)
  const result = await resolveSharedReportDownload('share-1')
  assert.equal(store.shared[0].downloadCount, 4)
  assert.ok(store.shared[0].lastDownloadedAt)
  const url = new URL(result.presignedUrl)
  assert.match(url.hostname + url.pathname, /test-report-bucket/)
  assert.match(url.pathname, /reports\/share-1\/costs\.pdf$/)
  assert.equal(url.searchParams.get('X-Amz-Expires'), String(7 * 24 * 60 * 60))
  assert.ok(url.searchParams.get('X-Amz-Signature'))
  assert.deepEqual({ ...result, presignedUrl: undefined }, {
    presignedUrl: undefined, reportName: 'Costs Nov', reportSize: 2048, format: 'xlsx'
  })
})

test('shared download: first download counts from zero; format defaults to pdf; no expiry is fine', async (t) => {
  const store = { reports: [], shared: [shared({ shareId: 'ds', reportType: 'dataset', downloadCount: undefined, reportConfig: undefined, expiresAt: undefined })] }
  mockAws(t, store)
  const result = await resolveSharedReportDownload('ds', { datasetOnly: true })
  assert.equal(store.shared[0].downloadCount, 1)
  assert.equal(result.format, 'pdf')
})

test('shared download: unexpected errors become a generic 500 that leaks no detail', async (t) => {
  mockAws(t, { reports: [], shared: [shared()] }, { failGet: true })
  await assert.rejects(resolveSharedReportDownload('share-1'), (error: any) => {
    assert.equal(error.statusCode, 500)
    assert.equal(error.statusMessage, 'Failed to download shared report')
    assert.doesNotMatch(JSON.stringify({ m: error.message, s: error.statusMessage, d: error.data }), /secret internal detail|arn:/)
    return true
  })
})

test('shared download: an S3 signing failure is also a generic 500', async (t) => {
  mockAws(t, { reports: [], shared: [shared()] })
  Reflect.deleteProperty(process.env, 'AWS_S3_STORAGE_BUCKET')
  await rejectsWith(resolveSharedReportDownload('share-1'), 500, /^Failed to download shared report$/)
})

// ---------------------------------------------------------------------------
// shortLinkUrl
// ---------------------------------------------------------------------------

async function linkFor(headers: Record<string, string>) {
  const response = await toPlainHandler(createApp().use(eventHandler(event => ({ url: shortLinkUrl(event, 'Ab12Cd34') }))))({
    path: '/api/shortlinks', method: 'POST', headers
  })
  return JSON.parse(String(response.body)).url as string
}

function withSiteUrl(t: TestContext, value: string | undefined) {
  const saved = process.env.NUXT_PUBLIC_SITE_URL
  if (value === undefined) Reflect.deleteProperty(process.env, 'NUXT_PUBLIC_SITE_URL')
  else process.env.NUXT_PUBLIC_SITE_URL = value
  t.after(() => {
    if (saved === undefined) Reflect.deleteProperty(process.env, 'NUXT_PUBLIC_SITE_URL')
    else process.env.NUXT_PUBLIC_SITE_URL = saved
  })
}

test('short link URL uses the configured site URL and ignores a forged Host', async (t) => {
  withSiteUrl(t, 'https://ghost.example.test')
  assert.equal(await linkFor({ host: 'evil.example', 'x-forwarded-proto': 'https' }), 'https://ghost.example.test/s/Ab12Cd34')
})

test('short link URL strips trailing slashes from the site URL', async (t) => {
  withSiteUrl(t, 'https://ghost.example.test///')
  assert.equal(await linkFor({ host: 'evil.example' }), 'https://ghost.example.test/s/Ab12Cd34')
})

test('short link URL falls back to the request host only when no site URL is set', async (t) => {
  withSiteUrl(t, undefined)
  assert.equal(await linkFor({ host: 'ghost.local:3000', 'x-forwarded-proto': 'https' }), 'https://ghost.local:3000/s/Ab12Cd34')
  withSiteUrl(t, '')
  assert.equal(await linkFor({ host: 'ghost.local:3000' }), 'http://ghost.local:3000/s/Ab12Cd34')
})
