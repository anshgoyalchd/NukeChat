/**
 * Lightweight in-memory rate limiter for Cloudflare Workers.
 *
 * Uses a fixed-window algorithm keyed by an arbitrary string (e.g. CF-Connecting-IP).
 * Because each Durable Object shard / Worker isolate has its own V8 heap, this is
 * per-isolate. For true global rate limiting, use Cloudflare's paid Rate Limiting API
 * or a central Durable Object. This is sufficient to stop casual abuse and brute-force.
 */

interface BucketEntry {
  count: number;
  expiresAt: number;
  rooms?: Set<string>;
  sessions?: Map<string, number>;
}

const store = new Map<string, BucketEntry>();
let nextSweep = 0;

function currentBucket(key: string, windowMs: number): BucketEntry {
  const now = Date.now();

  // Periodically prune stale entries to prevent unbounded memory growth
  if (store.size > 10_000 && now >= nextSweep) {
    nextSweep = now + 10_000;
    for (const [k, v] of store) {
      if (now >= v.expiresAt) {
        store.delete(k);
      }
    }
  }

  let entry = store.get(key);
  if (!entry || now >= entry.expiresAt) {
    entry = { count: 0, expiresAt: now + windowMs };
    store.set(key, entry);
  }
  return entry;
}

export function checkRateLimit(key: string, maxRequests: number, windowMs = 60_000): boolean {
  const bucket = currentBucket(key, windowMs);
  if (bucket.count >= maxRequests) return false;
  bucket.count++;
  return true;
}

/**
 * A school NAT can represent an entire class. Bound one session's retries and
 * the number of different codes per IP separately from traffic to one room.
 * All entries share the parent's one-minute lifetime and aggregate ceiling.
 */
export function allowAdmission(
  route: "join" | "ws", ip: string, code: string, sessionId: string | undefined, capacity: number
): boolean {
  const key = `admission:${route}:${ip}`;
  const retryLimit = route === "join" ? 20 : 10;
  // Reserve room for initial entry, a network-wide reconnect and rechecks.
  const totalLimit = Math.max(retryLimit, capacity * (route === "join" ? 4 : 3));
  const bucket = currentBucket(key, 60_000);
  if (bucket.count >= totalLimit) return false;
  const rooms = bucket.rooms ??= new Set();
  if (!rooms.has(code) && rooms.size >= retryLimit) return false;
  // Old REST clients have no session header. They still share the IP ceilings.
  if (sessionId) {
    const sessions = bucket.sessions ??= new Map();
    const attempts = sessions.get(sessionId) ?? 0;
    if (attempts >= retryLimit) return false;
    sessions.set(sessionId, attempts + 1);
  }
  // Rejected retries must not use up classmates' slots or other room codes.
  rooms.add(code);
  bucket.count++;
  return true;
}
