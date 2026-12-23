/**
 * PUT /api/costs/financial-plan-overrides
 *
 * Saves manually entered monthly plan values for a department + year.
 *
 * Body:
 *   { department: string, year: number, monthlyValues: Record<string, number> }
 *   monthlyValues keys must be "YYYY-MM-01" (e.g. "2026-01-01")
 *
 * DynamoDB item shape:
 *   PK: department (e.g. "DE158")
 *   month keys: "MM/YYYY" (e.g. "01/2026")
 */

import { defineEventHandler, readBody } from 'h3'
import { handleAsync, sendSuccess, errors } from '../../utils/api-response'
import { getUserEmail, requirePermission } from '../../utils/user-roles'
import { saveFinancialPlan } from '../../utils/financial-plan-history'
import { ALLOWED_DEPARTMENTS, type AllowedDepartment } from '../../utils/budget-vs-actual'

export default defineEventHandler(handleAsync(async (event) => {
  await requirePermission(event, 'costs.budget_vs_actual')

  const body = await readBody(event)
  const department = (body?.department as string)?.trim().toUpperCase()
  const year = parseInt(body?.year)
  const monthlyValues = body?.monthlyValues

  if (!department) return errors.badRequest(event, 'department is required')
  if (!year || isNaN(year)) return errors.badRequest(event, 'year is required')
  if (!monthlyValues || typeof monthlyValues !== 'object' || Array.isArray(monthlyValues)) {
    return errors.badRequest(event, 'monthlyValues must be an object of { "YYYY-MM-01": number }')
  }
  if (!ALLOWED_DEPARTMENTS.includes(department as AllowedDepartment)) {
    return errors.badRequest(event, `Department must be one of: ${ALLOWED_DEPARTMENTS.join(', ')}`)
  }
  // Reject bad entries instead of storing NaN (500) or silently dropping keys
  for (const [month, value] of Object.entries(monthlyValues)) {
    if (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(month)) return errors.badRequest(event, `Invalid month key "${month}". Use YYYY-MM-01.`)
    if (typeof value !== 'number' || !Number.isFinite(value)) return errors.badRequest(event, `Plan value for ${month} must be a number`)
  }

  await saveFinancialPlan({
    department,
    year,
    monthlyValues,
    action: 'manual-save',
    actor: getUserEmail(event) || 'Unknown user'
  })

  // Convert incoming YYYY-MM-01 keys → MM/YYYY, merging over existing item

  return sendSuccess(event, { department, year, monthlyValues })
}))
