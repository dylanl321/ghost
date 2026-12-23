import { utcToday } from '#shared/utils/forecast-dates'

/**
 * The forecast days of the current-month daily chart: today through month end,
 * in UTC to match the server's windows. Cost Explorer actuals run through
 * yesterday and the remainder forecast starts today, so today belongs here;
 * starting at tomorrow dropped a day of forecast from the month-end total.
 *
 * `forecastByLabel` is keyed by "M/D" labels built with `isoDayLabel`.
 */
export function buildDailyForecastTail(
  forecastByLabel: ReadonlyMap<string, number>,
  now: Date = new Date()
): { days: Array<{ label: string, value: number }>, currentDay: number, totalDaysInMonth: number } {
  const { month, day, daysInMonth } = utcToday(now)
  const days: Array<{ label: string, value: number }> = []
  for (let d = day; d <= daysInMonth; d++) {
    const label = `${month + 1}/${d}`
    const value = forecastByLabel.get(label)
    days.push({ label, value: Number.isFinite(value) ? value! : 0 })
  }
  return { days, currentDay: day, totalDaysInMonth: daysInMonth }
}
