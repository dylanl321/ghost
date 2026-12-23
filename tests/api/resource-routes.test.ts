import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import * as h3 from 'h3'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { STSClient } from '@aws-sdk/client-sts'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import { clearClientCache } from '../../server/lib/aws-client-factory'
import { clearConfigCache } from '../../server/lib/dynamodb-config'
import { clearAllAdminCache } from '../../server/utils/user-roles'

// h3 1.x serializes createError({ message }) without the message, so these
// tests assert status codes; the message text is covered in report-access.test.ts.
// These routes use Nitro auto-imports. Provide them as globals before the
// route modules load (hence the dynamic imports below), and restore afterwards.
const NITRO_GLOBALS = ['defineEventHandler', 'createError', 'getRouterParam', 'readBody', 'getQuery'] as const
const g = globalThis as any
const savedGlobals = NITRO_GLOBALS.map(name => [name, name in g, g[name]] as const)
for (const name of NITRO_GLOBALS) g[name] = (h3 as any)[name]
test.after(() => {
  for (const [name, had, value] of savedGlobals) {
    if (had) g[name] = value
    else delete g[name]
  }
})

const routes = {
  reportGet: (await import('../../server/api/scheduled-reports/[id].get')).default,
  reportDelete: (await import('../../server/api/scheduled-reports/[id].delete')).default,
  reportPause: (await import('../../server/api/scheduled-reports/[id]/pause.patch')).default,
  reportDuplicate: (await import('../../server/api/scheduled-reports/[id]/duplicate.post')).default,
  reportHistory: (await import('../../server/api/scheduled-reports/[id]/history.get')).default,
  reportList: (await import('../../server/api/scheduled-reports/list.get')).default,
  notesList: (await import('../../server/api/accounts/[accountId]/notes.get')).default,
  notesCreate: (await import('../../server/api/accounts/[accountId]/notes.post')).default,
  notesDelete: (await import('../../server/api/accounts/[accountId]/notes.delete.post')).default,
  tagConfigSave: (await import('../../server/api/accounts/[accountId]/tag-config.post')).default
}

const OWNER = 'owner@example.test'
const OTHER = 'other@example.test'
const ADMIN = 'admin@example.test'

const authFor = (email: string | undefined, groups: string[] = []) =>
  ({ isAuthenticated: true, authType: 'local', user: { id: `id-${email}`, email, groups } })
const owner = authFor(OWNER)
const other = authFor(OTHER)
const admin = authFor(ADMIN, ['AWS-Product-Team'])

const router = h3.createRouter()
  .get('/api/scheduled-reports/list', routes.reportList)
  .get('/api/scheduled-reports/:id', routes.reportGet)
  .delete('/api/scheduled-reports/:id', routes.reportDelete)
  .patch('/api/scheduled-reports/:id/pause', routes.reportPause)
  .post('/api/scheduled-reports/:id/duplicate', routes.reportDuplicate)
  .get('/api/scheduled-reports/:id/history', routes.reportHistory)
  .get('/api/accounts/:accountId/notes', routes.notesList)
  .post('/api/accounts/:accountId/notes', routes.notesCreate)
  .post('/api/accounts/:accountId/notes.delete', routes.notesDelete)
  .post('/api/accounts/:accountId/tag-config', routes.tagConfigSave)
const handle = h3.toPlainHandler(h3.createApp().use(router))

