import { Router, type Request, type Response } from 'express'
import { requireUserAuth } from '../middleware/auth.js'
import type { AuthenticatedRequest } from '../middleware/auth.js'

/**
 * Builds the /api/v1/self router.
 *
 * - GET /api/v1/self → 200 with the current authenticated user's identity
 * - Requires Bearer token via `requireUserAuth` middleware
 *
 * `requireUserAuth` guarantees `authReq.user` is present before this handler
 * runs, so the non-null assertion on `user` is safe.
 *
 * Response body:
 * ```json
 * {
 *   "id": "admin-user-1",
 *   "role": "super-admin",
 *   "email": "admin@credence.org",
 *   "tenantId": "tenant-admin"
 * }
 * ```
 */
export function createSelfRouter(): Router {
  const router = Router()

  router.get(
    '/self',
    requireUserAuth,
    (req: Request, res: Response) => {
      const authReq = req as AuthenticatedRequest

      // requireUserAuth guarantees user is present
      res.status(200).json({
        id: authReq.user!.id,
        role: authReq.user!.role,
        email: authReq.user!.email,
        tenantId: authReq.user!.tenantId,
      })
    },
  )

  return router
}
