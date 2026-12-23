import assert from 'node:assert/strict'
import test from 'node:test'
import * as XLSX from 'xlsx'
import type { DataExportConfig } from '#shared/types/export'
import {
  createCurrentMonthSheet,
  createForecastSheet,
  createMonthlyBreakdownSheet,
  createProformaBillableComparisonSheets,
  createYearEndSummarySheet,
  isCurrentMonthTimeframe
} from '../../shared/utils/cost-sheet-builders'
import { buildXlsxBuffer } from '../../shared/utils/export/xlsx-workbook'
import { buildCombinedCSV } from '../../shared/utils/export/csv-content'
import { formatCellValue, formatCurrency as formatExportCurrency, formatDate, formatMonthLabel } from '../../shared/utils/export/format'
import { formatCurrency } from '../../app/utils/formatters'
import { formatCostValue } from '../../app/utils/cost-filters'

const rows = (sheet: any) => sheet.data as any[]

function withTimeZone<T>(tz: string, fn: () => T): T {
  const previous = process.env.TZ
  process.env.TZ = tz
  try { return fn() } finally {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  }
}

const comparisonRow = (overrides: Record<string, any> = {}) => ({
  accountId: '111111111111',
  accountName: 'Alpha',
  lob: 'LOB',
  department: 'D1',
  historicalYear: 2026,
  forecastYear: 2027,
  billableHistorical: 1000,
  proformaHistorical: 880,
  savingsHistorical: 120,
  savingsPercentHistorical: 12,
  billableForecast: 500,
  proformaForecast: 450,
  savingsForecast: 50,
  savingsPercentForecast: 10,
  // The comparison API keys months as YYYY-MM-01
  monthlyData: [{ month: '2026-01-01', billable: 100, proforma: 88, savings: 12, savingsPercent: 12 }],
  ...overrides
})

test('XLSX cells hold numbers, not formatted text', () => {
  const config: DataExportConfig = {
    title: 't',
    metadata: {},
    options: { includeMetadata: false },
    sheets: [{
      name: 'S',
      type: 'table',
      data: [{ name: 'A', cost: -1234.5, pct: 12.5, count: 3 }],
      columns: [
        { key: 'name', header: 'Name', format: 'text' },
        { key: 'cost', header: 'Cost', format: 'currency', decimals: 2 },
        { key: 'pct', header: 'Pct', format: 'percentage', decimals: 1 },
        { key: 'count', header: 'N', format: 'number', decimals: 0 }
      ]
    }]
  }
  const ws = XLSX.read(Buffer.from(buildXlsxBuffer(config)), { type: 'buffer', cellNF: true }).Sheets.S!
  assert.equal(ws.A2!.v, 'A')
  assert.equal(ws.B2!.t, 'n')
  assert.equal(ws.B2!.v, -1234.5)
  assert.equal(ws.C2!.t, 'n')
  assert.equal(ws.C2!.v, 0.125) // 12.5% for Excel's % format
  assert.equal(ws.C2!.z, '0.0%')
  assert.equal(ws.D2!.v, 3)
})

test('CSV output keeps its formatted strings', () => {
  const csv = buildCombinedCSV({
    title: 't',
    metadata: {},
    options: { includeMetadata: false },
    sheets: [{
      name: 'S',
      type: 'table',
      data: [{ cost: 1234.5, pct: 12.5 }],
      columns: [
        { key: 'cost', header: 'Cost', format: 'currency' },
        { key: 'pct', header: 'Pct', format: 'percentage', decimals: 1 }
      ]
    }]
  })
  assert.ok(csv.split('\n').includes('"$1,234.50",12.5%'))
})

test('proforma comparison month labels are valid and time-zone independent', () => {
  withTimeZone('America/New_York', () => {
    const sheets = createProformaBillableComparisonSheets([comparisonRow()])
    const monthRows = rows(sheets[0]).filter(r => r.metric === 'Billable').map(r => r.category)
    assert.deepEqual(monthRows, ['2026 TOTALS', '2027 FORECAST', 'Jan 2026'])
    assert.equal(sheets[1]!.columns![3]!.header, 'Jan 2026 Billable')
  })
})