async function call(method: string, path: string, auth: unknown, body?: unknown) {
  const response = await handle({
    method,
    path,
    context: { auth },
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  return { status: response.status, data: JSON.parse(String(response.body)) }
}

type Row = Record<string, any>
type Store = { reports: Row[], executions: Row[], notes: Row[] }

function mockAws(t: TestContext, store: Store) {
  const overrides: Record<string, string | undefined> = {
    AWS_GOVCLOUD_ACCESS_KEY_ID: 'test-govcloud-key',
    AWS_GOVCLOUD_SECRET_ACCESS_KEY: 'test-govcloud-secret',
    AWS_GOVCLOUD_REGION: 'us-gov-west-1',
    AWS_COMMERCIAL_ACCESS_KEY_ID: 'test-commercial-key',
    AWS_COMMERCIAL_SECRET_ACCESS_KEY: 'test-commercial-secret',
    AWS_COMMERCIAL_REGION: 'us-east-1',
    DYNAMODB_CONFIG: '{}',
    ADMIN_BYPASS: undefined,
    SCHEDULED_REPORTS_TABLE: 'test-scheduled-reports',
    REPORT_EXECUTIONS_TABLE: 'test-report-executions',
    ACCOUNT_NOTES_TABLE: 'test-account-notes'
  }
  const saved = Object.keys(overrides).map(name => [name, process.env[name]] as const)
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = value
  }
  const reset = () => { clearClientCache(); clearConfigCache(); clearAllAdminCache() }
  reset()
  t.after(() => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
    reset()
  })
  t.mock.method(STSClient.prototype, 'send', async () => ({
    Credentials: {
      AccessKeyId: 'test-assumed-key',
      SecretAccessKey: 'test-assumed-secret',
      SessionToken: 'test-session',
      Expiration: new Date(Date.now() + 3_600_000)
    }
  }))
  const commands: { name: string, input: any }[] = []
  const toItem = (row: Row) => marshall(row, { removeUndefinedValues: true })
  t.mock.method(DynamoDBClient.prototype, 'send', async (command: any) => {
    const name = command.constructor.name as string
    const input = command.input
    commands.push({ name, input })
    const values = input.ExpressionAttributeValues ? unmarshall(input.ExpressionAttributeValues) : {}
    if (name === 'QueryCommand') {
      let rows: Row[]
      if (input.TableName === 'test-account-notes') {
        rows = store.notes.filter(row => row.accountId === values[':accountId'])
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) * (input.ScanIndexForward ? 1 : -1))
      } else if (input.TableName === 'test-report-executions') {
        rows = store.executions.filter(row => row.reportId === values[':reportId'])
      } else {
        rows = store.reports.filter(row => row.reportId === values[':reportId'])
      }
      return { Items: rows.slice(0, input.Limit ?? rows.length).map(toItem) }
    }
    if (name === 'ScanCommand') {
      let rows = store.reports
      if (values[':userId'] !== undefined) rows = rows.filter(row => row.createdBy === values[':userId'])
      if (values[':status'] !== undefined) rows = rows.filter(row => row.status === values[':status'])
      return { Items: rows.map(toItem) }
    }
    if (name === 'PutItemCommand') {
      const row = unmarshall(input.Item)
      if (input.TableName === 'test-scheduled-reports') {
        store.reports = store.reports.filter(r => r.reportId !== row.reportId).concat(row)
      }
      return {}
    }
    if (name === 'DeleteItemCommand') {
      const key = unmarshall(input.Key)
      store.reports = store.reports.filter(r => r.reportId !== key.reportId)
      return {}
    }
    throw new Error(`Unexpected DynamoDB command ${name}`)
  })
  return {
    commands,
    writes: () => commands.filter(c => ['PutItemCommand', 'DeleteItemCommand', 'UpdateItemCommand'].includes(c.name))
  }
}

function report(overrides: Row = {}): Row {
  return {
    reportId: 'rpt-1',
    reportName: 'Monthly costs',
    description: 'Team spend',
    reportType: 'cost',
    createdBy: OWNER,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    status: 'active',
    recipients: [OWNER],
    reportConfig: { format: 'pdf', timeRange: 'last_month' },
    schedule: { frequency: 'daily', time: '09:00', timezone: 'UTC' },
    emailTemplate: { subject: 'Costs', body: '', isCustom: false },
    nextRunTime: '2099-01-01T09:00:00.000Z',
    runCount: 2,
    userIdStatus: `${OWNER}#active`,
    ...overrides
  }
}
const emptyStore = (overrides: Partial<Store> = {}): Store => ({ reports: [], executions: [], notes: [], ...overrides })

// ---------------------------------------------------------------------------
// GET /api/scheduled-reports/:id
// ---------------------------------------------------------------------------

test('GET report: 401 without a user, 404 when missing, 403 for a non-owner', async (t) => {
  const aws = mockAws(t, emptyStore({ reports: [report()] }))
  assert.equal((await call('GET', '/api/scheduled-reports/rpt-1', undefined)).status, 401)
  assert.equal((await call('GET', '/api/scheduled-reports/rpt-1', { isAuthenticated: false })).status, 401)
  assert.equal((await call('GET', '/api/scheduled-reports/missing', owner)).status, 404)
  const denied = await call('GET', '/api/scheduled-reports/rpt-1', other)
  assert.equal(denied.status, 403)
  assert.equal(JSON.stringify(denied.data).includes('Monthly costs'), false)
  assert.equal(aws.writes().length, 0)
})

