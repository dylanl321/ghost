/**
 * Shared Cost Sheet Builders
 * Creates standardized data sheets for cost exports
 * Used by both client and server to ensure identical PDF/Excel outputs
 */

import type { NormalizedDataset } from '~/types/costs'
import type {
  SheetConfig,
  ColumnConfig,
  ExportMetadata
} from '#shared/types/export'
import { formatMonthLabel } from './export/format'

/**
 * Format timeframe to human-readable text
 */
export function formatTimeframe(timeframe: string): string {
  const now = new Date()
  // UTC, matching Cost Explorer's billing months
  const monthName = now.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })

  const timeframeMap: Record<string, string> = {
    'thisMonth': `This Month (${monthName})`,
    'lastMonth': 'Last Month',
    'last3Months': 'Last 3 Months',
    'last6Months': 'Last 6 Months',
    'last12Months': 'Last 12 Months',
    'yearToDate': 'Year to Date',
    'ytd': 'Year to Date',
    'thisQuarter': 'This Quarter',
    'lastQuarter': 'Last Quarter',
    'last12months': 'Last 12 Months',
    'lastYear': 'Last Year'
  }

  return timeframeMap[timeframe] || timeframe
}

/**
 * Timeframes that include the current month. The costs page calls year to
 * date 'ytd'; scheduled reports call it 'yearToDate'.
 */
export function isCurrentMonthTimeframe(timeframe: string): boolean {
  return timeframe === 'thisMonth' || timeframe === 'yearToDate' || timeframe === 'ytd'
}

/**
 * Format scope to human-readable text
 */
export function formatScope(scope: string, count?: number): string {
  const scopeMap: Record<string, string> = {
    'org-wide': 'Organization-Wide (All Accounts)',
    'single-account': `Single Account`,
    'selected-accounts': `${count} Selected Accounts`,
    'department': 'Department View',
    'lob': 'Line of Business View'
  }

  return scopeMap[scope] || scope
}

/**
 * Every ID variant (standard, commercial, GovCloud) of the given account IDs,
 * so a selection made with one variant matches cost rows keyed by another.
 */
function expandAccountIds(ids: string[], accountsList: any[] = []): string[] {
  const expanded = new Set(ids.filter(Boolean))
  if (expanded.size === 0) return []
  for (const account of accountsList) {
    const variants = [
      account?.accountId,
      account?.awsStandardAccountID,
      account?.awsCommercialAccountID,
      account?.awsGovCloudAccountID,
      account?.govCloudAccountId
    ].filter(Boolean) as string[]
    if (variants.some(id => expanded.has(id))) variants.forEach(id => expanded.add(id))
  }
  return [...expanded]
}

/** Explicitly selected accounts (all ID variants); empty means organization-wide. */
function getSelectedAccountIds(dataset: NormalizedDataset): string[] {
  return expandAccountIds(dataset.accounts || [], dataset.accountsList || [])
}

/**
 * Accounts the forecast and current-month requests were scoped to: the
 * selection, or the default cost scope when nothing is selected. Sheets that
 * mix those responses with the (unscoped) budget analysis must use the same
 * scope, or a scoped forecast gets spread across every account.
 */
function getCostScopeAccountIds(dataset: NormalizedDataset): string[] {
  const ids = dataset.accounts?.length ? dataset.accounts : (dataset.costScopeAccounts || [])
  return expandAccountIds(ids, dataset.accountsList || [])
}

/** Unwrap `{ data }` and, for `{ billable, proforma }` payloads, pick the mode's branch. */
function unwrapForMode(raw: any, mode: string): any {
  const data = raw?.data ?? raw
  if (!data) return null
  if (data.billable || data.proforma) return data[mode] || data.billable || data
  return data
}

/** Sum of forecast periods in the current UTC year after the current month. */
function sumRestOfYearForecast(forecastResponse: any, today: Date = new Date()): number {
  const currentYear = today.getUTCFullYear()
  const currentMonthIndex = today.getUTCMonth()
  let total = 0
  for (const period of forecastResponse?.forecast?.forecastResultsByTime || []) {
    const dateStr = period?.TimePeriod?.Start || ''
    if (!dateStr) continue
    const date = new Date(dateStr.slice(0, 10) + 'T00:00:00Z')
    if (date.getUTCFullYear() === currentYear && date.getUTCMonth() > currentMonthIndex) {
      total += parseFloat(period?.MeanValue || '0') || 0
    }
  }
  return total
}

/**
 * Get account metadata (LOB, Department) from account object or accountsList
 */
function getAccountMetadata(account: any, accountsList: any[]) {
  // Check all possible field names for LOB
  const lob = account.linesOfBusiness ||
              account.lineOfBusiness ||
              account.lob ||
              account.LOB ||
              account.lineofbusiness || ''

  // Check all possible field names for Department (prefer PEP as source of truth)
  const department = account.pepDepartment ||
                     account.departmentNumber ||
                     account.department ||
                     account.dept ||
                     account.Department ||
                     account.departmentnumber || ''

  // If not found and accountsList is available, try to look up
  if ((!lob || !department) && accountsList && accountsList.length > 0) {
    const foundAccount = accountsList.find((acc: any) =>
      acc.accountId === account.accountId ||
      acc.awsStandardAccountID === account.accountId ||
      acc.awsCommercialAccountID === account.accountId
    )

    return {
      lob: lob || foundAccount?.linesOfBusiness || foundAccount?.lineOfBusiness || '',
      department: department || foundAccount?.pepDepartment || foundAccount?.departmentNumber || foundAccount?.department || '',
      accountName: account.accountName || foundAccount?.accountName || foundAccount?.projectName || foundAccount?.name || account.accountId
    }
  }

  return {
    lob,
    department,
    accountName: account.accountName || account.projectName || account.name || account.accountId
  }
}


/**
 * Create Current Month Summary Sheet
 */
