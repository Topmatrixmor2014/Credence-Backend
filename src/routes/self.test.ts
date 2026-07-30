import { describe, it, expect } from 'vitest'
import request from 'supertest'
import express from 'express'
import { createSelfRouter } from './self.js'

function appWithSelf() {
  const app = express()
  app.use('/api/v1', createSelfRouter())
  return app
}

describe('Self routes', () => {
  describe('GET /api/v1/self', () => {
    it('returns 401 when no auth header is present', async () => {
      const app = appWithSelf()
      const res = await request(app).get('/api/v1/self')
      expect(res.status).toBe(401)
      expect(res.body.error).toBe('Unauthorized')
    })

    it('returns 401 with invalid Bearer token', async () => {
      const app = appWithSelf()
      const res = await request(app)
        .get('/api/v1/self')
        .set('Authorization', 'Bearer invalid-token')
      expect(res.status).toBe(401)
      expect(res.body.error).toBe('Unauthorized')
    })

    it('returns 401 with empty Bearer token', async () => {
      const app = appWithSelf()
      const res = await request(app)
        .get('/api/v1/self')
        .set('Authorization', 'Bearer ')
      expect(res.status).toBe(401)
      expect(res.body.error).toBe('Unauthorized')
    })

    it('returns user identity with valid admin token', async () => {
      const app = appWithSelf()
      const res = await request(app)
        .get('/api/v1/self')
        .set('Authorization', 'Bearer admin-key-12345')
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('id', 'admin-user-1')
      expect(res.body).toHaveProperty('role', 'super-admin')
      expect(res.body).toHaveProperty('email', 'admin@credence.org')
      expect(res.body).toHaveProperty('tenantId', 'tenant-admin')
    })

    it('returns user identity with valid verifier token', async () => {
      const app = appWithSelf()
      const res = await request(app)
        .get('/api/v1/self')
        .set('Authorization', 'Bearer verifier-key-67890')
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('id', 'verifier-user-1')
      expect(res.body).toHaveProperty('role', 'verifier')
      expect(res.body).toHaveProperty('email', 'verifier@credence.org')
      expect(res.body).toHaveProperty('tenantId', 'tenant-verifier')
    })

    it('rejects request with X-API-Key header instead of Bearer', async () => {
      const app = appWithSelf()
      const res = await request(app)
        .get('/api/v1/self')
        .set('X-API-Key', 'admin-key-12345')
      // X-API-Key without Bearer should not work with requireUserAuth
      expect(res.status).toBe(401)
    })
  })
})