test('GET report: owner and admin receive the report in a success envelope', async (t) => {
  mockAws(t, emptyStore({ reports: [report()] }))
  for (const auth of [owner, admin]) {
    const res = await call('GET', '/api/scheduled-reports/rpt-1', auth)
    assert.equal(res.status, 200)
    assert.equal(res.data.success, true)
    assert.equal(res.data.data.reportId, 'rpt-1')
    assert.deepEqual(res.data.data.recipients, [OWNER])
    assert.deepEqual(res.data.data.schedule, { frequency: 'daily', time: '09:00', timezone: 'UTC' })
  }
})

// ---------------------------------------------------------------------------
// DELETE /api/scheduled-reports/:id
// ---------------------------------------------------------------------------

test('DELETE report: a non-owner is refused and nothing is deleted', async (t) => {
  const store = emptyStore({ reports: [report()] })
  const aws = mockAws(t, store)
  assert.equal((await call('DELETE', '/api/scheduled-reports/rpt-1', other)).status, 403)
  assert.equal((await call('DELETE', '/api/scheduled-reports/rpt-1', undefined)).status, 401)
  assert.equal(aws.writes().length, 0)
  assert.equal(store.reports.length, 1)
})

test('DELETE report: owner deletes by the full table key (reportId + createdAt)', async (t) => {
  const store = emptyStore({ reports: [report()] })
  const aws = mockAws(t, store)
  const res = await call('DELETE', '/api/scheduled-reports/rpt-1', owner)
  assert.equal(res.status, 200)
  assert.deepEqual(res.data, { success: true, message: 'Report deleted successfully' })
  const deletes = aws.writes()
  assert.equal(deletes.length, 1)
  assert.equal(deletes[0].name, 'DeleteItemCommand')
  assert.equal(deletes[0].input.TableName, 'test-scheduled-reports')
  assert.deepEqual(unmarshall(deletes[0].input.Key), { reportId: 'rpt-1', createdAt: '2026-11-01T00:00:00.000Z' })
})

test('DELETE report: an admin may delete another user\'s report', async (t) => {
  const store = emptyStore({ reports: [report()] })
  mockAws(t, store)
  assert.equal((await call('DELETE', '/api/scheduled-reports/rpt-1', admin)).status, 200)
  assert.equal(store.reports.length, 0)
})

// ---------------------------------------------------------------------------
// PATCH /api/scheduled-reports/:id/pause
// ---------------------------------------------------------------------------

test('PATCH pause: access is checked before the body and non-owners write nothing', async (t) => {
  const aws = mockAws(t, emptyStore({ reports: [report()] }))
  assert.equal((await call('PATCH', '/api/scheduled-reports/rpt-1/pause', other, { pause: true })).status, 403)
  assert.equal((await call('PATCH', '/api/scheduled-reports/missing/pause', owner, { pause: true })).status, 404)
  assert.equal(aws.writes().length, 0)
})

test('PATCH pause: pause must be a boolean', async (t) => {
  const aws = mockAws(t, emptyStore({ reports: [report()] }))
  for (const body of [{}, { pause: 'true' }, { pause: 1 }, { pause: null }]) {
    const res = await call('PATCH', '/api/scheduled-reports/rpt-1/pause', owner, body)
    assert.equal(res.status, 400, JSON.stringify(body))
  }
  assert.equal(aws.writes().length, 0)
})

test('PATCH pause: pausing writes status and the user/status index key, keeping ownership', async (t) => {
  const store = emptyStore({ reports: [report()] })
  const aws = mockAws(t, store)
  const res = await call('PATCH', '/api/scheduled-reports/rpt-1/pause', owner, { pause: true })
  assert.equal(res.status, 200)
  assert.equal(res.data.message, 'Report paused')
  assert.equal(res.data.data.status, 'paused')
  const put = unmarshall(aws.writes()[0].input.Item)
  assert.equal(put.status, 'paused')
  assert.equal(put.userIdStatus, `${OWNER}#paused`)
  assert.equal(put.createdBy, OWNER)
  assert.equal(put.createdAt, '2026-11-01T00:00:00.000Z')
  assert.equal(put.runCount, 2)
})

