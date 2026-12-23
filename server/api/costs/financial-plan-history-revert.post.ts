import { defineEventHandler, readBody } from 'h3'
import { handleAsync, sendSuccess, errors } from '../../utils/api-response'
import { getUserEmail, requirePermission } from '../../utils/user-roles'
import { getFinancialPlanHistory, saveFinancialPlan } from '../../utils/financial-plan-history'
import { ALLOWED_DEPARTMENTS, type AllowedDepartment } from '../../utils/budget-vs-actual'

export default defineEventHandler(handleAsync(async (event) => {
  await requirePermission(event, 'costs.budget_vs_actual')
  const body = await readBody(event)
  const department = String(body?.department || '').trim().toUpperCase()
  const year = Number(body?.year)
  const historyKey = String(body?.historyKey || '')
  const restorePrevious = body?.restorePrevious === true
  if (!department || !Number.isInteger(year) || !historyKey) return errors.badRequest(event, 'department, year, and historyKey are required')
  if (!ALLOWED_DEPARTMENTS.includes(department as AllowedDepartment)) {
    return errors.badRequest(event, `Department must be one of: ${ALLOWED_DEPARTMENTS.join(', ')}`)
  }
  const entry = (await getFinancialPlanHistory(department, year)).find(item => item.sk === historyKey)
  if (!entry) return errors.notFound(event, 'Historical plan version was not found')
  // Restoring puts back exactly what the version replaced: its previous values,
  // and months the version added (absent before it) are removed — even when the
  // version was the first save and there were no previous values at all.
  const previous = entry.previousMonthlyValues || {}
  const monthlyValues = restorePrevious ? previous : entry.monthlyValues
  const removeMonths = restorePrevious
    ? Object.keys(entry.monthlyValues || {}).filter(month => !Object.hasOwn(previous, month))
    : []
  const saved = await saveFinancialPlan({
    department,
    year,
    monthlyValues,
    removeMonths,
    action: 'reverted',
    actor: getUserEmail(event) || 'Unknown user',
    sourceHistoryKey: entry.sk
  })
  return sendSuccess(event, { department, year, monthlyValues: saved.monthlyValues, entry: saved })
}))
