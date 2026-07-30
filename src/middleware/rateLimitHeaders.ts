/**
 * Global rate-limit-headers middleware.
 *
 * Adds `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`
 * headers on **every** response so clients can observe their consumption without
 * having to wait for a 429.
 *
 * Limits are determined by the rate tier set by `apiKeyMiddleware`:
 *   - standard :  100 req / 60 s window
 *   - premium  : 1000 req / 60 s window
 *
 * The middleware uses an in-memory sliding-window counter keyed by the resolved
 * rate-tier identifier (API key hash, or IP address for unauthenticated requests).
 * Counters are evicted after one window of inactivity.
 *
 * Usage:
 *   app.use(apiKeyMiddleware);       // sets res.locals.rateTier
 *   app.use(rateLimitHeaders());     // adds rate-limit headers to every response
 */

import type { Request, Response, NextFunction } from 'express'
import type { RateTier } from './apiKey.js'

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

interface TierConfig {
  limit: number
  windowSec: number
}

const TIER_CONFIGS: Record<RateTier, TierConfig> = {
  standard: { limit: 100, windowSec: 60 },
  premium:  { limit: 1000, windowSec: 60 },
}

// ---------------------------------------------------------------------------
// In-memory sliding-window counter
// ---------------------------------------------------------------------------

interface CounterEntry {
  /** Monotonic request timestamps (seconds) within the current window. */
  timestamps: number[]
  /** Last time this entry was touched (used for lazy eviction). */
  lastTouched: number
}

const WINDOW_CLEANUP_INTERVAL_MS = 60_000 // sweep stale entries every 60 s

/**
 * Promise-based InMemoryCounter for testability.
 *
 * Exported so tests can inspect or reset the counter state.
 */
export class InMemoryCounter {
  private store = new Map<string, CounterEntry>()
  private cleanupTimer: ReturnType<typeof setInterval> | null = null

  constructor() {
    this.startCleanup()
  }

  /** Record a hit for `key` at the current window, return window stats. */
  record(key: string, windowSec: number): { count: number; windowStart: number; resetAt: number } {
    const now = Math.floor(Date.now() / 1000)
    const windowStart = now - (now % windowSec)
    const resetAt = windowStart + windowSec

    let entry = this.store.get(key)
    if (!entry) {
      entry = { timestamps: [], lastTouched: now }
      this.store.set(key, entry)
    }

    // Prune timestamps outside the current window
    entry.timestamps = entry.timestamps.filter((ts) => ts >= windowStart)
    entry.timestamps.push(now)
    entry.lastTouched = now

    return { count: entry.timestamps.length, windowStart, resetAt }
  }

  /** Return the current count for a key without recording a hit. */
  peek(key: string, windowSec: number): number {
    const now = Math.floor(Date.now() / 1000)
    const windowStart = now - (now % windowSec)
    const entry = this.store.get(key)
    if (!entry) return 0
    return entry.timestamps.filter((ts) => ts >= windowStart).length
  }

  /** Reset counter for a given key (useful in tests). */
  reset(key: string): void {
    this.store.delete(key)
  }

  /** Reset all counters (useful in tests). */
  resetAll(): void {
    this.store.clear()
  }

  // -----------------------------------------------------------------------
  // Internal cleanup
  // -----------------------------------------------------------------------

  private startCleanup(): void {
    if (this.cleanupTimer) return
    this.cleanupTimer = setInterval(() => {
      this.evictStale()
    }, WINDOW_CLEANUP_INTERVAL_MS)
    this.cleanupTimer.unref?.()
  }

  stopCleanup(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }
  }

  private evictStale(): void {
    const now = Math.floor(Date.now() / 1000)
    for (const [key, entry] of this.store.entries()) {
      // Evict entries untouched for > 2 windows
      if (now - entry.lastTouched > 120) {
        this.store.delete(key)
      }
    }
  }

  /** Exposed for test assertions. */
  get size(): number {
    return this.store.size
  }
}

// ---------------------------------------------------------------------------
// Singleton counter instance
// ---------------------------------------------------------------------------

export const globalCounter = new InMemoryCounter()

// ---------------------------------------------------------------------------
// Helper: resolve a stable key for the caller
// ---------------------------------------------------------------------------

function resolveKey(req: Request): string {
  // Prefer resolved API key identifier
  const apiKeyRecord = (req as any).apiKeyRecord as { key: string } | undefined
  if (apiKeyRecord?.key) return `api:${apiKeyRecord.key}`

  // Fall back to the API key header value
  const headerKey = req.headers['x-api-key']
  if (typeof headerKey === 'string' && headerKey.length > 0) return `api:${headerKey}`

  // Last resort: IP address
  return `ip:${req.ip ?? 'unknown'}`
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

/**
 * Express middleware that adds `X-RateLimit-Limit`, `X-RateLimit-Remaining`,
 * and `X-RateLimit-Reset` headers to every response.
 *
 * Must be registered **after** `apiKeyMiddleware` so that `res.locals.rateTier`
 * is populated.
 */
export function rateLimitHeaders() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const tier: RateTier = res.locals['rateTier'] ?? 'standard'
    const config = TIER_CONFIGS[tier]
    const key = resolveKey(req)

    const { count, resetAt } = globalCounter.record(key, config.windowSec)
    const remaining = Math.max(0, config.limit - count)

    res.setHeader('X-RateLimit-Limit', config.limit)
    res.setHeader('X-RateLimit-Remaining', remaining)
    res.setHeader('X-RateLimit-Reset', resetAt)

    next()
  }
}
