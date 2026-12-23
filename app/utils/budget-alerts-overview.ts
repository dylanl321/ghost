/**
 * Sorting for the admin Budget Alerts overview table. Sorting runs on the whole
 * filtered list before pagination; sorting inside the table only reordered the
 * current page. "Alert Status" and "Health" are display columns with no field of
 * that name on the rows, so they sort by the values they show.
 */

export interface BudgetOverviewRow {
  accountName?: string
  accountId?: string
  alertsThisMonth?: number
  hasOverspend?: boolean
  status?: 'healthy' | 'warning' | 'critical' | string
  budget?: number
  currentSpend?: number
  forecastedSpend?: number
  budgetUtilization?: number
}

export interface SortState { id: string, desc: boolean }

const HEALTH_RANK: Record<string, number> = { healthy: 0, warning: 1, critical: 2 }

function sortValue(row: BudgetOverviewRow, id: string): number | string {
  switch (id) {
    case 'accountName':
      return (row.accountName || row.accountId || '').toLowerCase()
    case 'alertStatus':
      // Matches the cell: "Exceeded" when there are alerts or overspend, else "OK"
      return (row.alertsThisMonth || 0) + (row.hasOverspend ? 0.5 : 0)
    case 'health':
      return HEALTH_RANK[row.status || ''] ?? -1
    default: {
      const value = Number((row as Record<string, unknown>)[id])
      return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY
    }
  }
}

export function sortBudgetOverviewRows<T extends BudgetOverviewRow>(rows: readonly T[], sorting: readonly SortState[]): T[] {
  const sort = sorting[0]
  if (!sort) return [...rows]
  const dir = sort.desc ? -1 : 1
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const av = sortValue(a.row, sort.id)
      const bv = sortValue(b.row, sort.id)
      const cmp = typeof av === 'string' && typeof bv === 'string'
        ? av.localeCompare(bv)
        : (av as number) - (bv as number)
      return cmp !== 0 ? dir * cmp : a.index - b.index
    })
    .map(({ row }) => row)
}