export function createCurrentMonthSheet(dataset: NormalizedDataset): SheetConfig | null {
  // Get data from budgetAnalysis which has the actual cost and GDMS forecast data
  const analysisData = (dataset.analysis as any)?.data || dataset.analysis
  const allAccounts = analysisData?.budgetAnalysis?.byAccount || []

  // The analysis response is organization-wide; keep only the accounts the
  // forecast (and the user's selection) covers.
  const scopeIds = getCostScopeAccountIds(dataset)
  const byAccount = scopeIds.length > 0
    ? allAccounts.filter((acc: any) => scopeIds.includes(acc.accountId))
    : allAccounts

  if (byAccount.length === 0) return null

  // YTD per account comes from the period=ytd summary (same source as the page)
  const ytdSummaryData = unwrapForMode(dataset.ytdSummary, dataset.mode)
  const ytdByAccount = new Map<string, number>()
  for (const acc of ytdSummaryData?.accounts || []) {
    if (acc?.accountId) ytdByAccount.set(acc.accountId, Number(acc.totalCost) || 0)
  }

  // Get current month forecast data if available
  const forecastData = (dataset.forecast as any)?.data || dataset.forecast
  const totalCurrentCost = byAccount.reduce((sum: number, acc: any) => sum + (acc.actualCost || 0), 0)
  const totalForecastRemainder = forecastData?.forecast?.total?.Amount
    ? parseFloat(forecastData.forecast.total.Amount)
    : 0

  // Get year-end forecast if available
  const yearEndForecastData = (dataset.yearEndForecast as any)?.data || dataset.yearEndForecast
  // The year-end forecast covers the next 12 months; only this year's months
  // belong in a full-year estimate (same rule as the Year-End Summary sheet)
  const totalYearEndForecast = sumRestOfYearForecast(yearEndForecastData)

  const hasYtdData = ytdByAccount.size > 0
  const hasForecastData = totalForecastRemainder > 0 || totalYearEndForecast > 0

  const columns: any[] = [
    { key: 'accountId', header: 'Account ID', format: 'text', width: 20 },
    { key: 'accountName', header: 'Account Name', format: 'text', width: 30 },
    { key: 'department', header: 'Department', format: 'text', width: 15 },
    { key: 'lob', header: 'Line of Business', format: 'text', width: 20 },
    { key: 'totalCost', header: 'Current Cost', format: 'currency', decimals: 2, alignment: 'right', width: 15 },
    { key: 'budget', header: 'GDMS Forecast', format: 'currency', decimals: 2, alignment: 'right', width: 15 },
    { key: 'variance', header: 'Variance', format: 'currency', decimals: 2, alignment: 'right', width: 15 },
    { key: 'utilizationPct', header: 'Utilization %', format: 'percentage', decimals: 1, alignment: 'right', width: 12 }
  ]

  // Add forecast columns if data is available
  if (hasForecastData) {
    columns.push(
      { key: 'endOfMonthForecast', header: 'End of Month Forecast', format: 'currency', decimals: 2, alignment: 'right', width: 18 }
    )
  }

  if (hasYtdData) {
    columns.push(
      { key: 'ytdTotal', header: 'YTD Total', format: 'currency', decimals: 2, alignment: 'right', width: 15 }
    )
  }

  if (hasForecastData && hasYtdData) {
    columns.push(
      { key: 'fullYearEstimate', header: 'Full Year Estimate', format: 'currency', decimals: 2, alignment: 'right', width: 18 }
    )
  }

  const data = byAccount.map((account: any) => {
    const metadata = getAccountMetadata(account, dataset.accountsList || [])
    const totalCost = account.actualCost || 0
    const gdmsForecast = account.budgetedCost || account.budget || 0

    // Calculate proportional end of month forecast
    const proportion = totalCurrentCost > 0 ? totalCost / totalCurrentCost : 0
    const forecastRemainder = totalForecastRemainder * proportion
    const endOfMonthForecast = totalCost + forecastRemainder

    // Get YTD total (the ytd summary includes the current month)
    const ytdTotal = ytdByAccount.get(account.accountId) ?? totalCost

    // Calculate full year estimate: past months + end of month + future months
    const pastMonthsActual = ytdTotal - totalCost
    const futureMonthsForecast = totalYearEndForecast * proportion
    const fullYearEstimate = pastMonthsActual + endOfMonthForecast + futureMonthsForecast

    const rowData: any = {
      accountId: account.accountId,
      accountName: metadata.accountName,
      department: metadata.department,
      lob: metadata.lob,
      totalCost,
      budget: gdmsForecast,
      variance: totalCost - gdmsForecast,
      utilizationPct: gdmsForecast > 0 ? (totalCost / gdmsForecast) * 100 : 0
    }

    // Add forecast data if available
    if (hasForecastData) {
      rowData.endOfMonthForecast = endOfMonthForecast
    }

    if (hasYtdData) {
      rowData.ytdTotal = ytdTotal
    }

    if (hasForecastData && hasYtdData) {
      rowData.fullYearEstimate = fullYearEstimate
    }

    return rowData
  })

  // Sort by highest current cost first
  data.sort((a: any, b: any) => (b.totalCost || 0) - (a.totalCost || 0))

  return {
    name: 'Current Month Summary',
    type: 'table',
    description: hasYtdData || hasForecastData
      ? `Cost summary for ${formatTimeframe(dataset.timeframe)} (${dataset.mode} mode) with forecast data`
      : `Cost summary for ${formatTimeframe(dataset.timeframe)} (${dataset.mode} mode)`,
    data,
    columns,
    formatting: {
      headerStyle: {
        backgroundColor: '#1e40af',
        textColor: '#ffffff',
        bold: true
      },
      rowStyle: {
        alternateColors: true,
        evenRowColor: '#f9fafb',
        oddRowColor: '#ffffff'
      }
    }
  }
}


