/**
 * Lightweight in-memory rate limiter for Cloudflare Workers.
 *
 * Uses a sliding-window algorithm keyed by an arbitrary string (e.g. CF-Connecting-IP).
 * Because each Durable Object shard / Worker isolate has its own V8 heap, this is
 * per-isolate. For true global rate limiting, use Cloudflare's paid Rate Limiting API
 * or a central Durable Object. This is sufficient to stop casual abuse and brute-force.
 */

interface BucketEntry {
  count: number;
  windowStart: number;
}

const store = new Map<string, BucketEntry>();

/**
 * Check whether a request is within the allowed rate.
 *
 * @param key        Arbitrary identifier (IP, session ID, etc.)
 * @param maxRequests Maximum number of requests allowed in the window
 * @param windowMs    Window size in milliseconds (default 60 000 = 1 minute)
 * @returns `true` if the request is allowed, `false` if it should be rejected
 */
export function checkRateLimit(key: string, maxRequests: number, windowMs = 60_000): boolean {
  const now = Date.now();

  // Periodically prune stale entries to prevent unbounded memory growth
  if (store.size > 10_000) {
    for (const [k, v] of store) {
      if (now - v.windowStart > windowMs) {
        store.delete(k);
      }
    }
  }

  const entry = store.get(key);

  if (!entry || now - entry.windowStart > windowMs) {
    // New window
    store.set(key, { count: 1, windowStart: now });
    return true;
  }

  entry.count += 1;
  if (entry.count > maxRequests) {
    return false;
  }
  return true;
}
