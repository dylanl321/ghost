import { defineEventHandler, getRequestURL } from 'h3'
import { sendV1Error } from '../../utils/v1-errors'

/**
 * Unknown /api/v1 paths answer with the documented v1 error envelope instead
 * of Nitro's default error page, so integrations parse one shape for every
 * failure. Known routes are more specific and always win over this catch-all.
 */
export default defineEventHandler((event) => {
  return sendV1Error(event, 404, `No such endpoint: ${event.method} ${getRequestURL(event).pathname}. See /api/swagger.json for the supported contract.`)
})