/**
 * createServicesSheet
 */
  export function createServicesSheet(dataset: NormalizedDataset): SheetConfig | null {
    if (!dataset.services) return null

    const servicesResponse = (dataset.services as any)?.data || dataset.services
    const isProformaMode = dataset.mode === 'proforma'

    // Extract service costs from resultsByTime
    let resultsByTime: any[] = []

    if (isProformaMode && servicesResponse?.proforma?.resultsByTime) {
      resultsByTime = servicesResponse.proforma.resultsByTime
    } else if (servicesResponse?.resultsByTime) {
      resultsByTime = servicesResponse.resultsByTime
    } else if (servicesResponse?.rawData?.resultsByTime) {
      resultsByTime = servicesResponse.rawData.resultsByTime
    }

    // Aggregate service costs
    const serviceMap = new Map<string, number>()

    resultsByTime.forEach((bucket: any) => {
      if (bucket.Groups) {
        bucket.Groups.forEach((g: any) => {
          const serviceName = g.Keys?.[0] || 'Unknown Service'
          const amount = parseFloat(g.Metrics?.UnblendedCost?.Amount || '0')
          serviceMap.set(serviceName, (serviceMap.get(serviceName) || 0) + amount)
        })
      }
    })

    if (serviceMap.size === 0) return null

    // Convert to array and sort
    const data = Array.from(serviceMap.entries())
      .map(([name, cost]) => ({
        serviceName: name.replace(/^AWS\s+/, ''),
        cost
      }))
      .sort((a, b) => b.cost - a.cost)

    const columns: ColumnConfig[] = [
      { key: 'serviceName', header: 'AWS Service', format: 'text', width: 40 },
      { key: 'cost', header: 'Total Cost', format: 'currency', decimals: 2, alignment: 'right', width: 20 }
    ]

    return {
      name: 'AWS Services Breakdown',
      type: 'table',
      description: 'Cost breakdown by AWS service',
      data,
      columns,
      formatting: {
        headerStyle: {
          backgroundColor: '#1e40af',
          textColor: '#ffffff',
          bold: true
        }
      }
    }
  }


/**
 * createHistoricalSheet
 */
  export function createHistoricalSheet(dataset: NormalizedDataset): SheetConfig | null {
    if (!dataset.historical) return null

    const historicalResponse = unwrapForMode(dataset.historical, dataset.mode) // proforma mode nests under .proforma
    const monthlyBreakdown = historicalResponse?.monthlyBreakdown || []

    if (monthlyBreakdown.length === 0) return null

    const columns: ColumnConfig[] = [
      { key: 'month', header: 'Month', format: 'text', width: 15 },
      { key: 'cost', header: 'Total Cost', format: 'currency', decimals: 2, alignment: 'right', width: 20 },
      { key: 'accountCount', header: 'Accounts', format: 'number', decimals: 0, alignment: 'right', width: 12 }
    ]

    const data = monthlyBreakdown.map((month: any) => {
      // Count unique accounts - check multiple possible structures
      let accountCount = 0

      if (month.accountBreakdown && Array.isArray(month.accountBreakdown)) {
        accountCount = month.accountBreakdown.length
      } else if (month.accounts && Array.isArray(month.accounts)) {
        accountCount = month.accounts.length
      } else if (dataset.accounts && dataset.accounts.length > 0) {
        // If filtered by accounts, use that count
        accountCount = dataset.accounts.length
      }

      return {
        month: month.month,
        cost: month.cost || 0,
        accountCount
      }
    })

    return {
      name: 'Historical Costs',
      type: 'table',
      description: 'Monthly cost history',
      data,
      columns,
      formatting: {
        headerStyle: {
          backgroundColor: '#1e40af',
          textColor: '#ffffff',
          bold: true
        },
        rowStyle: {
          alternateColors: true,
          evenRowColor: '#f9fafb',
          oddRowColor: '#ffffff'
        }
      }
    }
  }


/**
 * createCurrentMonthDetailSheet
 */
  export function createCurrentMonthDetailSheet(dataset: NormalizedDataset): SheetConfig | null {
    const currentMonthSummary = (dataset.currentMonthOrgWide as any)?.data || dataset.currentMonthOrgWide
    const currentForecast = (dataset.forecast as any)?.data || dataset.forecast
    const mode = dataset.mode

    if (!currentMonthSummary) return null

    const today = new Date()
    const currentMonthName = today.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    // Cost Explorer month-to-date runs through yesterday (UTC)
    const completedDays = today.getUTCDate() - 1

    // Get current month actual (MTD)
    let currentMonthActual = 0
    const selectedAccounts = getSelectedAccountIds(dataset)
    const filterBySelection = selectedAccounts.length > 0

    if (mode === 'proforma' && currentMonthSummary?.proforma?.accounts) {
      const accounts = currentMonthSummary.proforma.accounts
      if (filterBySelection) {
        currentMonthActual = accounts
          .filter((acc: any) => selectedAccounts.includes(acc.accountId))
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      } else {
        currentMonthActual = accounts
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      }
    } else if (currentMonthSummary?.accounts) {
      const accounts = currentMonthSummary.accounts
      if (filterBySelection) {
        currentMonthActual = accounts
          .filter((acc: any) => selectedAccounts.includes(acc.accountId))
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      } else {
        currentMonthActual = accounts
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      }
    }

    // Get remainder forecast
    let remainderForecast = 0
    if (currentForecast?.forecast?.total?.Amount) {
      remainderForecast = parseFloat(currentForecast.forecast.total.Amount)
    }

    const endOfMonthProjection = currentMonthActual + remainderForecast

    const data = [
      { metric: 'Month-to-Date Actual', value: currentMonthActual, description: completedDays > 0 ? `Actual costs through day ${completedDays}` : 'No completed days yet this month' },
      { metric: 'Forecast to Month End', value: remainderForecast, description: 'Projected costs for remainder of month' },
      { metric: 'End-of-Month Projection', value: endOfMonthProjection, description: 'Total projected cost for the month' }
    ]

    const columns: ColumnConfig[] = [
      { key: 'metric', header: 'Metric', format: 'text', width: 30 },
      { key: 'value', header: 'Amount', format: 'currency', decimals: 2, alignment: 'right', width: 20 },
      { key: 'description', header: 'Description', format: 'text', width: 50 }
    ]

    return {
      name: 'Current Month Detail',
      type: 'table',
      description: `${currentMonthName} - Actual vs Forecast`,
      data,
      columns,
      formatting: {
        headerStyle: {
          backgroundColor: '#1e40af',
          textColor: '#ffffff',
          bold: true
        }
      }
    }
  }


