/**
 * Proforma vs Billable Export Composable
 * Fetches both proforma and billable cost data for comparison reporting
 */

import { ref } from 'vue'

export interface ProformaBillableData {
  accountId: string
  accountName: string
  lob: string
  department: string
  // Years covered, so export headers follow the data instead of the calendar
  historicalYear: number
  forecastYear: number
  // Historical year (actuals)
  billableHistorical: number
  proformaHistorical: number
  savingsHistorical: number
  savingsPercentHistorical: number // 12.5 = 12.5%
  // Forecast year (actuals to date + forecast for the rest of the year)
  billableForecast: number
  proformaForecast: number
  savingsForecast: number
  savingsPercentForecast: number // 12.5 = 12.5%
  // Monthly breakdowns
  monthlyData: {
    month: string // Format: YYYY-MM
    billable: number
    proforma: number
    savings: number
    savingsPercent: number
  }[]
}

export function useProformaBillableExport() {
  const isExporting = ref(false)
  const exportError = ref<string | null>(null)

  /**
   * Main export function: fetch proforma vs billable data using the dedicated API
   */
  async function fetchProformaBillableData(): Promise<ProformaBillableData[]> {
    isExporting.value = true
    exportError.value = null

    try {
      // Call the new API endpoint that handles all data fetching
      const currentYear = new Date().getFullYear()
      const historicalYear = currentYear - 1
      const forecastYear = currentYear
      
      const response = await $fetch('/api/costs/proforma-billable-comparison', {
        params: {
          proforma: true,
          historicalYear,
          forecastYear,
          includeDecommissioned: false
        }
      })

      const apiData = (response as any)?.data || response
      // Years the API actually used (it applies the same defaults)
      const resolvedHistoricalYear = Number(apiData?.metadata?.historicalYear) || historicalYear
      const resolvedForecastYear = Number(apiData?.metadata?.forecastYear) || forecastYear
      // The API keys months as YYYY-MM-01; normalise to YYYY-MM
      const monthKey = (month: string) => String(month).slice(0, 7)

      // Transform API response to ProformaBillableData format
      const transformedData: ProformaBillableData[] = apiData.accounts.map((account: any) => {
        // Combine monthly data from historical and forecast
        const monthlyDataMap = new Map<string, { billable: number; proforma: number }>()

        // Add historical monthly data
        account.historical.billable.monthlyBreakdown.forEach((m: any) => {
          if (!monthlyDataMap.has(monthKey(m.month))) {
            monthlyDataMap.set(monthKey(m.month), { billable: 0, proforma: 0 })
          }
          monthlyDataMap.get(monthKey(m.month))!.billable = m.cost
        })

        account.historical.proforma.monthlyBreakdown.forEach((m: any) => {
          if (!monthlyDataMap.has(monthKey(m.month))) {
            monthlyDataMap.set(monthKey(m.month), { billable: 0, proforma: 0 })
          }
          monthlyDataMap.get(monthKey(m.month))!.proforma = m.cost
        })

        // Add forecast-year monthly data
        account.forecast.billable.monthlyBreakdown.forEach((m: any) => {
          if (!monthlyDataMap.has(monthKey(m.month))) {
            monthlyDataMap.set(monthKey(m.month), { billable: 0, proforma: 0 })
          }
          monthlyDataMap.get(monthKey(m.month))!.billable = m.cost
        })

        account.forecast.proforma.monthlyBreakdown.forEach((m: any) => {
          if (!monthlyDataMap.has(monthKey(m.month))) {
            monthlyDataMap.set(monthKey(m.month), { billable: 0, proforma: 0 })
          }
          monthlyDataMap.get(monthKey(m.month))!.proforma = m.cost
        })

        // Convert to array and calculate savings
        const monthlyData = Array.from(monthlyDataMap.entries())
          .map(([month, data]) => ({
            month,
            billable: data.billable,
            proforma: data.proforma,
            savings: data.billable - data.proforma,
            savingsPercent: data.billable > 0
              ? ((data.billable - data.proforma) / data.billable) * 100
              : 0
          }))
          .sort((a, b) => a.month.localeCompare(b.month))

        return {
          accountId: account.accountId,
          accountName: account.accountName,
          lob: account.lob,
          department: account.department,
          historicalYear: resolvedHistoricalYear,
          forecastYear: resolvedForecastYear,
          billableHistorical: account.historical.billable.yearTotal,
          proformaHistorical: account.historical.proforma.yearTotal,
          savingsHistorical: account.historical.savings.yearTotal,
          savingsPercentHistorical: account.historical.savings.savingsPercent,
          billableForecast: account.forecast.billable.yearTotal,
          proformaForecast: account.forecast.proforma.yearTotal,
          savingsForecast: account.forecast.savings.yearTotal,
          savingsPercentForecast: account.forecast.savings.savingsPercent,
          monthlyData
        }
      })

      return transformedData
    } catch (error: any) {
      exportError.value = error?.message || 'Failed to fetch proforma vs billable data'
      throw error
    } finally {
      isExporting.value = false
    }
  }

  return {
    isExporting,
    exportError,
    fetchProformaBillableData
  }
}
