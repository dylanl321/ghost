import assert from 'node:assert/strict'
import test from 'node:test'
import {
  aggregateVmaasProjections,
  allocateVmaasActuals,
  assertValidVmaasMonth,
  mergeVmaasInstanceActuals,
  reportingMonthRange,
  isVmaasOwned,
  normalizeVmaasOperatingSystem,
  scheduledHoursForMonth,
  VMAAS_ACCOUNT_ID,
  VMAAS_BILLING_ACCOUNT_ID,
  VMAAS_INSTANCE_ACTUAL_METRICS,
  type VmaasServerCost
} from '../../server/utils/vmaas-costs'
import { getEC2PricingCacheKey, getEC2PricingFilters } from '../../server/utils/aws-pricing'
import { validateCostQuery } from '../../server/utils/cost-domain'
import { isAllowedVmaasCostPath } from '../../server/middleware/entra-auth'

test('instance actual metrics include UnblendedCost so the authoritative query validates', () => {
  // Regression: loadInstanceActuals previously requested only NetUnblendedCost,
  // which queryCostDataset rejects with "UnblendedCost is required...".
  assert.ok(VMAAS_INSTANCE_ACTUAL_METRICS.includes('UnblendedCost'))
  assert.ok(VMAAS_INSTANCE_ACTUAL_METRICS.includes('NetUnblendedCost'))
  assert.doesNotThrow(() => validateCostQuery({
    startDate: '2026-01-01',
    endDate: '2026-02-01',
    granularity: 'MONTHLY',
    metrics: [...VMAAS_INSTANCE_ACTUAL_METRICS]
  }))
  assert.throws(() => validateCostQuery({
    startDate: '2026-01-01',
    endDate: '2026-02-01',
    granularity: 'MONTHLY',
    metrics: ['NetUnblendedCost']
  }), /UnblendedCost is required/)
})

test('VMaaS pricing keys and filters distinguish Linux, RHEL, and Windows', () => {
  const keys = ['linux', 'rhel', 'windows'].map(os => getEC2PricingCacheKey(
    'govcloud', 'us-gov-west-1', 'm6i.large', os as 'linux' | 'rhel' | 'windows'
  ))
  assert.equal(new Set(keys).size, 3)
  assert.deepEqual(
    getEC2PricingFilters('m6i.large', 'AWS GovCloud (US-West)', 'rhel').find(filter => filter.Field === 'preInstalledSw'),
    { Type: 'TERM_MATCH', Field: 'preInstalledSw', Value: 'NA' }
  )
  assert.equal(
    getEC2PricingFilters('m6i.large', 'AWS GovCloud (US-West)', 'rhel').find(filter => filter.Field === 'operatingSystem')?.Value,
    'RHEL'
  )
  assert.equal(
    getEC2PricingFilters('m6i.large', 'AWS GovCloud (US-West)', 'windows').find(filter => filter.Field === 'operatingSystem')?.Value,
    'Windows'
  )
})

test('schedule runtime unions overlaps and includes overnight periods', () => {
  const result = scheduledHoursForMonth({
    name: 'overlap',
    timezone: 'UTC',
    periods: ['day', 'overlap', 'overnight']
  }, [
    { name: 'day', begintime: '09:00', endtime: '17:00', weekdays: 'mon-fri' },
    { name: 'overlap', begintime: '16:00', endtime: '18:00', weekdays: 'mon-fri' },
    { name: 'overnight', begintime: '22:00', endtime: '02:00', weekdays: 'fri' }
  ], new Date('2026-08-15T12:00:00Z'))

  // August 2026 has 21 weekdays and four Fridays: (21 * 9) + (4 * 4), plus the
  // 00:00-02:00 Aug 1 tail of the Friday July 31 overnight period.
  assert.equal(result.available, true)
  assert.equal(result.hours, 207)
  assert.equal(result.alwaysOnHours, 744)
})

test('unsupported one-sided scheduler periods are unavailable instead of guessed', () => {
  const result = scheduledHoursForMonth({ name: 'no-start', timezone: 'America/New_York', periods: ['stop'] }, [
    { name: 'stop', endtime: '17:00', weekdays: 'mon-fri' }
  ], new Date('2026-08-15T12:00:00Z'))
  assert.equal(result.available, false)
  assert.equal(result.hours, null)
  assert.match(result.reason || '', /unsupported definition/)
})