/**
 * createMonthlyBreakdownSheet
 */
  export function createMonthlyBreakdownSheet(dataset: NormalizedDataset): SheetConfig | null {
    // Only show this for current timeframes, not historical ones
    if (!isCurrentMonthTimeframe(dataset.timeframe)) {
      return null
    }

    const historicalResponse = unwrapForMode(dataset.historical, dataset.mode) // proforma mode nests under .proforma
    const monthlyBreakdown = historicalResponse?.monthlyBreakdown || []
    const currentMonthSummary = (dataset.currentMonthOrgWide as any)?.data || dataset.currentMonthOrgWide
    const currentForecast = (dataset.forecast as any)?.data || dataset.forecast
    const yearEndForecast = (dataset.yearEndForecast as any)?.data || dataset.yearEndForecast
    const mode = dataset.mode

    // UTC, matching Cost Explorer's billing months
    const today = new Date()
    const currentYear = today.getUTCFullYear()
    const currentMonthIndex = today.getUTCMonth() // 0-11

    const selectedAccounts = getSelectedAccountIds(dataset)
    const filterBySelection = selectedAccounts.length > 0
    const usingFilteredHistorical = filterBySelection && !!dataset.historical

    // Build historical cost map
    const historicalCostMap = new Map<string, number>()
    monthlyBreakdown.forEach((month: any) => {
      const monthKey = month.month // Format: YYYY-MM
      if (!monthKey.startsWith(String(currentYear))) return // Only current year

      let cost = 0
      if (usingFilteredHistorical) {
        cost = month.cost || 0
      } else if (filterBySelection && month.accountBreakdown && Array.isArray(month.accountBreakdown)) {
        cost = month.accountBreakdown
          .filter((acc: any) => selectedAccounts.includes(acc.accountId))
          .reduce((sum: number, acc: any) => sum + (acc.cost || 0), 0)
      } else {
        cost = month.cost || 0
      }
      historicalCostMap.set(monthKey, cost)
    })

    // Get current month actual
    let currentMonthActual = 0
    if (mode === 'proforma' && currentMonthSummary?.proforma?.accounts) {
      const accounts = currentMonthSummary.proforma.accounts
      if (filterBySelection) {
        currentMonthActual = accounts
          .filter((acc: any) => selectedAccounts.includes(acc.accountId))
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      } else {
        currentMonthActual = accounts
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      }
    } else if (currentMonthSummary?.accounts) {
      const accounts = currentMonthSummary.accounts
      if (filterBySelection) {
        currentMonthActual = accounts
          .filter((acc: any) => selectedAccounts.includes(acc.accountId))
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      } else {
        currentMonthActual = accounts
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      }
    }

    // Get current month remainder forecast
    let remainderForecast = 0
    if (currentForecast?.forecast?.total?.Amount) {
      remainderForecast = parseFloat(currentForecast.forecast.total.Amount)
    }
    const currentMonthEndForecast = currentMonthActual + remainderForecast

    const columns: ColumnConfig[] = [
      { key: 'month', header: 'Month', format: 'text', width: 15 },
      { key: 'actual', header: 'Actual', format: 'currency', decimals: 2, alignment: 'right', width: 18 },
      { key: 'forecast', header: 'Forecast', format: 'currency', decimals: 2, alignment: 'right', width: 18 },
      { key: 'type', header: 'Type', format: 'text', width: 20 }
    ]

    const data: any[] = []

    // Build full year view
    for (let m = 0; m < 12; m++) {
      const monthKey = `${currentYear}-${String(m + 1).padStart(2, '0')}`
      const monthLabel = formatMonthLabel(monthKey)

      if (m < currentMonthIndex) {
        // Past months - use historical
        const actualCost = historicalCostMap.get(monthKey) || 0
        data.push({
          month: monthLabel,
          actual: actualCost,
          forecast: null,
          type: 'Complete'
        })
      } else if (m === currentMonthIndex) {
        // Current month - show both actual (MTD) and forecast (end of month)
        data.push({
          month: monthLabel,
          actual: currentMonthActual,
          forecast: currentMonthEndForecast,
          type: 'Current (MTD + Forecast)'
        })
      } else {
        // Future months - will be filled from year-end forecast
        data.push({
          month: monthLabel,
          actual: null,
          forecast: null,
          type: 'Future'
        })
      }
    }

    // Fill in future months from year-end forecast
    if (yearEndForecast?.forecast?.forecastResultsByTime) {
      yearEndForecast.forecast.forecastResultsByTime.forEach((period: any) => {
        const dateStr = period?.TimePeriod?.Start || ''
        if (!dateStr) return

        const date = new Date(dateStr + 'T00:00:00Z')
        const monthIndex = date.getUTCMonth()
        const year = date.getUTCFullYear()

        if (year === currentYear && monthIndex > currentMonthIndex) {
          const meanValue = parseFloat(period?.MeanValue || '0')
          if (data[monthIndex]) {
            data[monthIndex].forecast = meanValue
          }
        }
      })
    }

    return {
      name: 'Monthly Breakdown',
      type: 'table',
      description: `${currentYear} Full Year - Actuals and Forecasts`,
      data,
      columns,
      formatting: {
        headerStyle: {
          backgroundColor: '#1e40af',
          textColor: '#ffffff',
          bold: true
        },
        rowStyle: {
          alternateColors: true,
          evenRowColor: '#f9fafb',
          oddRowColor: '#ffffff'
        }
      }
    }
  }