test('PATCH pause: resuming a report whose next run already passed reschedules it into the future', async (t) => {
  const store = emptyStore({ reports: [report({ status: 'paused', userIdStatus: `${OWNER}#paused`, nextRunTime: '2020-01-01T09:00:00.000Z' })] })
  mockAws(t, store)
  const res = await call('PATCH', '/api/scheduled-reports/rpt-1/pause', admin, { pause: false })
  assert.equal(res.status, 200)
  assert.equal(res.data.message, 'Report resumed')
  assert.equal(res.data.data.status, 'active')
  assert.equal(res.data.data.userIdStatus, `${OWNER}#active`)
  assert.ok(new Date(res.data.data.nextRunTime).getTime() > Date.now())
})

// ---------------------------------------------------------------------------
// POST /api/scheduled-reports/:id/duplicate
// ---------------------------------------------------------------------------

test('POST duplicate: non-owners cannot copy someone else\'s report', async (t) => {
  const aws = mockAws(t, emptyStore({ reports: [report()] }))
  assert.equal((await call('POST', '/api/scheduled-reports/rpt-1/duplicate', other)).status, 403)
  assert.equal((await call('POST', '/api/scheduled-reports/rpt-1/duplicate', undefined)).status, 401)
  assert.equal(aws.writes().length, 0)
})

test('POST duplicate: a non-admin cannot copy a report that mails other people', async (t) => {
  // An admin may have set extra recipients on the user's report; copying it must not
  // let the user create a new report that mails them.
  const aws = mockAws(t, emptyStore({ reports: [report({ recipients: [OWNER, OTHER] })] }))
  const res = await call('POST', '/api/scheduled-reports/rpt-1/duplicate', owner)
  assert.equal(res.status, 403)
  assert.equal(aws.writes().length, 0)
})

test('POST duplicate: a non-admin at the 10-report cap is refused', async (t) => {
  const reports = Array.from({ length: 10 }, (_, i) => report({ reportId: `rpt-${i + 1}`, createdAt: `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00.000Z` }))
  const aws = mockAws(t, emptyStore({ reports }))
  const res = await call('POST', '/api/scheduled-reports/rpt-1/duplicate', owner)
  assert.equal(res.status, 403)
  assert.equal(aws.writes().length, 0)
})

test('POST duplicate: owner gets a fresh active copy that keeps type, config and schedule', async (t) => {
  const source = report({ reportType: 'dataset', reportConfig: { datasets: ['ec2'], format: 'xlsx' }, status: 'paused', runCount: 9, lastRunStatus: 'failed' })
  const aws = mockAws(t, emptyStore({ reports: [source] }))
  const res = await call('POST', '/api/scheduled-reports/rpt-1/duplicate', owner)
  assert.equal(res.status, 200)
  const copy = res.data.data
  assert.notEqual(copy.reportId, 'rpt-1')
  assert.equal(copy.reportName, 'Copy of Monthly costs')
  assert.equal(copy.reportType, 'dataset')
  assert.deepEqual(copy.reportConfig, { datasets: ['ec2'], format: 'xlsx' })
  assert.deepEqual(copy.schedule, source.schedule)
  assert.equal(copy.createdBy, OWNER)
  assert.equal(copy.isAdmin, false)
  assert.equal(copy.status, 'active')
  assert.equal(copy.runCount, 0)
  assert.equal(copy.lastRunStatus, undefined)
  assert.equal(copy.userIdStatus, `${OWNER}#active`)
  const puts = aws.writes()
  assert.equal(puts.length, 1)
  assert.equal(unmarshall(puts[0].input.Item).reportId, copy.reportId)
})

test('POST duplicate: an admin copying a user\'s report becomes the owner of the copy', async (t) => {
  mockAws(t, emptyStore({ reports: [report({ recipients: [OWNER, OTHER] })] }))
  const res = await call('POST', '/api/scheduled-reports/rpt-1/duplicate', admin)
  assert.equal(res.status, 200)
  assert.equal(res.data.data.createdBy, ADMIN)
  assert.equal(res.data.data.isAdmin, true)
  assert.deepEqual(res.data.data.recipients, [OWNER, OTHER])
})

// ---------------------------------------------------------------------------
// GET /api/scheduled-reports/:id/history
// ---------------------------------------------------------------------------