test('fixed account ownership requires both VMaaS identity tags', () => {
  assert.equal(VMAAS_ACCOUNT_ID, '650505514334')
  assert.equal(VMAAS_BILLING_ACCOUNT_ID, '871049984747')
  assert.equal(isVmaasOwned({ GDLZ_DeployedBy: 'shared-vpc-tenant', team_id: 'alpha', tenant_id: 'alpha-web' }), true)
  assert.equal(isVmaasOwned({ GDLZ_DeployedBy: 'shared-vpc-tenant', team_id: 'alpha' }), false)
  assert.equal(isVmaasOwned({ GDLZ_DeployedBy: 'other', team_id: 'alpha', tenant_id: 'alpha-web' }), false)
})

test('dedicated VMaaS scope is restricted to the two read-only paths', () => {
  assert.equal(isAllowedVmaasCostPath('/api/integrations/vmaas/costs', 'GET'), true)
  assert.equal(isAllowedVmaasCostPath('/api/integrations/vmaas/instances/i-12345678/cost', 'GET'), true)
  assert.equal(isAllowedVmaasCostPath('/api/costs/summary', 'GET'), false)
  assert.equal(isAllowedVmaasCostPath('/api/integrations/vmaas/costs', 'POST'), false)
})

test('operating systems map to pricing families', () => {
  assert.deepEqual(normalizeVmaasOperatingSystem({ PlatformDetails: 'Linux/UNIX' }, { OS: 'linux' }), { key: 'linux', label: 'Linux' })
  assert.deepEqual(normalizeVmaasOperatingSystem({ PlatformDetails: 'Red Hat Enterprise Linux' }, {}), { key: 'rhel', label: 'RHEL' })
  assert.deepEqual(normalizeVmaasOperatingSystem({ PlatformDetails: 'Windows' }, {}), { key: 'windows', label: 'Windows' })
})

test('fleet projection aggregation preserves unavailable server count', () => {
  const base: VmaasServerCost = {
    instance_id: 'i-12345678', name: 'one', team_id: 'alpha', department: 'Engineering',
    operating_system: 'Linux', instance_type: 'm6i.large', region: 'us-gov-west-1', state: 'running', schedule: 'workweek',
    compute_hourly_usd: 1, storage_monthly_usd: 10, scheduled_hours: 100,
    scheduled_monthly_usd: 110, always_on_hours: 744, always_on_monthly_usd: 754,
    schedule_savings_usd: 644, scheduled_estimate_available: true,
    actual_month_usd: 40, in_fleet: true
  }
  const result = aggregateVmaasProjections([
    base,
    { ...base, instance_id: 'i-abcdef12', scheduled_monthly_usd: null, always_on_monthly_usd: 100, schedule_savings_usd: null, scheduled_estimate_available: false }
  ])
  assert.deepEqual(result, {
    scheduled_monthly_usd: 110,
    always_on_monthly_usd: 854,
    schedule_savings_usd: 644,
    actual_month_usd: 80,
    unavailable_server_count: 1
  })
})

test('reporting month uses MTD for the current month and full closed months otherwise', () => {
  const now = new Date('2026-08-15T12:00:00Z')
  assert.deepEqual(reportingMonthRange(undefined, now), { start: '2026-08-01', end: '2026-08-15', closed: false })
  assert.deepEqual(reportingMonthRange('2026-07', now), { start: '2026-07-01', end: '2026-08-01', closed: true })
})

test('instance actuals keep terminated servers that billed during the month', () => {
  const live: VmaasServerCost = {
    instance_id: 'i-12345678', name: 'live', team_id: 'alpha', department: 'Engineering',
    operating_system: 'Linux', instance_type: 'm6i.large', region: 'us-gov-west-1', state: 'running', schedule: 'workweek',
    compute_hourly_usd: 1, storage_monthly_usd: 10, scheduled_hours: 100,
    scheduled_monthly_usd: 110, always_on_hours: 744, always_on_monthly_usd: 754,
    schedule_savings_usd: 644, scheduled_estimate_available: true, actual_month_usd: 0, in_fleet: true
  }
  const merged = mergeVmaasInstanceActuals([live], [
    { instance_id: 'i-12345678', tenant_id: 'alpha-web', actual_month_usd: 22.5 },
    { instance_id: 'i-deadbeef12', tenant_id: 'beta-web', actual_month_usd: 18.25 }
  ])
  assert.equal(merged.find(server => server.instance_id === 'i-12345678')?.actual_month_usd, 22.5)
  const gone = merged.find(server => server.instance_id === 'i-deadbeef12')
  assert.equal(gone?.in_fleet, false)
  assert.equal(gone?.state, 'terminated')
  assert.equal(gone?.actual_month_usd, 18.25)
})