/**
 * createForecastSheet
 */
  export function createForecastSheet(dataset: NormalizedDataset): SheetConfig | null {
    if (!dataset.yearEndForecast) return null

    const forecastResponse = (dataset.yearEndForecast as any)?.data || dataset.yearEndForecast
    const forecastByTime = forecastResponse?.forecast?.forecastResultsByTime || []

    if (forecastByTime.length === 0) return null

    const columns: ColumnConfig[] = [
      { key: 'month', header: 'Month', format: 'text', width: 15 },
      { key: 'forecastCost', header: 'Forecast Cost', format: 'currency', decimals: 2, alignment: 'right', width: 20 },
      { key: 'lowerBound', header: 'Lower Bound', format: 'currency', decimals: 2, alignment: 'right', width: 18 },
      { key: 'upperBound', header: 'Upper Bound', format: 'currency', decimals: 2, alignment: 'right', width: 18 }
    ]

    const data = forecastByTime.map((period: any) => {
      const monthLabel = formatMonthLabel(period?.TimePeriod?.Start || '')

      return {
        month: monthLabel,
        forecastCost: parseFloat(period?.MeanValue || '0'),
        lowerBound: period?.PredictionIntervalLowerBound
          ? parseFloat(period.PredictionIntervalLowerBound)
          : null,
        upperBound: period?.PredictionIntervalUpperBound
          ? parseFloat(period.PredictionIntervalUpperBound)
          : null
      }
    })

    return {
      name: 'Cost Forecast',
      type: 'table',
      description: 'Projected costs for upcoming months',
      data,
      columns,
      formatting: {
        headerStyle: {
          backgroundColor: '#1e40af',
          textColor: '#ffffff',
          bold: true
        }
      }
    }
  }


/**
 * createProformaBillableComparisonSheets
 * Creates three sheets: Summary, Monthly Detail, and Account Detail
 */
export function createProformaBillableComparisonSheets(
  data: any[]
): SheetConfig[] {
  const sheets: SheetConfig[] = []

  // Sheet 1: Summary Sheet (Year totals and month totals)
  const summarySheet = createProformaBillableSummarySheet(data)
  if (summarySheet) sheets.push(summarySheet)

  // Sheet 2: Monthly Detail Sheet (all accounts by month)
  const monthlyDetailSheet = createProformaBillableMonthlySheet(data)
  if (monthlyDetailSheet) sheets.push(monthlyDetailSheet)

  // Sheet 3: Account Detail Sheet (per-account breakdown with LOB grouping)
  const accountDetailSheet = createProformaBillableAccountSheet(data)
  if (accountDetailSheet) sheets.push(accountDetailSheet)

  return sheets
}

/**
 * Years the comparison covers. Rows carry them (from the API request); fall
 * back to last year + this year (UTC) for rows that don't.
 */
function comparisonYears(data: any[]): { historicalYear: number; forecastYear: number } {
  const currentYear = new Date().getUTCFullYear()
  const forecastYear = Number(data[0]?.forecastYear) || currentYear
  const historicalYear = Number(data[0]?.historicalYear) || forecastYear - 1
  return { historicalYear, forecastYear }
}

/**
 * Sheet 1: Summary Sheet - Year totals and month totals
 */
function createProformaBillableSummarySheet(data: any[]): SheetConfig | null {
  if (!data || data.length === 0) return null
  const { historicalYear, forecastYear } = comparisonYears(data)

  // Calculate overall totals
  let billableHistoricalTotal = 0
  let proformaHistoricalTotal = 0
  let billableForecastTotal = 0
  let proformaForecastTotal = 0

  data.forEach((account) => {
    billableHistoricalTotal += account.billableHistorical || 0
    proformaHistoricalTotal += account.proformaHistorical || 0
    billableForecastTotal += account.billableForecast || 0
    proformaForecastTotal += account.proformaForecast || 0
  })

  const savingsHistoricalTotal = billableHistoricalTotal - proformaHistoricalTotal
  const savingsForecastTotal = billableForecastTotal - proformaForecastTotal
  const savingsPercentHistorical = billableHistoricalTotal > 0
    ? (savingsHistoricalTotal / billableHistoricalTotal) * 100
    : 0
  const savingsPercentForecast = billableForecastTotal > 0
    ? (savingsForecastTotal / billableForecastTotal) * 100
    : 0

  // Build month-by-month totals
  const monthlyTotalsMap = new Map<string, { billable: number; proforma: number }>()

  data.forEach((account) => {
    account.monthlyData?.forEach((month: any) => {
      if (!monthlyTotalsMap.has(month.month)) {
        monthlyTotalsMap.set(month.month, { billable: 0, proforma: 0 })
      }
      const monthTotal = monthlyTotalsMap.get(month.month)!
      monthTotal.billable += month.billable || 0
      monthTotal.proforma += month.proforma || 0
    })
  })

  // Convert to sorted array
  const monthlyTotals = Array.from(monthlyTotalsMap.entries())
    .map(([month, totals]) => ({
      month,
      billable: totals.billable,
      proforma: totals.proforma,
      savings: totals.billable - totals.proforma,
      savingsPercent: totals.billable > 0
        ? ((totals.billable - totals.proforma) / totals.billable) * 100
        : 0
    }))
    .sort((a, b) => a.month.localeCompare(b.month))

  // Build summary data
  // Savings % goes in its own percentage column: in the Amount (currency)
  // column 12% would read as "$0.12"
  const summaryData: Array<{ category: string; metric: string; value?: number | null; percent?: number | null }> = [
    { category: `${historicalYear} TOTALS`, metric: 'Billable', value: billableHistoricalTotal },
    { category: `${historicalYear} TOTALS`, metric: 'Proforma', value: proformaHistoricalTotal },
    { category: `${historicalYear} TOTALS`, metric: 'Savings', value: savingsHistoricalTotal },
    { category: `${historicalYear} TOTALS`, metric: 'Savings %', percent: savingsPercentHistorical },
    { category: '', metric: '' }, // Spacer
    { category: `${forecastYear} FORECAST`, metric: 'Billable', value: billableForecastTotal },
    { category: `${forecastYear} FORECAST`, metric: 'Proforma', value: proformaForecastTotal },
    { category: `${forecastYear} FORECAST`, metric: 'Savings', value: savingsForecastTotal },
    { category: `${forecastYear} FORECAST`, metric: 'Savings %', percent: savingsPercentForecast },
    { category: '', metric: '' }, // Spacer
    { category: 'GRAND TOTAL', metric: `Billable (${historicalYear}+${forecastYear})`, value: billableHistoricalTotal + billableForecastTotal },
    { category: 'GRAND TOTAL', metric: `Proforma (${historicalYear}+${forecastYear})`, value: proformaHistoricalTotal + proformaForecastTotal },
    { category: 'GRAND TOTAL', metric: 'Total Savings', value: savingsHistoricalTotal + savingsForecastTotal }
  ]

  // Add monthly breakdown
  summaryData.push({ category: '', metric: '' }) // Spacer
  summaryData.push({ category: 'MONTHLY TOTALS', metric: '' }) // Header

  monthlyTotals.forEach((m) => {
    const monthLabel = formatMonthLabel(m.month)

    summaryData.push({ category: monthLabel, metric: 'Billable', value: m.billable })
    summaryData.push({ category: monthLabel, metric: 'Proforma', value: m.proforma })
    summaryData.push({ category: monthLabel, metric: 'Savings', value: m.savings })
    summaryData.push({ category: monthLabel, metric: 'Savings %', percent: m.savingsPercent })
  })

  const columns: ColumnConfig[] = [
    { key: 'category', header: 'Category', format: 'text', width: 25 },
    { key: 'metric', header: 'Metric', format: 'text', width: 30 },
    {
      key: 'value',
      header: 'Amount',
      format: 'currency',
      decimals: 2,
      alignment: 'right',
      width: 20
    },
    { key: 'percent', header: 'Savings %', format: 'percentage', decimals: 1, alignment: 'right', width: 12 }
  ]

  return {
    name: 'Summary',
    type: 'table',
    description: `Proforma vs Billable Summary - Year and Month Totals. ${historicalYear} shows actual costs. ${forecastYear} shows actual costs to date plus the AWS Cost Explorer forecast for the rest of the year.`,
    data: summaryData,
    columns,
    formatting: {
      headerStyle: {
        backgroundColor: '#1e40af',
        textColor: '#ffffff',
        bold: true
      },
      rowStyle: {
        alternateColors: true,
        evenRowColor: '#f9fafb',
        oddRowColor: '#ffffff'
      }
    }
  }
}

