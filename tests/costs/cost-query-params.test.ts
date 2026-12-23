import assert from 'node:assert/strict'
import test from 'node:test'
import {
  parseCostEnvironment,
  parseCostForecastMetric,
  parseCostGranularity,
  parseCostGroupBy,
  parseIntegerParam,
  parseReportYear
} from '../../server/utils/cost-query-params'

test('environment defaults to commercial and rejects unknown values', () => {
  assert.deepEqual(parseCostEnvironment(undefined), { value: 'commercial' })
  assert.deepEqual(parseCostEnvironment('govcloud'), { value: 'govcloud' })
  assert.ok(parseCostEnvironment('invalid').error)
  assert.ok(parseCostEnvironment('GovCloud').error)
})

test('granularity is optional, DAILY or MONTHLY only', () => {
  assert.deepEqual(parseCostGranularity(''), { value: undefined })
  assert.deepEqual(parseCostGranularity('DAILY'), { value: 'DAILY' })
  for (const bad of ['HOURLY', 'WEEKLY', 'monthly']) assert.ok(parseCostGranularity(bad).error, bad)
})

test('groupBy accepts Cost Explorer dimensions, listed extras and TAG:<key> when allowed', () => {
  assert.deepEqual(parseCostGroupBy(undefined), { value: undefined })
  assert.deepEqual(parseCostGroupBy('LINKED_ACCOUNT'), { value: 'LINKED_ACCOUNT' })
  assert.ok(parseCostGroupBy('NONE').error)
  assert.deepEqual(parseCostGroupBy('NONE', { extra: ['NONE'] }), { value: 'NONE' })
  assert.ok(parseCostGroupBy('TAG:Project').error)
  assert.deepEqual(parseCostGroupBy('TAG:Project', { allowTags: true }), { value: 'TAG:Project' })
  assert.ok(parseCostGroupBy('TAG:', { allowTags: true }).error)
  assert.ok(parseCostGroupBy('BOGUS', { allowTags: true }).error)
})

test('forecast metric defaults to UNBLENDED_COST and rejects unknown metrics', () => {
  assert.deepEqual(parseCostForecastMetric(undefined), { value: 'UNBLENDED_COST' })
  assert.deepEqual(parseCostForecastMetric('AMORTIZED_COST'), { value: 'AMORTIZED_COST' })
  assert.ok(parseCostForecastMetric('FOO').error)
})

test('integer params reject 0, partial numbers, negatives and decimals instead of defaulting', () => {
  const opts = { min: 1, max: 12, fallback: 1 }
  assert.deepEqual(parseIntegerParam(undefined, 'months', opts), { value: 1 })
  assert.deepEqual(parseIntegerParam('6', 'months', opts), { value: 6 })
  for (const bad of ['0', '13', '3x', '-1', '1.5', 'abc']) assert.ok(parseIntegerParam(bad, 'months', opts).error, bad)
})

test('report year defaults to the current UTC year and is bounded', () => {
  const now = new Date('2026-12-31T23:30:00Z')
  assert.deepEqual(parseReportYear(undefined, now), { value: 2026 })
  assert.deepEqual(parseReportYear('2025', now), { value: 2025 })
  assert.deepEqual(parseReportYear('2027', now), { value: 2027 })
  for (const bad of ['abc', '0', '2025abc', '-1', '2028', '2014']) assert.ok(parseReportYear(bad, now).error, bad)
})