test('allocated actuals reconcile tenant usage and the GDMS IT residual', () => {
  const result = allocateVmaasActuals({
    billableTotal: 100,
    proformaTotal: 80,
    groups: [
      { tenant_id: 'alpha-app', cost_center: 'DE100', billable_direct_usd: 30 },
      { tenant_id: 'beta-app', cost_center: 'DE200', billable_direct_usd: 20 }
    ]
  })
  assert.deepEqual(result.rows.map(row => row.allocated_proforma_usd), [24, 16])
  assert.equal(result.allocatedDirect, 40)
  assert.equal(result.sharedResidual, 40)
  assert.equal(result.reconciled, true)
})

test('allocated actuals retain signed credits', () => {
  const result = allocateVmaasActuals({
    billableTotal: 100,
    proformaTotal: 90,
    groups: [
      { tenant_id: 'alpha-app', cost_center: 'DE100', billable_direct_usd: 50 },
      { tenant_id: 'alpha-credit', cost_center: 'DE100', billable_direct_usd: -10 }
    ]
  })
  assert.deepEqual(result.rows.map(row => row.allocated_proforma_usd), [45, -9])
  assert.equal(result.sharedResidual, 54)
})

test('allocated actuals fail closed without a usable denominator or tagged usage', () => {
  assert.throws(() => allocateVmaasActuals({ billableTotal: 0, proformaTotal: 10, groups: [] }), /positive/)
  assert.throws(() => allocateVmaasActuals({ billableTotal: 10, proformaTotal: 10, groups: [] }), /no tenant-tagged/)
})

test('overnight periods include the after-midnight hours carried in from the previous month', () => {
  // Regression: the day loop started on the 1st, dropping 00:00-06:00 on June 1
  // that belongs to the May 31 22:00 period (234 h instead of 240 h).
  const result = scheduledHoursForMonth({ name: 'nights', timezone: 'UTC', periods: ['night'] }, [
    { name: 'night', begintime: '22:00', endtime: '06:00' }
  ], new Date('2026-06-15T12:00:00Z'))
  assert.equal(result.available, true)
  assert.equal(result.hours, 240)
  assert.equal(result.alwaysOnHours, 720)
})

test('nth-weekday and last-weekday tokens are unavailable instead of counted every week', () => {
  // Regression: "mon#1" counted every Monday (40 h) and "friL" every Friday (32 h).
  for (const weekdays of ['mon#1', 'friL', 'mon#1-fri', 'sunshine']) {
    const result = scheduledHoursForMonth({ name: 'nth', timezone: 'UTC', periods: ['p'] }, [
      { name: 'p', begintime: '09:00', endtime: '17:00', weekdays }
    ], new Date('2026-08-15T12:00:00Z'))
    assert.equal(result.available, false, weekdays)
    assert.equal(result.hours, null, weekdays)
  }
  const full = scheduledHoursForMonth({ name: 'names', timezone: 'UTC', periods: ['p'] }, [
    { name: 'p', begintime: '09:00', endtime: '17:00', weekdays: ['Monday', 'tues-thursday'] }
  ], new Date('2026-08-15T12:00:00Z'))
  // August 2026: 5 Mondays, 4 each of Tue/Wed/Thu -> 17 days * 8 h.
  assert.equal(full.hours, 136)
})

test('projection month follows the UTC billing month, not the schedule time zone', () => {
  // Regression: at 2026-12-01T03:00Z a New York schedule projected November (721 h).
  const reference = new Date('2026-12-01T03:00:00Z')
  const always = scheduledHoursForMonth({ name: 'always', timezone: 'UTC', periods: [] }, [], reference)
  const ny = scheduledHoursForMonth({ name: 'ny', timezone: 'America/New_York', periods: ['all'] }, [
    { name: 'all', begintime: '00:00', endtime: '24:00' }
  ], reference)
  assert.equal(always.alwaysOnHours, 744)
  assert.equal(ny.alwaysOnHours, 744)
  assert.equal(ny.hours, 744)

  // Local-clock periods are still clipped to UTC month bounds: New York
  // 09:00-17:00 weekdays in December 2026 is 23 weekdays * 8 h, all inside UTC December.
  const office = scheduledHoursForMonth({ name: 'office', timezone: 'America/New_York', periods: ['day'] }, [
    { name: 'day', begintime: '09:00', endtime: '17:00', weekdays: 'mon-fri' }
  ], reference)
  assert.equal(office.hours, 184)

  // New York 20:00-01:00 EST is 01:00Z-06:00Z the next UTC day, so UTC December
  // holds the nights that start Nov 30 through Dec 30 (31 nights); the Dec 31
  // night falls entirely in UTC January.
  const nights = scheduledHoursForMonth({ name: 'nights', timezone: 'America/New_York', periods: ['n'] }, [
    { name: 'n', begintime: '20:00', endtime: '01:00' }
  ], reference)
  assert.equal(nights.hours, 155)
})