/**
 * Sheet 2: Monthly Detail - All accounts by month with LOB grouping
 */
function createProformaBillableMonthlySheet(data: any[]): SheetConfig | null {
  if (!data || data.length === 0) return null

  // Group by LOB
  const lobGroups = new Map<string, any[]>()

  data.forEach((account) => {
    const lob = account.lob || 'Unassigned'
    if (!lobGroups.has(lob)) {
      lobGroups.set(lob, [])
    }
    lobGroups.get(lob)!.push(account)
  })

  // Get all unique months across all accounts
  const allMonths = new Set<string>()
  data.forEach((account) => {
    account.monthlyData?.forEach((m: any) => allMonths.add(m.month))
  })
  const sortedMonths = Array.from(allMonths).sort()

  // Build columns: Account info + each month (Billable, Proforma, Savings)
  const columns: ColumnConfig[] = [
    { key: 'lob', header: 'LOB', format: 'text', width: 20 },
    { key: 'accountId', header: 'Account ID', format: 'text', width: 18 },
    { key: 'accountName', header: 'Account Name', format: 'text', width: 30 }
  ]

  // Add columns for each month
  sortedMonths.forEach((month) => {
    const monthLabel = formatMonthLabel(month)

    columns.push({
      key: `${month}_billable`,
      header: `${monthLabel} Billable`,
      format: 'currency',
      decimals: 2,
      alignment: 'right',
      width: 15
    })
    columns.push({
      key: `${month}_proforma`,
      header: `${monthLabel} Proforma`,
      format: 'currency',
      decimals: 2,
      alignment: 'right',
      width: 15
    })
    columns.push({
      key: `${month}_savings`,
      header: `${monthLabel} Savings`,
      format: 'currency',
      decimals: 2,
      alignment: 'right',
      width: 15
    })
  })

  // Build rows grouped by LOB
  const rows: any[] = []

  // Sort LOBs alphabetically
  const sortedLobs = Array.from(lobGroups.keys()).sort()

  sortedLobs.forEach((lob) => {
    const accounts = lobGroups.get(lob)!
    // Sort accounts by name within LOB
    accounts.sort((a, b) => a.accountName.localeCompare(b.accountName))

    accounts.forEach((account) => {
      const row: any = {
        lob: account.lob || 'Unassigned',
        accountId: account.accountId,
        accountName: account.accountName
      }

      // Build monthly data map for quick lookup
      const monthlyMap = new Map<string, any>()
      account.monthlyData?.forEach((m: any) => {
        monthlyMap.set(m.month, m)
      })

      // Fill in each month's data
      sortedMonths.forEach((month) => {
        const monthData = monthlyMap.get(month) || { billable: 0, proforma: 0, savings: 0 }
        row[`${month}_billable`] = monthData.billable
        row[`${month}_proforma`] = monthData.proforma
        row[`${month}_savings`] = monthData.savings
      })

      rows.push(row)
    })

    // Add LOB subtotal row
    const lobSubtotal: any = {
      lob: `${lob} SUBTOTAL`,
      accountId: '',
      accountName: ''
    }

    sortedMonths.forEach((month) => {
      let billableSum = 0
      let proformaSum = 0

      accounts.forEach((account) => {
        const monthData = account.monthlyData?.find((m: any) => m.month === month)
        if (monthData) {
          billableSum += monthData.billable || 0
          proformaSum += monthData.proforma || 0
        }
      })

      lobSubtotal[`${month}_billable`] = billableSum
      lobSubtotal[`${month}_proforma`] = proformaSum
      lobSubtotal[`${month}_savings`] = billableSum - proformaSum
    })

    rows.push(lobSubtotal)
  })

  return {
    name: 'Monthly Detail',
    type: 'table',
    description: 'Month-by-month comparison for all accounts grouped by LOB',
    data: rows,
    columns,
    formatting: {
      headerStyle: {
        backgroundColor: '#1e40af',
        textColor: '#ffffff',
        bold: true
      },
      rowStyle: {
        alternateColors: true,
        evenRowColor: '#f9fafb',
        oddRowColor: '#ffffff'
      }
    }
  }
}

