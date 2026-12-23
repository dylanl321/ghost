import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getCurrentPeriodBudget,
  getInvoiceYearWindow,
  getMonthlyBudget,
  getPeriodBudget,
  getTimeframeBudgetFields,
  getTimeframeSpan,
  HISTORICAL_TIMEFRAMES,
  monthKeyToUtcDate,
  utcMonthKey
} from '../../shared/utils/budget-utils'
import { getRelativeDateRange } from '../../server/utils/date-helpers'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pep = (values: number[]) => JSON.stringify(Object.fromEntries(MONTHS.map((m, i) => [m, values[i] ?? 1])))
const at = (iso: string) => new Date(iso)

// Jan 1000, Feb 2000, Mar 3000, rest 1
const stepped = { pepBudget2026Monthly: pep([1000, 2000, 3000]) }

// ── #3: quarter/YTD pace is prorated month by month ──

test('quarter pace prorates each month by its own budget (Feb 15)', () => {
  const ref = at('2026-02-15T12:00:00Z')
  const fields = getTimeframeBudgetFields(stepped, 'thisQuarter', ref)
  assert.equal(fields.periodBudget, 3000) // Jan + all of Feb
  assert.equal(fields.paceToDateBudget, 1000 + 2000 * 14 / 28) // not 3000 × 45/59
})

test('page pace matches the dashboard API pace for the same timeframe', () => {
  for (const iso of ['2026-02-15T12:00:00Z', '2026-03-31T23:00:00Z', '2026-12-23T08:00:00Z']) {
    const ref = at(iso)
    for (const timeframe of ['thisQuarter', 'ytd'] as const) {
      const range = getRelativeDateRange(timeframe, ref)
      const server = getCurrentPeriodBudget(stepped, range.startDate, range.endDate, { referenceDate: ref })
      const page = getTimeframeBudgetFields(stepped, timeframe, ref)
      assert.equal(page.periodBudget, server.periodBudget, `${timeframe} ${iso} period`)
      assert.equal(page.paceToDateBudget, server.paceToDateBudget, `${timeframe} ${iso} pace`)
    }
  }
})

test('caption span covers the whole quarter / year, leap years included', () => {
  assert.deepEqual(getTimeframeSpan('thisQuarter', at('2026-02-15T12:00:00Z')), {
    startDate: '2026-01-01', toDate: '2026-02-15', endDate: '2026-04-01', elapsedDays: 45, totalDays: 90
  })
  assert.equal(getTimeframeSpan('thisQuarter', at('2028-02-15T12:00:00Z'))!.totalDays, 91)
  assert.equal(getTimeframeSpan('ytd', at('2026-12-23T12:00:00Z'))!.totalDays, 365)
  assert.equal(getTimeframeSpan('thisYear', at('2028-07-01T00:00:00Z'))!.totalDays, 366)
  assert.equal(getTimeframeSpan('thisMonth', at('2026-02-10T00:00:00Z'))!.totalDays, 28)
  assert.equal(getTimeframeSpan('lastMonth', at('2026-02-10T00:00:00Z')), null)
})

// ── #4: full current month is budgeted, also on the 1st ──

test('YTD budget on the 1st of a month includes the whole current month', () => {
  const feb1 = at('2026-02-01T08:00:00Z')
  const range = getRelativeDateRange('ytd', feb1) // [2026-01-01, 2026-02-01)
  const budget = getCurrentPeriodBudget(stepped, range.startDate, range.endDate, { referenceDate: feb1 })
  assert.equal(budget.periodBudget, 3000) // was 1000 via getPeriodBudget
  assert.equal(budget.paceToDateBudget, 1000) // all of January elapsed, no February day yet
  const feb2 = at('2026-02-02T08:00:00Z')
  const next = getRelativeDateRange('ytd', feb2)
  assert.equal(getCurrentPeriodBudget(stepped, next.startDate, next.endDate, { referenceDate: feb2 }).periodBudget, 3000)
})

test('this month on the 1st (empty CE range) still has a budget and zero pace', () => {
  const feb1 = at('2026-02-01T08:00:00Z')
  const range = getRelativeDateRange('thisMonth', feb1)
  assert.equal(range.startDate, range.endDate)
  const budget = getCurrentPeriodBudget(stepped, range.startDate, range.endDate, { referenceDate: feb1 })
  assert.equal(budget.periodBudget, 2000)
  assert.equal(budget.paceToDateBudget, 0)
  assert.equal(budget.source, 'pep-monthly')
})

