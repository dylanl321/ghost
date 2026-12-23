export interface CostFilterSettings {
  hideSavingsPlans: boolean
  hideEnterpriseSupport: boolean
  hideReservedInstances: boolean
  hideDevAccounts: boolean
  minCostThreshold: number
  currencyFormat: 'full' | 'abbreviated'
  showDecommissioned: boolean
  selectedTableColumns: string[] | null
}

export interface FilteredCostData {
  filteredAmount: number
  originalAmount: number
  isFiltered: boolean
}

export const filterCostData = (
  rawData: any,
  settings: CostFilterSettings
): FilteredCostData => {
  if (!rawData) {
    return {
      filteredAmount: 0,
      originalAmount: 0,
      isFiltered: false
    }
  }

  let filteredAmount = rawData.totalCost || rawData.actualCost || rawData.cost || 0
  const originalAmount = filteredAmount
  let isFiltered = false

  // Filter out specific service types if they exist in the data structure
  if (rawData.services && Array.isArray(rawData.services)) {
    const filteredServices = rawData.services.filter((service: any) => {
      const serviceName = service.serviceName?.toLowerCase() || ''
      
      if (settings.hideSavingsPlans && serviceName.includes('savings plan')) {
        isFiltered = true
        return false
      }
      
      if (settings.hideEnterpriseSupport && serviceName.includes('enterprise support')) {
        isFiltered = true
        return false
      }
      
      if (settings.hideReservedInstances && serviceName.includes('reserved instance')) {
        isFiltered = true
        return false
      }
      
      return true
    })
    
    filteredAmount = filteredServices.reduce((sum: number, service: any) => 
      sum + (service.cost || service.amount || 0), 0
    )
  }

  // Apply minimum cost threshold
  if (settings.minCostThreshold > 0 && filteredAmount < settings.minCostThreshold) {
    return {
      filteredAmount: 0,
      originalAmount,
      isFiltered: true
    }
  }

  return {
    filteredAmount,
    originalAmount,
    isFiltered
  }
}

/**
 * Format a currency value using CostFilterSettings format option.
 * Named formatCostValue to avoid collision with the auto-imported
 * formatCurrency from app/utils/formatters.ts.
 */
export const formatCostValue = (value: number, format: 'full' | 'abbreviated' = 'abbreviated'): string => {
  if (!Number.isFinite(value)) value = 0
  if (format === 'full') {
    // Credits that round to $0.00 must not show as "-$0.00"
    const display = Math.abs(value) < 0.005 ? 0 : value
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2
    }).format(display)
  }

  // Abbreviated format. Work on the magnitude so credits get K/M too
  // ("-$2.5M", not "$-2500000"), and pick the unit from the rounded figure
  // so 999.6 reads "$1.0K" and 999,950 reads "$1.0M".
  const abs = Math.abs(value)
  let body: string
  if (Number((abs / 1000).toFixed(1)) >= 1000) body = `${(abs / 1000000).toFixed(1)}M`
  else if (Math.round(abs) >= 1000) body = `${(abs / 1000).toFixed(1)}K`
  else body = abs.toFixed(0)
  const sign = value < 0 && /[1-9]/.test(body) ? '-' : ''
  return `${sign}$${body}`
}

export const applyAccountFilters = (
  accounts: any[],
  settings: CostFilterSettings
): any[] => {
  return accounts
    .filter(account => {
      // Filter decommissioned accounts if setting is disabled
      const status = String(account.status || account.enclaveStatus || '').toLowerCase()
      if (!settings.showDecommissioned && status === 'decommissioned') {
        return false
      }
      
      // Filter only accounts explicitly classified as development. Request IDs are
      // monotonically increasing for new accounts and are not lifecycle metadata.
      if (settings.hideDevAccounts) {
        const environment = String(account.environment || account.accountEnvironment || '')
          .trim()
          .toLowerCase()
        if (environment === 'dev' || environment === 'development') {
          return false
        }
      }
      
      // Apply minimum threshold (use currentSpend, totalSpend, or spend)
      const accountSpend = account.currentSpend ?? account.totalSpend ?? account.spend ?? 0
      return settings.minCostThreshold === 0 || accountSpend >= settings.minCostThreshold
    })
}
