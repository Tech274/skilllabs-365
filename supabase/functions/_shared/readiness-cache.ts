// Polling controls for the learner-facing readiness endpoint.
//
// The student page polls readiness every 20s per open template, and every call
// re-reads the template + provider account + profile. Two cheap guards keep
// that traffic bounded:
//   * a short-lived per (user, template) response cache, and
//   * an ad-hoc token bucket that rejects pathological bursts with 429.
//
// Both live in the edge instance's memory: they are best-effort (each isolate
// keeps its own counters, and cold starts reset them), not a security control.

export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const CACHE_TTL_MS = 10_000;
const BUCKET_CAPACITY = 12; // burst allowance
const BUCKET_REFILL_PER_MS = 12 / 60_000; // ~12 requests per minute sustained
const MAX_KEYS = 5_000;

const cache = new Map<string, CacheEntry<unknown>>();
const buckets = new Map<string, { tokens: number; updatedAt: number }>();

function prune(map: Map<string, unknown>) {
  if (map.size <= MAX_KEYS) return;
  const excess = map.size - MAX_KEYS;
  let i = 0;
  for (const key of map.keys()) {
    map.delete(key);
    if (++i >= excess) break;
  }
}

export function cacheKey(userId: string, templateId: string): string {
  return `${userId}:${templateId}`;
}

export function getCached<T>(key: string, now = Date.now()): T | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    cache.delete(key);
    return null;
  }
  return hit.value as T;
}

export function setCached<T>(key: string, value: T, now = Date.now(), ttlMs = CACHE_TTL_MS): void {
  cache.set(key, { value, expiresAt: now + ttlMs });
  prune(cache as Map<string, unknown>);
}

/** Drops any cached readiness for a template so the next poll re-evaluates. */
export function invalidateTemplate(templateId: string): void {
  for (const key of [...cache.keys()]) {
    if (key.endsWith(`:${templateId}`)) cache.delete(key);
  }
}

export interface RateVerdict {
  allowed: boolean;
  /** Seconds the caller should wait before retrying (only when blocked). */
  retryAfter: number;
  remaining: number;
}

export function consumeToken(key: string, now = Date.now()): RateVerdict {
  const bucket = buckets.get(key) ?? { tokens: BUCKET_CAPACITY, updatedAt: now };
  const refill = (now - bucket.updatedAt) * BUCKET_REFILL_PER_MS;
  const tokens = Math.min(BUCKET_CAPACITY, bucket.tokens + refill);

  if (tokens < 1) {
    buckets.set(key, { tokens, updatedAt: now });
    return { allowed: false, retryAfter: Math.ceil((1 - tokens) / BUCKET_REFILL_PER_MS / 1000), remaining: 0 };
  }

  buckets.set(key, { tokens: tokens - 1, updatedAt: now });
  prune(buckets as Map<string, unknown>);
  return { allowed: true, retryAfter: 0, remaining: Math.floor(tokens - 1) };
}

/** Test hook. */
export function __resetReadinessCache() {
  cache.clear();
  buckets.clear();
}

export const READINESS_CACHE_TTL_MS = CACHE_TTL_MS;

/**
 * Pushes a readiness change to any learner page subscribed to this template so
 * it re-checks instantly instead of waiting out the poll interval.
 * Best-effort: failures never block the admin write that triggered them.
 */
export async function broadcastReadinessChange(
  templateId: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_ANON_KEY");
  if (!url || !key) return false;
  try {
    const res = await fetch(`${url}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key, Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        messages: [{
          topic: `template-readiness:${templateId}`,
          event: "readiness_changed",
          payload: { template_id: templateId, at: new Date().toISOString(), ...payload },
        }],
      }),
    });
    return res.ok;
  } catch (e) {
    console.error("broadcastReadinessChange failed:", e);
    return false;
  }
}