test('GET history: only the owner or an admin can read execution history', async (t) => {
  const executions = [
    { reportId: 'rpt-1', executionId: 'e1', executionTime: '2026-12-01T09:00:00.000Z', status: 'success' },
    { reportId: 'rpt-1', executionId: 'e2', executionTime: '2026-12-02T09:00:00.000Z', status: 'failed' },
    { reportId: 'rpt-2', executionId: 'x', executionTime: '2026-12-03T09:00:00.000Z', status: 'success' }
  ]
  const aws = mockAws(t, emptyStore({ reports: [report()], executions }))
  assert.equal((await call('GET', '/api/scheduled-reports/rpt-1/history', other)).status, 403)
  assert.equal(aws.commands.some(c => c.input.TableName === 'test-report-executions'), false)

  const res = await call('GET', '/api/scheduled-reports/rpt-1/history?limit=5', owner)
  assert.equal(res.status, 200)
  assert.deepEqual(res.data.data.executions.map((e: Row) => e.executionId), ['e2', 'e1'])
  assert.equal(res.data.data.total, 2)
  const query = aws.commands.find(c => c.input.TableName === 'test-report-executions')!
  assert.equal(query.input.Limit, 5)
  assert.equal(query.input.ScanIndexForward, false)
})

// ---------------------------------------------------------------------------
// GET /api/scheduled-reports/list
// ---------------------------------------------------------------------------

test('GET list: 401 without a user, 400 without an email', async (t) => {
  mockAws(t, emptyStore())
  assert.equal((await call('GET', '/api/scheduled-reports/list', undefined)).status, 401)
  assert.equal((await call('GET', '/api/scheduled-reports/list', authFor(undefined))).status, 400)
})

test('GET list: returns only the caller\'s reports, newest first, with cursor paging', async (t) => {
  const reports = [
    report({ reportId: 'a', createdAt: '2026-10-01T00:00:00.000Z' }),
    report({ reportId: 'b', createdAt: '2026-12-01T00:00:00.000Z' }),
    report({ reportId: 'c', createdAt: '2026-11-01T00:00:00.000Z', status: 'paused' }),
    report({ reportId: 'theirs', createdBy: OTHER, createdAt: '2026-12-20T00:00:00.000Z' })
  ]
  const aws = mockAws(t, emptyStore({ reports }))
  const first = await call('GET', '/api/scheduled-reports/list?limit=2', owner)
  assert.equal(first.status, 200)
  assert.deepEqual(first.data.data.reports.map((r: Row) => r.reportId), ['b', 'c'])
  assert.equal(first.data.data.total, 3)
  assert.equal(first.data.data.nextCursor, '2')
  const scan = aws.commands.find(c => c.name === 'ScanCommand')!
  assert.equal(unmarshall(scan.input.ExpressionAttributeValues)[':userId'], OWNER)

  const second = await call('GET', '/api/scheduled-reports/list?limit=2&cursor=2', owner)
  assert.deepEqual(second.data.data.reports.map((r: Row) => r.reportId), ['a'])
  assert.equal(second.data.data.nextCursor, undefined)

  const paused = await call('GET', '/api/scheduled-reports/list?status=paused', owner)
  assert.deepEqual(paused.data.data.reports.map((r: Row) => r.reportId), ['c'])
})

test('GET list: even an admin sees only their own reports here', async (t) => {
  mockAws(t, emptyStore({ reports: [report()] }))
  const res = await call('GET', '/api/scheduled-reports/list', admin)
  assert.equal(res.status, 200)
  assert.deepEqual(res.data.data.reports, [])
})

// ---------------------------------------------------------------------------
// /api/accounts/:accountId/notes
// ---------------------------------------------------------------------------

const notes = [
  { noteId: 'n1', accountId: '111111111111', createdBy: ADMIN, createdAt: '2026-12-01T00:00:00.000Z', content: 'old', tags: [], mentionedUsers: [] },
  { noteId: 'n2', accountId: '111111111111', createdBy: ADMIN, createdAt: '2026-12-02T00:00:00.000Z', content: 'new', tags: ['ops'], mentionedUsers: [] },
  { noteId: 'n3', accountId: '222222222222', createdBy: ADMIN, createdAt: '2026-12-03T00:00:00.000Z', content: 'other account', tags: [], mentionedUsers: [] }
]

test('account notes: every notes route is admin-only and non-admins reach no table', async (t) => {
  const aws = mockAws(t, emptyStore({ notes }))
  for (const auth of [owner, undefined, { isAuthenticated: false }]) {
    const list = await call('GET', '/api/accounts/111111111111/notes', auth)
    assert.equal(list.status, 403)
    assert.deepEqual({ success: list.data.success, code: list.data.error.code }, { success: false, code: 'FORBIDDEN' })
    assert.equal((await call('POST', '/api/accounts/111111111111/notes', auth, { content: 'hi' })).status, 403)
    assert.equal((await call('POST', '/api/accounts/111111111111/notes.delete', auth, { noteId: 'n1' })).status, 403)
  }
  assert.equal(aws.commands.length, 0)
})