/**
 * Sheet 3: Account Detail - Per-account yearly totals with LOB grouping
 */
function createProformaBillableAccountSheet(data: any[]): SheetConfig | null {
  if (!data || data.length === 0) return null
  const { historicalYear, forecastYear } = comparisonYears(data)

  // Group by LOB
  const lobGroups = new Map<string, any[]>()

  data.forEach((account) => {
    const lob = account.lob || 'Unassigned'
    if (!lobGroups.has(lob)) {
      lobGroups.set(lob, [])
    }
    lobGroups.get(lob)!.push(account)
  })

  const columns: ColumnConfig[] = [
    { key: 'lob', header: 'LOB', format: 'text', width: 20 },
    { key: 'accountId', header: 'Account ID', format: 'text', width: 18 },
    { key: 'accountName', header: 'Account Name', format: 'text', width: 30 },
    { key: 'billableHistorical', header: `${historicalYear} Billable`, format: 'currency', decimals: 2, alignment: 'right', width: 15 },
    { key: 'proformaHistorical', header: `${historicalYear} Proforma`, format: 'currency', decimals: 2, alignment: 'right', width: 15 },
    { key: 'savingsHistorical', header: `${historicalYear} Savings`, format: 'currency', decimals: 2, alignment: 'right', width: 15 },
    { key: 'savingsPercentHistorical', header: `${historicalYear} Savings %`, format: 'percentage', decimals: 1, alignment: 'right', width: 12 },
    { key: 'billableForecast', header: `${forecastYear} Billable`, format: 'currency', decimals: 2, alignment: 'right', width: 15 },
    { key: 'proformaForecast', header: `${forecastYear} Proforma`, format: 'currency', decimals: 2, alignment: 'right', width: 15 },
    { key: 'savingsForecast', header: `${forecastYear} Savings`, format: 'currency', decimals: 2, alignment: 'right', width: 15 },
    { key: 'savingsPercentForecast', header: `${forecastYear} Savings %`, format: 'percentage', decimals: 1, alignment: 'right', width: 12 }
  ]

  // Build rows grouped by LOB
  const rows: any[] = []

  // Sort LOBs alphabetically
  const sortedLobs = Array.from(lobGroups.keys()).sort()

  sortedLobs.forEach((lob) => {
    const accounts = lobGroups.get(lob)!
    // Sort accounts by name within LOB
    accounts.sort((a, b) => a.accountName.localeCompare(b.accountName))

    // Add account rows
    accounts.forEach((account) => {
      rows.push({
        lob: account.lob || 'Unassigned',
        accountId: account.accountId,
        accountName: account.accountName,
        billableHistorical: account.billableHistorical,
        proformaHistorical: account.proformaHistorical,
        savingsHistorical: account.savingsHistorical,
        savingsPercentHistorical: account.savingsPercentHistorical,
        billableForecast: account.billableForecast,
        proformaForecast: account.proformaForecast,
        savingsForecast: account.savingsForecast,
        savingsPercentForecast: account.savingsPercentForecast
      })
    })

    // Add LOB subtotal
    const lobSubtotal = {
      lob: `${lob} SUBTOTAL`,
      accountId: '',
      accountName: '',
      billableHistorical: accounts.reduce((sum, acc) => sum + (acc.billableHistorical || 0), 0),
      proformaHistorical: accounts.reduce((sum, acc) => sum + (acc.proformaHistorical || 0), 0),
      savingsHistorical: accounts.reduce((sum, acc) => sum + (acc.savingsHistorical || 0), 0),
      savingsPercentHistorical: 0,
      billableForecast: accounts.reduce((sum, acc) => sum + (acc.billableForecast || 0), 0),
      proformaForecast: accounts.reduce((sum, acc) => sum + (acc.proformaForecast || 0), 0),
      savingsForecast: accounts.reduce((sum, acc) => sum + (acc.savingsForecast || 0), 0),
      savingsPercentForecast: 0
    }

    // Calculate subtotal percentages
    lobSubtotal.savingsPercentHistorical = lobSubtotal.billableHistorical > 0
      ? (lobSubtotal.savingsHistorical / lobSubtotal.billableHistorical) * 100
      : 0
    lobSubtotal.savingsPercentForecast = lobSubtotal.billableForecast > 0
      ? (lobSubtotal.savingsForecast / lobSubtotal.billableForecast) * 100
      : 0

    rows.push(lobSubtotal)
  })

  // Add grand total row
  const grandTotal = {
    lob: 'GRAND TOTAL',
    accountId: '',
    accountName: '',
    billableHistorical: data.reduce((sum, acc) => sum + (acc.billableHistorical || 0), 0),
    proformaHistorical: data.reduce((sum, acc) => sum + (acc.proformaHistorical || 0), 0),
    savingsHistorical: data.reduce((sum, acc) => sum + (acc.savingsHistorical || 0), 0),
    savingsPercentHistorical: 0,
    billableForecast: data.reduce((sum, acc) => sum + (acc.billableForecast || 0), 0),
    proformaForecast: data.reduce((sum, acc) => sum + (acc.proformaForecast || 0), 0),
    savingsForecast: data.reduce((sum, acc) => sum + (acc.savingsForecast || 0), 0),
    savingsPercentForecast: 0
  }

  grandTotal.savingsPercentHistorical = grandTotal.billableHistorical > 0
    ? (grandTotal.savingsHistorical / grandTotal.billableHistorical) * 100
    : 0
  grandTotal.savingsPercentForecast = grandTotal.billableForecast > 0
    ? (grandTotal.savingsForecast / grandTotal.billableForecast) * 100
    : 0

  rows.push(grandTotal)

  return {
    name: 'Account Detail',
    type: 'table',
    description: 'Per-account breakdown with LOB grouping and yearly totals',
    data: rows,
    columns,
    formatting: {
      headerStyle: {
        backgroundColor: '#1e40af',
        textColor: '#ffffff',
        bold: true
      },
      rowStyle: {
        alternateColors: true,
        evenRowColor: '#f9fafb',
        oddRowColor: '#ffffff'
      }
    }
  }
}