test('DST transitions keep elapsed scheduled hours', () => {
  // March 2026 Sundays 01:00-03:00 New York: Mar 8 loses an hour -> 4*2 + 1.
  const march = scheduledHoursForMonth({ name: 'dst', timezone: 'America/New_York', periods: ['p'] }, [
    { name: 'p', begintime: '01:00', endtime: '03:00', weekdays: 'sun' }
  ], new Date('2026-03-15T12:00:00Z'))
  assert.equal(march.hours, 9)
  assert.equal(march.alwaysOnHours, 744)
})

test('allocation is not reconciled when tenant usage exceeds the billable total', () => {
  // Regression: shares summed to 120% with a -20 residual and reconciled=true.
  const result = allocateVmaasActuals({
    billableTotal: 100,
    proformaTotal: 100,
    groups: [
      { tenant_id: 'a', cost_center: 'DE1', billable_direct_usd: 70 },
      { tenant_id: 'b', cost_center: 'DE2', billable_direct_usd: 50 }
    ]
  })
  assert.equal(result.reconciled, false)
  assert.match(result.issues.join(' '), /exceeds the billable account total/)
})

test('allocation is not reconciled when a tenant has negative direct usage', () => {
  const result = allocateVmaasActuals({
    billableTotal: 100,
    proformaTotal: 90,
    groups: [
      { tenant_id: 'alpha-app', cost_center: 'DE100', billable_direct_usd: 50 },
      { tenant_id: 'alpha-credit', cost_center: 'DE100', billable_direct_usd: -10 }
    ]
  })
  assert.equal(result.reconciled, false)
  assert.match(result.issues.join(' '), /negative for alpha-credit\/DE100/)
})

test('allocated rows use largest-remainder rounding and sum exactly to the allocated total', () => {
  // Regression: 3 x 33.33 = 99.99 left a phantom 0.01 GDMS IT residual.
  const result = allocateVmaasActuals({
    billableTotal: 3,
    proformaTotal: 100,
    groups: [
      { tenant_id: 'a', cost_center: 'DE1', billable_direct_usd: 1 },
      { tenant_id: 'b', cost_center: 'DE1', billable_direct_usd: 1 },
      { tenant_id: 'c', cost_center: 'DE1', billable_direct_usd: 1 }
    ]
  })
  assert.deepEqual(result.rows.map(row => row.allocated_proforma_usd), [33.34, 33.33, 33.33])
  assert.equal(result.allocatedDirect, 100)
  assert.equal(result.sharedResidual, 0)
  assert.equal(result.reconciled, true)

  const uneven = allocateVmaasActuals({
    billableTotal: 1000,
    proformaTotal: 1234.57,
    groups: [
      { tenant_id: 'a', cost_center: 'DE1', billable_direct_usd: 123.456 },
      { tenant_id: 'b', cost_center: 'DE1', billable_direct_usd: 456.789 },
      { tenant_id: 'c', cost_center: 'DE1', billable_direct_usd: 101.01 }
    ]
  })
  const cents = uneven.rows.reduce((total, row) => total + Math.round(row.allocated_proforma_usd * 100), 0)
  assert.equal(cents, Math.round(uneven.allocatedDirect * 100))
  assert.equal(Math.round((uneven.allocatedDirect + uneven.sharedResidual) * 100), 123457)
})

test('future or malformed report months are rejected with a 400', () => {
  const now = new Date('2026-12-23T12:00:00Z')
  assert.doesNotThrow(() => assertValidVmaasMonth(undefined, now))
  assert.doesNotThrow(() => assertValidVmaasMonth('2026-12', now))
  assert.doesNotThrow(() => assertValidVmaasMonth('2026-01', now))
  for (const month of ['2027-01', '2026-13', 'Dec-2026']) {
    assert.throws(() => assertValidVmaasMonth(month, now), (error: any) => error?.statusCode === 400, month)
  }
})
