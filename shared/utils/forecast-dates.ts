/**
 * Pure date and allocation helpers for cost forecasts.
 *
 * Cost Explorer dates are "YYYY-MM-DD" calendar days in UTC. `new Date('YYYY-MM-DD')`
 * parses as UTC midnight, so reading it back with local getters (getMonth/getDate)
 * shifts it to the previous day in US time zones. These helpers read the parts
 * straight from the string, or use UTC getters, so results never depend on the
 * browser's time zone.
 */

function isoParts(dateStr: string): { year: number, month: number, day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr || '')
  if (!match) return null
  return { year: Number(match[1]), month: Number(match[2]) - 1, day: Number(match[3]) }
}

/** "2026-12-01" → "12/1" */
export function isoDayLabel(dateStr: string): string {
  const parts = isoParts(dateStr)
  return parts ? `${parts.month + 1}/${parts.day}` : ''
}

/** Day of month (1-31) of an ISO date, or NaN */
export function isoDayOfMonth(dateStr: string): number {
  return isoParts(dateStr)?.day ?? Number.NaN
}

/** Day of week (0 = Sunday) of an ISO calendar date, or NaN */
export function isoDayOfWeek(dateStr: string): number {
  const parts = isoParts(dateStr)
  return parts ? new Date(Date.UTC(parts.year, parts.month, parts.day)).getUTCDay() : Number.NaN
}

/** Number of days in the month of an ISO date ("2026-12-01" → 31), or null */
export function isoDaysInMonth(dateStr: string): number | null {
  const parts = isoParts(dateStr)
  return parts ? new Date(Date.UTC(parts.year, parts.month + 1, 0)).getUTCDate() : null
}

/** Month (0-11) and year of an ISO date, or null */
export function isoYearMonth(dateStr: string): { year: number, month: number } | null {
  const parts = isoParts(dateStr)
  return parts ? { year: parts.year, month: parts.month } : null
}

/**
 * The calendar day the server's Cost Explorer queries treat as today (UTC).
 * Client code that lines up with server forecast windows must use this rather
 * than local getters.
 */
export function utcToday(now: Date = new Date()): { year: number, month: number, day: number, daysInMonth: number } {
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth()
  return {
    year,
    month,
    day: now.getUTCDate(),
    daysInMonth: new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  }
}

/** First of the month `offset` months after an ISO date's month, as "YYYY-MM-01" */
export function postingMonthKey(dateStr: string, offset = 0): string | null {
  const parts = isoParts(dateStr)
  if (!parts) return null
  return new Date(Date.UTC(parts.year, parts.month + offset, 1)).toISOString().slice(0, 10)
}

/** Sum of forecast MeanValues whose period starts in `year` */
export function sumForecastForYear(
  forecastResultsByTime: Array<{ TimePeriod?: { Start?: string }, MeanValue?: string | number }> | null | undefined,
  year: number
): number {
  let total = 0
  for (const period of forecastResultsByTime || []) {
    const parts = isoParts(period?.TimePeriod?.Start || '')
    if (!parts || parts.year !== year) continue
    const value = Number(period?.MeanValue)
    if (Number.isFinite(value)) total += value
  }
  return total
}

/**
 * Splits `total` across accounts by their share of `weight`, counting only accounts
 * in `scope` (all accounts when the scope is empty). A forecast fetched for a set of
 * accounts must be shared across that same set.
 */
export function allocateByShare(
  accounts: Array<{ accountId: string, weight: number }>,
  total: number,
  scope: ReadonlySet<string> = new Set()
): Map<string, number> {
  const inScope = scope.size === 0 ? accounts : accounts.filter(account => scope.has(account.accountId))
  const denominator = inScope.reduce((sum, account) => sum + (account.weight || 0), 0)
  const result = new Map<string, number>()
  if (!(denominator > 0) || !Number.isFinite(total)) return result
  for (const account of inScope) {
    result.set(account.accountId, total * ((account.weight || 0) / denominator))
  }
  return result
}

/** Month-end projection: month-to-date actual plus the forecast for the rest of the month */
export function projectedMonthEnd(monthToDate: number, remainderForecast: number): number {
  const actual = Number.isFinite(monthToDate) ? monthToDate : 0
  const remainder = Number.isFinite(remainderForecast) ? Math.max(0, remainderForecast) : 0
  return actual + remainder
}