/**
 * createYearEndSummarySheet
 */
  export function createYearEndSummarySheet(dataset: NormalizedDataset): SheetConfig | null {
    if (!dataset.historical && !dataset.yearEndForecast) return null

    const historicalResponse = unwrapForMode(dataset.historical, dataset.mode) // proforma mode nests under .proforma
    const monthlyBreakdown = historicalResponse?.monthlyBreakdown || []
    const currentMonthSummary = (dataset.currentMonthOrgWide as any)?.data || dataset.currentMonthOrgWide
    const currentForecast = (dataset.forecast as any)?.data || dataset.forecast
    const yearEndForecast = (dataset.yearEndForecast as any)?.data || dataset.yearEndForecast
    const mode = dataset.mode

    // UTC, matching Cost Explorer's billing months
    const today = new Date()
    const currentYear = today.getUTCFullYear()
    const currentMonthIndex = today.getUTCMonth() // 0-11

    const selectedAccounts = getSelectedAccountIds(dataset)
    const filterBySelection = selectedAccounts.length > 0
    const usingFilteredHistorical = filterBySelection && !!dataset.historical

    // Calculate YTD from complete months only (not including current month)
    let ytdActual = 0
    monthlyBreakdown.forEach((month: any) => {
      const year = parseInt(month.month?.split('-')[0] || '0')
      const monthNum = parseInt(month.month?.split('-')[1] || '0') - 1 // 0-11

      if (year === currentYear && monthNum < currentMonthIndex) {
        let cost = 0
        if (usingFilteredHistorical) {
          cost = month.cost || 0
        } else if (filterBySelection && month.accountBreakdown && Array.isArray(month.accountBreakdown)) {
          cost = month.accountBreakdown
            .filter((acc: any) => selectedAccounts.includes(acc.accountId))
            .reduce((sum: number, acc: any) => sum + (acc.cost || 0), 0)
        } else {
          cost = month.cost || 0
        }
        ytdActual += cost
      }
    })

    // Get current month actual (MTD)
    let currentMonthActual = 0
    if (mode === 'proforma' && currentMonthSummary?.proforma?.accounts) {
      const accounts = currentMonthSummary.proforma.accounts
      if (filterBySelection) {
        currentMonthActual = accounts
          .filter((acc: any) => selectedAccounts.includes(acc.accountId))
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      } else {
        currentMonthActual = accounts
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      }
    } else if (currentMonthSummary?.accounts) {
      const accounts = currentMonthSummary.accounts
      if (filterBySelection) {
        currentMonthActual = accounts
          .filter((acc: any) => selectedAccounts.includes(acc.accountId))
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      } else {
        currentMonthActual = accounts
          .reduce((sum: number, account: any) => sum + (account.totalCost || 0), 0)
      }
    }

    // YTD includes complete months + current month MTD
    const yearToDate = ytdActual + currentMonthActual

    // Get current month remainder forecast
    let currentMonthRemainder = 0
    if (currentForecast?.forecast?.total?.Amount) {
      currentMonthRemainder = parseFloat(currentForecast.forecast.total.Amount)
    }

    // Get future months forecast (after current month)
    let futureMonthsForecast = 0
    if (yearEndForecast?.forecast?.forecastResultsByTime) {
      yearEndForecast.forecast.forecastResultsByTime.forEach((period: any) => {
        const dateStr = period?.TimePeriod?.Start || ''
        if (!dateStr) return

        const date = new Date(dateStr + 'T00:00:00Z')
        const monthIndex = date.getUTCMonth()
        const year = date.getUTCFullYear()

        if (year === currentYear && monthIndex > currentMonthIndex) {
          futureMonthsForecast += parseFloat(period?.MeanValue || '0')
        }
      })
    }

    // Year-end projection = YTD + current month remainder + future months
    const yearEndProjection = yearToDate + currentMonthRemainder + futureMonthsForecast

    // Get total GDMS forecast from analysis data
    const analysisData = (dataset.analysis as any)?.data || dataset.analysis
    const scopeIds = getCostScopeAccountIds(dataset)
    const byAccount = (analysisData?.budgetAnalysis?.byAccount || [])
      .filter((account: any) => scopeIds.length === 0 || scopeIds.includes(account.accountId))
    const monthlyGDMSForecast = byAccount.reduce((sum: number, account: any) => {
      return sum + (account.budgetedCost || account.budget || 0)
    }, 0)

    // Calculate annual GDMS forecast (multiply monthly by 12)
    const annualGDMSForecast = monthlyGDMSForecast > 0 ? monthlyGDMSForecast * 12 : 0

    const data = [
      { metric: 'Year-to-Date Actual', value: yearToDate },
      { metric: '  - Complete Months', value: ytdActual },
      { metric: '  - Current Month (MTD)', value: currentMonthActual },
      { metric: 'Remaining AWS Projection', value: currentMonthRemainder + futureMonthsForecast },
      { metric: '  - Current Month Remainder', value: currentMonthRemainder },
      { metric: '  - Future Months', value: futureMonthsForecast },
      { metric: 'Year-End AWS Projection', value: yearEndProjection },
      { metric: 'Annual GDMS Forecast', value: annualGDMSForecast },
      { metric: 'GDMS Forecast Variance', value: yearEndProjection - annualGDMSForecast }
    ]

    const columns: ColumnConfig[] = [
      { key: 'metric', header: 'Metric', format: 'text', width: 30 },
      { key: 'value', header: 'Amount', format: 'currency', decimals: 2, alignment: 'right', width: 20 }
    ]

    return {
      name: 'Year-End Summary',
      type: 'key-value',
      description: 'Year-end cost projection summary',
      data,
      columns,
      formatting: {
        headerStyle: {
          backgroundColor: '#1e40af',
          textColor: '#ffffff',
          bold: true
        }
      }
    }
  }