test('proforma comparison Savings % is a percentage, not a currency amount', () => {
  const summary = createProformaBillableComparisonSheets([comparisonRow()])[0]!
  const savingsPct = rows(summary).find(r => r.category === '2026 TOTALS' && r.metric === 'Savings %')
  assert.equal(savingsPct.value, undefined)
  assert.equal(savingsPct.percent, 12)
  const percentColumn = summary.columns!.find(c => c.key === 'percent')!
  assert.equal(percentColumn.format, 'percentage')
  assert.equal(formatCellValue(savingsPct.percent, percentColumn), '12.0%')
})

test('proforma comparison headers follow the data years', () => {
  const account = createProformaBillableComparisonSheets([comparisonRow()])[2]!
  const headers = account.columns!.map(c => c.header)
  assert.ok(headers.includes('2026 Billable'))
  assert.ok(headers.includes('2027 Savings %'))
  assert.ok(!headers.some(h => h.includes('2025')))
  const grand = rows(account).at(-1)
  assert.equal(grand.billableHistorical, 1000)
  assert.equal(grand.savingsPercentForecast, 10)
})

test('forecast sheet month labels do not shift in US time zones', () => {
  withTimeZone('America/Los_Angeles', () => {
    const sheet = createForecastSheet({
      yearEndForecast: { forecast: { forecastResultsByTime: [{ TimePeriod: { Start: '2027-01-01' }, MeanValue: '5' }] } }
    } as any)!
    assert.equal(rows(sheet)[0].month, 'Jan 2027')
    assert.equal(formatMonthLabel('2026-12'), 'Dec 2026')
    assert.equal(formatDate('2026-01-01'), 'Jan 1, 2026')
  })
})

const scopedDataset = (overrides: Record<string, any> = {}): any => ({
  mode: 'billable',
  timeframe: 'thisMonth',
  accounts: ['B'],
  accountsList: [],
  analysis: { budgetAnalysis: { byAccount: [
    { accountId: 'A', actualCost: 900, budgetedCost: 1000 },
    { accountId: 'B', actualCost: 100, budgetedCost: 200 }
  ] } },
  forecast: { forecast: { total: { Amount: '50' } } },
  ...overrides
})

test('current month sheet only lists the selected accounts and gives them the scoped forecast', () => {
  const sheet = createCurrentMonthSheet(scopedDataset())!
  assert.deepEqual(rows(sheet).map(r => [r.accountId, r.totalCost, r.endOfMonthForecast]), [['B', 100, 150]])
})

test('current month sheet matches selections made with another account ID variant', () => {
  const sheet = createCurrentMonthSheet(scopedDataset({
    accounts: ['gov-B'],
    accountsList: [{ accountId: 'B', awsGovCloudAccountID: 'gov-B' }]
  }))!
  assert.deepEqual(rows(sheet).map(r => r.accountId), ['B'])
})

test('current month sheet uses the default cost scope when nothing is selected', () => {
  const sheet = createCurrentMonthSheet(scopedDataset({ accounts: [], costScopeAccounts: ['A'] }))!
  assert.deepEqual(rows(sheet).map(r => [r.accountId, r.endOfMonthForecast]), [['A', 950]])
})

test('YTD and full-year columns come from the ytd summary and only this year of forecast', () => {
  const now = new Date()
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth()
  const iso = (y: number, m: number) => new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)
  // 12 months of forecast starting next month, $10 each
  const periods = Array.from({ length: 12 }, (_, i) => ({ TimePeriod: { Start: iso(year, month + 1 + i) }, MeanValue: '10' }))
  const restOfYearMonths = 11 - month
  const sheet = createCurrentMonthSheet(scopedDataset({
    accounts: [],
    yearEndForecast: { forecast: { total: { Amount: '120' }, forecastResultsByTime: periods } },
    ytdSummary: { data: { accounts: [{ accountId: 'A', totalCost: 5000 }, { accountId: 'B', totalCost: 700 }] } }
  }))!
  const b = rows(sheet).find(r => r.accountId === 'B')
  assert.equal(b.ytdTotal, 700)
  // past months (700 - 100) + end of month (100 + 50 * 10%) + this year's future months * 10%
  assert.equal(Number(b.fullYearEstimate.toFixed(6)), Number((600 + 105 + restOfYearMonths * 10 * 0.1).toFixed(6)))
})

test('YTD comes from the proforma branch in proforma mode', () => {
  const sheet = createCurrentMonthSheet(scopedDataset({
    mode: 'proforma',
    ytdSummary: { data: { billable: { accounts: [{ accountId: 'B', totalCost: 999 }] }, proforma: { accounts: [{ accountId: 'B', totalCost: 400 }] } } }
  }))!
  assert.equal(rows(sheet)[0].ytdTotal, 400)
})

