/**
 * List all scheduled reports (admin only)
 * GET /api/admin/scheduled-reports/all
 */

import { listAllReports } from '../../../utils/scheduled-reports'
import { logger } from '../../../utils/logger'
import { clampQueryInt } from '../../../utils/api-response'

export default defineEventHandler(async (event) => {
  try {
    // Allow all authenticated users to list reports

    // Get query parameters
    const query = getQuery(event)
    const limit = clampQueryInt(query.limit, 100, 1, 1000)

    // List all reports
    const result = await listAllReports(limit)

    return {
      success: true,
      data: {
        reports: result.reports,
        total: result.total
      }
    }
  } catch (error: any) {
    logger.error('Error listing all reports:', error)

    if (error.statusCode) {
      throw error
    }

    throw createError({
      statusCode: 500,
      message: error.message || 'Failed to list reports'
    })
  }
})