test('current period budget agrees with getPeriodBudget once the month has started', () => {
  const ref = at('2026-03-10T00:00:00Z')
  const range = getRelativeDateRange('thisQuarter', ref)
  const current = getCurrentPeriodBudget(stepped, range.startDate, range.endDate, { referenceDate: ref })
  const legacy = getPeriodBudget(stepped, range.startDate, range.endDate, { referenceDate: ref, includeFullCurrentMonth: true })
  assert.deepEqual(current, legacy)
})

test('estimate-only accounts budget the current month on the 1st', () => {
  const account = { estimatedMonthlyCharge: '$3,100' }
  const mar1 = at('2026-03-01T01:00:00Z')
  const range = getRelativeDateRange('thisQuarter', mar1)
  const budget = getCurrentPeriodBudget(account, range.startDate, range.endDate, { referenceDate: mar1 })
  assert.equal(budget.periodBudget, 3100)
  assert.equal(budget.paceToDateBudget, 0)
  assert.equal(budget.source, 'estimated-monthly')
})

test('no budget data stays unavailable', () => {
  const ref = at('2026-02-01T08:00:00Z')
  // PEP starts in 2027, so a 2026 period has no budget (no backfill into history)
  const budget = getCurrentPeriodBudget({ pepBudget2027Monthly: pep([5]) }, '2026-01-01', '2026-02-01', { referenceDate: ref })
  assert.equal(budget.periodBudget, null)
  assert.equal(budget.paceToDateBudget, null)
  assert.equal(getCurrentPeriodBudget(undefined, '2026-01-01', '2026-02-01', { referenceDate: ref }).source, 'unavailable')
})

// ── #5: overview uses the selected month's budget ──

test('selected month resolves to that month\'s PEP budget, not today\'s', () => {
  const account = { pepBudget2026Monthly: pep([10, 20, 1000, 40, 50, 60, 70, 80, 90, 100, 110, 3000]) }
  assert.equal(monthKeyToUtcDate('2026-03').toISOString(), '2026-03-01T00:00:00.000Z')
  assert.equal(getMonthlyBudget(account, monthKeyToUtcDate('2026-03')), 1000)
  assert.equal(getMonthlyBudget(account, monthKeyToUtcDate('2026-12')), 3000)
})

// ── #7: no budget comparison for past timeframes ──

test('past timeframes carry a zero budget so nothing is compared', () => {
  for (const timeframe of HISTORICAL_TIMEFRAMES) {
    assert.deepEqual(getTimeframeBudgetFields(stepped, timeframe, at('2026-06-15T00:00:00Z')), { periodBudget: 0, paceToDateBudget: 0 })
  }
  // This month keeps the plain monthly budget (no override)
  assert.deepEqual(getTimeframeBudgetFields(stepped, 'thisMonth', at('2026-06-15T00:00:00Z')), {})
})

// ── #8: UTC month cutoffs ──

test('month keys use UTC, not the host time zone', () => {
  // 02:00 UTC on Aug 1 is still July 31 in the Americas
  assert.equal(utcMonthKey(at('2026-08-01T02:00:00Z')), '2026-08-01')
  assert.equal(utcMonthKey(at('2026-07-31T23:59:59Z')), '2026-07-01')
})

test('budget-vs-actual CE window and YTD cap are UTC and capped to the year', () => {
  assert.deepEqual(getInvoiceYearWindow(2026, at('2026-08-01T02:00:00Z')), {
    startDate: '2025-12-01', endDate: '2026-09-01', currentMonthKey: '2026-08-01', ytdMonthMax: '2026-08-01'
  })
  assert.deepEqual(getInvoiceYearWindow(2026, at('2026-12-31T23:30:00Z')), {
    startDate: '2025-12-01', endDate: '2027-01-01', currentMonthKey: '2026-12-01', ytdMonthMax: '2026-12-01'
  })
  // Past year: full window, YTD capped at December
  assert.deepEqual(getInvoiceYearWindow(2025, at('2026-03-10T00:00:00Z')), {
    startDate: '2024-12-01', endDate: '2026-01-01', currentMonthKey: '2026-03-01', ytdMonthMax: '2025-12-01'
  })
})
