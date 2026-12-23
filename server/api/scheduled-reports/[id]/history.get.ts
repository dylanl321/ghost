/**
 * Get execution history for a scheduled report
 * GET /api/scheduled-reports/:id/history
 */

import { getExecutionHistory } from '../../../utils/scheduled-reports'
import { requireScheduledReportAccess } from '../../../utils/dataset-report-access'
import { logger } from '../../../utils/logger'
import { clampQueryInt } from '../../../utils/api-response'

export default defineEventHandler(async (event) => {
  try {
    // Get user from session
    const auth = event.context.auth
    const user = auth?.user
    if (!user) {
      throw createError({
        statusCode: 401,
        message: 'Unauthorized'
      })
    }

    // Get report ID from route params
    const reportId = getRouterParam(event, 'id')
    if (!reportId) {
      throw createError({
        statusCode: 400,
        message: 'Report ID is required'
      })
    }

    await requireScheduledReportAccess(event, reportId)

    // Get query parameters
    const query = getQuery(event)
    const limit = clampQueryInt(query.limit, 50, 1, 500)

    // Get execution history
    const executions = await getExecutionHistory(reportId, limit)

    return {
      success: true,
      data: {
        executions,
        total: executions.length
      }
    }
  } catch (error: any) {
    logger.error('Error getting execution history:', error)

    if (error.statusCode) {
      throw error
    }

    throw createError({
      statusCode: 500,
      message: error.message || 'Failed to get execution history'
    })
  }
})
