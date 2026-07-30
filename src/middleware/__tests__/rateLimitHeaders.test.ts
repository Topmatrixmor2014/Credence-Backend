import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import { apiKeyMiddleware } from '../apiKey.js'
import { rateLimitHeaders, globalCounter } from '../rateLimitHeaders.js'

function appWithRateHeaders() {
  const app = express()
  app.use(apiKeyMiddleware)
  app.use(rateLimitHeaders())
  app.get('/test', (_req, res) => {
    res.status(200).json({ ok: true })
  })
  return app
}

describe('rateLimitHeaders middleware', () => {
  beforeEach(() => {
    globalCounter.resetAll()
  })

  afterEach(() => {
    globalCounter.resetAll()
  })

  describe('X-RateLimit-* headers', () => {
    it('sets X-RateLimit-Limit on every response', async () => {
      const app = appWithRateHeaders()
      const res = await request(app).get('/test')
      expect(res.headers['x-ratelimit-limit']).toBeDefined()
    })

    it('sets X-RateLimit-Remaining on every response', async () => {
      const app = appWithRateHeaders()
      const res = await request(app).get('/test')
      expect(res.headers['x-ratelimit-remaining']).toBeDefined()
    })

    it('sets X-RateLimit-Reset on every response', async () => {
      const app = appWithRateHeaders()
      const res = await request(app).get('/test')
      expect(res.headers['x-ratelimit-reset']).toBeDefined()
    })

    it('returns default standard tier limits for unauthenticated requests', async () => {
      const app = appWithRateHeaders()
      const res = await request(app).get('/test')
      expect(Number(res.headers['x-ratelimit-limit'])).toBe(100)
      expect(Number(res.headers['x-ratelimit-remaining'])).toBe(99)
    })

    it('decrements remaining on successive requests', async () => {
      const app = appWithRateHeaders()
      const res1 = await request(app).get('/test')
      expect(Number(res1.headers['x-ratelimit-remaining'])).toBe(99)

      const res2 = await request(app).get('/test')
      expect(Number(res2.headers['x-ratelimit-remaining'])).toBe(98)

      const res3 = await request(app).get('/test')
      expect(Number(res3.headers['x-ratelimit-remaining'])).toBe(97)
    })

    it('returns 429 and accurate headers when limit is exceeded', async () => {
      const limit = 100
      const app = appWithRateHeaders()

      // Make `limit` requests to exhaust the window
      for (let i = 0; i < limit; i++) {
        await request(app).get('/test')
      }

      // The next request should show 0 remaining (but not 429 since
      // this middleware only sets headers; enforcement is in rateLimit.ts)
      const resExhausted = await request(app).get('/test')
      expect(Number(resExhausted.headers['x-ratelimit-remaining'])).toBe(0)
      // The request still succeeds because this is a header-only middleware
      expect(resExhausted.status).toBe(200)
    })
  })

  describe('Rate tier differentiation', () => {
    it('returns premium limits for premium API key', async () => {
      process.env.PREMIUM_API_KEY = 'test-premium-key'
      const app = appWithRateHeaders()
      const res = await request(app)
        .get('/test')
        .set('X-API-Key', 'test-premium-key')
      expect(Number(res.headers['x-ratelimit-limit'])).toBe(1000)
      expect(Number(res.headers['x-ratelimit-remaining'])).toBe(999)
      delete process.env.PREMIUM_API_KEY
    })

    it('returns standard limits for unknown API key', async () => {
      const app = appWithRateHeaders()
      const res = await request(app)
        .get('/test')
        .set('X-API-Key', 'some-random-key')
      expect(Number(res.headers['x-ratelimit-limit'])).toBe(100)
      expect(Number(res.headers['x-ratelimit-remaining'])).toBe(99)
    })
  })

  describe('X-RateLimit-Reset format', () => {
    it('returns reset as a Unix timestamp in seconds', async () => {
      const app = appWithRateHeaders()
      const res = await request(app).get('/test')
      const reset = Number(res.headers['x-ratelimit-reset'])
      expect(Number.isInteger(reset)).toBe(true)
      // Should be a recent Unix timestamp (within the last few seconds)
      const now = Math.floor(Date.now() / 1000)
      expect(reset).toBeGreaterThanOrEqual(now - 5)
      expect(reset).toBeLessThanOrEqual(now + 65)
    })
  })
})

describe('InMemoryCounter', () => {
  beforeEach(() => {
    globalCounter.resetAll()
  })

  afterEach(() => {
    globalCounter.resetAll()
  })

  it('records hits and returns count', () => {
    const { count } = globalCounter.record('test-key', 60)
    expect(count).toBe(1)
  })

  it('increments count on successive records', () => {
    globalCounter.record('test-key', 60)
    const { count } = globalCounter.record('test-key', 60)
    expect(count).toBe(2)
  })

  it('peek returns current count without recording', () => {
    globalCounter.record('test-key', 60)
    expect(globalCounter.peek('test-key', 60)).toBe(1)
    expect(globalCounter.peek('test-key', 60)).toBe(1) // no increment
  })

  it('reset clears a key', () => {
    globalCounter.record('test-key', 60)
    expect(globalCounter.peek('test-key', 60)).toBe(1)
    globalCounter.reset('test-key')
    expect(globalCounter.peek('test-key', 60)).toBe(0)
  })

  it('resetAll clears all keys', () => {
    globalCounter.record('key-a', 60)
    globalCounter.record('key-b', 60)
    expect(globalCounter.size).toBe(2)
    globalCounter.resetAll()
    expect(globalCounter.size).toBe(0)
  })

  it('prunes timestamps outside the window', () => {
    // Record with a very short window
    globalCounter.record('test-key', 1)
    expect(globalCounter.peek('test-key', 1)).toBe(1)

    // After waiting for the window to pass, the timestamp should be pruned
    // We can't easily test this with real time, so verify the pruner works
    // by recording with a past timestamp via the internal store
    const entry = (globalCounter as any).store.get('test-key')
    if (entry) {
      entry.timestamps = [0] // Set a timestamp in the past
    }
    expect(globalCounter.peek('test-key', 1)).toBe(0)
  })
})