test('year-end GDMS forecast uses the same accounts as the projection', () => {
  const sheet = createYearEndSummarySheet(scopedDataset({
    historical: { monthlyBreakdown: [] },
    currentMonthOrgWide: { accounts: [{ accountId: 'A', totalCost: 900 }, { accountId: 'B', totalCost: 100 }] }
  }))!
  const value = (metric: string) => rows(sheet).find(r => r.metric === metric).value
  assert.equal(value('Year-End AWS Projection'), 150)
  assert.equal(value('Annual GDMS Forecast'), 2400)
  assert.equal(value('GDMS Forecast Variance'), -2250)
})

test('monthly breakdown sheet is built for the page\'s ytd timeframe with UTC month labels', () => {
  assert.ok(isCurrentMonthTimeframe('ytd'))
  assert.ok(isCurrentMonthTimeframe('yearToDate'))
  assert.ok(!isCurrentMonthTimeframe('lastMonth'))
  const sheet = withTimeZone('America/New_York', () => createMonthlyBreakdownSheet(scopedDataset({ timeframe: 'ytd', accounts: [] })))!
  assert.equal(rows(sheet).length, 12)
  assert.equal(rows(sheet)[0].month, `Jan ${new Date().getUTCFullYear()}`)
})

test('dashboard currency formatter: no negative zero, sign before symbol, rounded rollover', () => {
  assert.equal(formatCurrency(-0.004), '$0.00')
  assert.equal(formatCurrency(-0.001, 2), '$0.00')
  assert.equal(formatCurrency(-12.5), '-$12.50')
  assert.equal(formatCurrency(999.996), '$1.00k')
  assert.equal(formatCurrency(999_999.5), '$1.00m')
  assert.equal(formatCurrency(-2_500_000, { uppercase: true }), '-$2.50M')
  assert.equal(formatCurrency(1234.5, 2), '$1,234.50')
})

test('abbreviated cost formatter handles credits and rollovers', () => {
  assert.equal(formatCostValue(-0.4), '$0')
  assert.equal(formatCostValue(-1234.5), '-$1.2K')
  assert.equal(formatCostValue(-2_500_000), '-$2.5M')
  assert.equal(formatCostValue(999.6), '$1.0K')
  assert.equal(formatCostValue(999_950), '$1.0M')
  assert.equal(formatCostValue(12.5), '$13')
  assert.equal(formatCostValue(-0.001, 'full'), '$0.00')
  assert.equal(formatCostValue(-1234.5, 'full'), '-$1,234.50')
})

test('export currency formatter never prints -$0.00', () => {
  assert.equal(formatExportCurrency(-0.004), '$0.00')
  assert.equal(formatExportCurrency(-1234.567), '-$1,234.57')
})

test('PDF table cells use the same number format as CSV/XLSX', async () => {
  const { formatCellValue: formatPdfCell } = await import('../../shared/utils/pdf-generator')
  assert.equal(formatPdfCell(-500, { format: 'currency', decimals: 2 }), '-$500.00')
  assert.equal(formatPdfCell(1234567.891, { format: 'currency', decimals: 2 }), '$1,234,567.89')
  assert.equal(formatPdfCell(1234.4, { format: 'currency', decimals: 0 }), '$1,234')
  assert.equal(formatPdfCell(12.345, { format: 'percentage', decimals: 1 }), '12.3%')
  assert.equal(formatPdfCell(-0.001, { format: 'currency', decimals: 2 }), '$0.00')
  assert.equal(formatPdfCell('EC2', { format: 'text' }), 'EC2')
})

test('proforma exports read the proforma branch of the historical response', () => {
  // Regression: the sheets read historical.monthlyBreakdown, which in proforma mode sits under
  // historical.proforma, so every past month exported as $0.
  const year = new Date().getUTCFullYear()
  const breakdown = (scale: number) => ({ monthlyBreakdown: [{ month: `${year}-01`, cost: 1000 * scale }] })
  const sheet = createMonthlyBreakdownSheet(scopedDataset({
    timeframe: 'ytd',
    accounts: [],
    mode: 'proforma',
    historical: { data: { billable: breakdown(1.1), proforma: breakdown(1) } }
  }))!
  assert.equal(rows(sheet)[0].month, `Jan ${year}`)
  assert.equal(Object.values(rows(sheet)[0]).find(v => v === 1000), 1000)
})
