import { defineEventHandler } from 'h3'
import { runArtifactDownloadRoute } from '../../../../../../../../../../kirocrew/collaboration/content-route'

// GET /api/kirocrew/v1/collaboration/spaces/{space}/investigations/{id}/artifacts/{artifact}/content
//
// Authorized attachment download. Reauthorizes the stream (Requirement 8.12,
// 19.10) and serves only bytes + sanitized metadata; never a storage credential
// or presigned URL (Requirement 8.13). The shared route sets nosniff, a
// sandboxing CSP and an RFC 6266 filename that survives non-ASCII names.
export default defineEventHandler(event => runArtifactDownloadRoute(event))