test('account notes: admins list one account\'s notes, newest first by default', async (t) => {
  const aws = mockAws(t, emptyStore({ notes }))
  const res = await call('GET', '/api/accounts/111111111111/notes', admin)
  assert.equal(res.status, 200)
  assert.equal(res.data.success, true)
  assert.deepEqual(res.data.data.map((n: Row) => n.noteId), ['n2', 'n1'])
  assert.equal(res.data.metadata.count, 2)
  const query = aws.commands[0].input
  assert.equal(query.TableName, 'test-account-notes')
  assert.equal(query.IndexName, 'AccountIdIndex')
  assert.equal(query.Limit, 50)
  assert.equal(query.ScanIndexForward, false)
})

test('account notes: limit is clamped to 1..200 and sortOrder accepts only asc', async (t) => {
  const aws = mockAws(t, emptyStore({ notes }))
  const cases: [string, number, boolean][] = [
    ['?limit=1000&sortOrder=asc', 200, true],
    ['?limit=0', 50, false],
    ['?limit=-5&sortOrder=ASC', 50, false],
    ['?limit=abc&sortOrder=desc', 50, false],
    ['?limit=7', 7, false]
  ]
  for (const [query, limit, forward] of cases) {
    const before = aws.commands.length
    const res = await call('GET', `/api/accounts/111111111111/notes${query}`, admin)
    assert.equal(res.status, 200, query)
    const input = aws.commands[before].input
    assert.equal(input.Limit, limit, query)
    assert.equal(input.ScanIndexForward, forward, query)
  }
  const asc = await call('GET', '/api/accounts/111111111111/notes?sortOrder=asc', admin)
  assert.deepEqual(asc.data.data.map((n: Row) => n.noteId), ['n1', 'n2'])
})

// ---------------------------------------------------------------------------
// POST /api/accounts/:accountId/tag-config
// ---------------------------------------------------------------------------

test('tag config: malformed bodies are rejected with 400 before any write', async (t) => {
  const aws = mockAws(t, emptyStore())
  const bad: [unknown, RegExp][] = [
    [{}, /importantTags must be an array/],
    [{ importantTags: 'Project' }, /importantTags must be an array/],
    [{ importantTags: ['Project', 7] }, /only strings/],
    [{ importantTags: [], defaultGroupByTag: 5 }, /defaultGroupByTag must be a string/],
    [{ importantTags: [], tagDescriptions: ['x'] }, /tagDescriptions must be an object/],
    [{ importantTags: [], tagDescriptions: { Project: 1 } }, /tagDescriptions must be an object/],
    [{ importantTags: [], tagValueAliases: 'x' }, /tagValueAliases must be an object/]
  ]
  for (const [body, message] of bad) {
    const res = await call('POST', '/api/accounts/111111111111/tag-config', owner, body)
    assert.equal(res.status, 400, JSON.stringify(body))
    assert.equal(res.data.error.code, 'BAD_REQUEST')
    assert.match(res.data.error.message, message)
  }
  assert.equal(aws.writes().length, 0)
})

test('tag config: a valid body is stored under the account with the editor recorded', async (t) => {
  const aws = mockAws(t, emptyStore())
  const res = await call('POST', '/api/accounts/111111111111/tag-config', owner, {
    importantTags: ['Project', 'Owner'],
    defaultGroupByTag: '',
    tagDescriptions: { Project: 'Billing project' },
    tagValueAliases: null,
    updatedBy: 'forged@example.test',
    accountId: '999999999999'
  })
  assert.equal(res.status, 200)
  assert.deepEqual(res.data.data.importantTags, ['Project', 'Owner'])
  assert.equal(res.data.data.defaultGroupByTag, undefined)
  assert.deepEqual(res.data.data.tagValueAliases, {})
  assert.equal(res.data.data.updatedBy, OWNER)
  const put = aws.writes()[0]
  assert.equal(put.name, 'PutItemCommand')
  const item = unmarshall(put.input.Item)
  assert.equal(item.accountId, '111111111111')
  assert.equal(item.updatedBy, OWNER)
  assert.deepEqual(item.tagDescriptions, { Project: 'Billing project' })
})
