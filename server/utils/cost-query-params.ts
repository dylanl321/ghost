/**
 * Validation for the query parameters shared by the cost routes
 * (summary, analysis, dashboard, historical, forecast/projections).
 * Each parser returns either the value or an error message for a 400, so a
 * bad value never reaches Cost Explorer (500) or is silently replaced.
 */

export type CostEnvironment = 'commercial' | 'govcloud'
export type CostGranularity = 'DAILY' | 'MONTHLY'

export const COST_ENVIRONMENTS: readonly CostEnvironment[] = ['commercial', 'govcloud']
export const COST_GRANULARITIES: readonly CostGranularity[] = ['DAILY', 'MONTHLY']

/** Cost Explorer GetCostAndUsage GroupBy dimensions. */
export const COST_GROUP_BY_DIMENSIONS = [
  'AZ', 'INSTANCE_TYPE', 'LEGAL_ENTITY_NAME', 'INVOICING_ENTITY', 'LINKED_ACCOUNT', 'OPERATION', 'PLATFORM',
  'PURCHASE_TYPE', 'SERVICE', 'TENANCY', 'RECORD_TYPE', 'USAGE_TYPE', 'REGION', 'DATABASE_ENGINE',
  'INSTANCE_TYPE_FAMILY', 'OPERATING_SYSTEM', 'CACHE_ENGINE', 'DEPLOYMENT_OPTION', 'BILLING_ENTITY'
] as const

/** Cost Explorer GetCostForecast metrics. */
export const COST_FORECAST_METRICS = [
  'UNBLENDED_COST', 'BLENDED_COST', 'AMORTIZED_COST', 'NET_UNBLENDED_COST', 'NET_AMORTIZED_COST',
  'USAGE_QUANTITY', 'NORMALIZED_USAGE_AMOUNT'
] as const

type Parsed<T> = { value: T; error?: undefined } | { value?: undefined; error: string }

function single(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  if (raw === undefined || raw === null || raw === '') return undefined
  return String(raw)
}

export function parseCostEnvironment(value: unknown): Parsed<CostEnvironment> {
  const raw = single(value)
  if (raw === undefined) return { value: 'commercial' }
  return (COST_ENVIRONMENTS as readonly string[]).includes(raw)
    ? { value: raw as CostEnvironment }
    : { error: `Invalid environment "${raw}". Must be one of: ${COST_ENVIRONMENTS.join(', ')}` }
}

/** Returns `undefined` as the value when the caller did not pass a granularity. */
export function parseCostGranularity(value: unknown): Parsed<CostGranularity | undefined> {
  const raw = single(value)
  if (raw === undefined) return { value: undefined }
  return (COST_GRANULARITIES as readonly string[]).includes(raw)
    ? { value: raw as CostGranularity }
    : { error: `Invalid granularity "${raw}". Must be one of: ${COST_GRANULARITIES.join(', ')}` }
}

/**
 * A Cost Explorer dimension, or one of `extra` (e.g. NONE), or — when
 * allowTags — `TAG:<key>`. Returns `undefined` when not passed.
 */
export function parseCostGroupBy(
  value: unknown,
  options: { extra?: readonly string[]; allowTags?: boolean } = {}
): Parsed<string | undefined> {
  const raw = single(value)
  if (raw === undefined) return { value: undefined }
  const allowed = [...COST_GROUP_BY_DIMENSIONS, ...(options.extra || [])]
  if (allowed.includes(raw)) return { value: raw }
  if (options.allowTags && /^TAG:\S.*$/.test(raw)) return { value: raw }
  return { error: `Invalid groupBy "${raw}". Must be one of: ${allowed.join(', ')}${options.allowTags ? ', or TAG:<key>' : ''}` }
}

export function parseCostForecastMetric(value: unknown): Parsed<string> {
  const raw = single(value)
  if (raw === undefined) return { value: 'UNBLENDED_COST' }
  return (COST_FORECAST_METRICS as readonly string[]).includes(raw)
    ? { value: raw }
    : { error: `Invalid metric "${raw}". Must be one of: ${COST_FORECAST_METRICS.join(', ')}` }
}

/** Whole number in [min, max]; `fallback` when not passed. "0", "3x" and "1.5" are errors. */
export function parseIntegerParam(
  value: unknown,
  name: string,
  { min, max, fallback }: { min: number; max: number; fallback: number }
): Parsed<number> {
  const raw = single(value)
  if (raw === undefined) return { value: fallback }
  if (!/^\d+$/.test(raw.trim())) return { error: `${name} must be a whole number between ${min} and ${max}` }
  const parsed = Number(raw.trim())
  return parsed >= min && parsed <= max
    ? { value: parsed }
    : { error: `${name} must be a whole number between ${min} and ${max}` }
}

/** Budget-vs-actual report year: defaults to the current UTC year; 2015 through next year. */
export function parseReportYear(value: unknown, now: Date = new Date()): Parsed<number> {
  const currentYear = now.getUTCFullYear()
  return parseIntegerParam(value, 'year', { min: 2015, max: currentYear + 1, fallback: currentYear })
}
