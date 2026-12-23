// Run in a US time zone: the bugs these guard against only show up west of UTC.
/* eslint-disable import/first -- TZ must be set before the date helpers are exercised */
process.env.TZ = 'America/Los_Angeles'

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  allocateByShare,
  isoDayLabel,
  isoDayOfMonth,
  isoDayOfWeek,
  isoDaysInMonth,
  postingMonthKey,
  projectedMonthEnd,
  sumForecastForYear,
  utcToday
} from '../../shared/utils/forecast-dates'
import { buildDailyForecastTail } from '../../app/utils/daily-forecast'
import { getForecastDateRange } from '../../server/utils/forecast-handler'

test('the test runs west of UTC, where local getters shift ISO dates back a day', () => {
  assert.equal(new Date('2026-12-01').getDate(), 30)
})

test('ISO day helpers read the calendar day regardless of time zone', () => {
  assert.equal(isoDayLabel('2026-12-01'), '12/1')
  assert.equal(isoDayLabel('2026-12-31'), '12/31')
  assert.equal(isoDayOfMonth('2026-12-01'), 1)
  assert.equal(isoDayOfWeek('2026-12-01'), 2) // Tuesday
  assert.equal(isoDayLabel(''), '')
})

test('month length comes from the date itself, including leap years', () => {
  assert.equal(isoDaysInMonth('2026-12-01'), 31)
  assert.equal(isoDaysInMonth('2027-02-01'), 28)
  assert.equal(isoDaysInMonth('2028-02-15'), 29)
  assert.equal(isoDaysInMonth('2026-11-01'), 30)
  assert.equal(isoDaysInMonth('bad'), null)
})

test('posting month does not overflow from the 29th-31st', () => {
  assert.equal(postingMonthKey('2026-01-29', 1), '2026-02-01')
  assert.equal(postingMonthKey('2026-01-30', 1), '2026-02-01')
  assert.equal(postingMonthKey('2026-01-31', 1), '2026-02-01')
  assert.equal(postingMonthKey('2026-03-31', 1), '2026-04-01')
  assert.equal(postingMonthKey('2026-10-31', 1), '2026-11-01')
  assert.equal(postingMonthKey('2026-12-31', 1), '2027-01-01')
  assert.equal(postingMonthKey('2026-05-01', 0), '2026-05-01')
})

function monthlyForecast(startIso: string, months: number, value: number) {
  const [y, m] = startIso.split('-').map(Number)
  return Array.from({ length: months }, (_, i) => ({
    TimePeriod: { Start: new Date(Date.UTC(y!, m! - 1 + i, 1)).toISOString().slice(0, 10) },
    MeanValue: String(value)
  }))
}

test('year-end forecast counts only months in the current calendar year', () => {
  // The data table's 12-month request in December covers next year only
  const december = getForecastDateRange('12-months', 1, new Date('2026-12-23T18:00:00Z'))!
  assert.equal(sumForecastForYear(monthlyForecast(december.startDate, 12, 10000), 2026), 0)
  // In mid-June it covers Jul 2026 - Jun 2027: six of those months are this year
  const june = getForecastDateRange('12-months', 1, new Date('2026-06-15T18:00:00Z'))!
  assert.equal(sumForecastForYear(monthlyForecast(june.startDate, 12, 10000), 2026), 60000)
  assert.equal(sumForecastForYear(undefined, 2026), 0)
  assert.equal(sumForecastForYear([{ TimePeriod: { Start: '2026-07-01' }, MeanValue: 'NaN' }], 2026), 0)
})

test('a forecast is shared across the accounts it was fetched for', () => {
  const accounts = [
    { accountId: 'A', weight: 1000 },
    { accountId: 'B', weight: 99000 }
  ]
  // Forecast fetched for A alone: A gets all of it, B none
  const scoped = allocateByShare(accounts, 500, new Set(['A']))
  assert.equal(scoped.get('A'), 500)
  assert.equal(scoped.has('B'), false)
  // No scope means org-wide: proportional across everyone
  const all = allocateByShare(accounts, 1000)
  assert.equal(all.get('A'), 10)
  assert.equal(all.get('B'), 990)
  // Nothing to divide by gives no allocation instead of NaN
  assert.equal(allocateByShare([{ accountId: 'A', weight: 0 }], 500).size, 0)
})

test('month-end projection adds month-to-date actual to the remainder forecast', () => {
  assert.equal(projectedMonthEnd(22000, 9000), 31000)
  assert.equal(projectedMonthEnd(22000, Number.NaN), 22000)
  assert.equal(projectedMonthEnd(22000, -5), 22000)
})

test('current month follows UTC, like the server forecast windows', () => {
  // June 30, 6 pm PDT is already July 1 in UTC
  const now = new Date('2026-07-01T01:00:00Z')
  assert.equal(now.getMonth(), 5)
  assert.deepEqual(utcToday(now), { year: 2026, month: 6, day: 1, daysInMonth: 31 })
  const remainder = getForecastDateRange('current-month-remainder', 1, now)!
  assert.equal(remainder.startDate.slice(5, 7), String(utcToday(now).month + 1).padStart(2, '0'))
})

test('daily forecast tail runs from today (UTC) through month end', () => {
  const now = new Date('2026-12-23T15:00:00Z')
  const byLabel = new Map<string, number>()
  for (let d = 23; d <= 31; d++) byLabel.set(isoDayLabel(`2026-12-${d}`), 1000)
  const tail = buildDailyForecastTail(byLabel, now)
  assert.equal(tail.currentDay, 23)
  assert.equal(tail.totalDaysInMonth, 31)
  assert.equal(tail.days[0]!.label, '12/23')
  assert.equal(tail.days.at(-1)!.label, '12/31')
  // 22 actual days of $1,000 plus nine forecast days = $31,000
  assert.equal(22000 + tail.days.reduce((sum, d) => sum + d.value, 0), 31000)
})
