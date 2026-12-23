import assert from 'node:assert/strict'
import test from 'node:test'
import { sortBudgetOverviewRows } from '../../app/utils/budget-alerts-overview'

const rows = [
  { accountId: '1', accountName: 'Bravo', currentSpend: 50, status: 'warning', alertsThisMonth: 0, hasOverspend: false },
  { accountId: '2', accountName: 'alpha', currentSpend: 500, status: 'critical', alertsThisMonth: 3, hasOverspend: true },
  { accountId: '3', accountName: 'Charlie', currentSpend: 5, status: 'healthy', alertsThisMonth: 0, hasOverspend: true },
  { accountId: '4', accountName: 'Delta', status: 'healthy', alertsThisMonth: 1, hasOverspend: false }
]

const ids = (list: typeof rows) => list.map(r => r.accountId)

test('sorts the whole list by numeric columns, missing values last when descending', () => {
  assert.deepEqual(ids(sortBudgetOverviewRows(rows, [{ id: 'currentSpend', desc: true }])), ['2', '1', '3', '4'])
  assert.deepEqual(ids(sortBudgetOverviewRows(rows, [{ id: 'currentSpend', desc: false }])), ['4', '3', '1', '2'])
})

test('alert status and health sort by what the cells display', () => {
  assert.deepEqual(ids(sortBudgetOverviewRows(rows, [{ id: 'alertStatus', desc: true }])), ['2', '4', '3', '1'])
  assert.deepEqual(ids(sortBudgetOverviewRows(rows, [{ id: 'health', desc: true }])), ['2', '1', '3', '4'])
})

test('account name sorts case-insensitively; no sorting keeps input order', () => {
  assert.deepEqual(ids(sortBudgetOverviewRows(rows, [{ id: 'accountName', desc: false }])), ['2', '1', '3', '4'])
  assert.deepEqual(ids(sortBudgetOverviewRows(rows, [])), ['1', '2', '3', '4'])
})
