import { describe, it, expect, beforeEach } from "vitest";
import {
  cacheKey, consumeToken, getCached, setCached, invalidateTemplate, __resetReadinessCache,
} from "./readiness-cache.ts";

describe("readiness cache", () => {
  beforeEach(() => __resetReadinessCache());

  it("returns a cached payload until the TTL expires", () => {
    const key = cacheKey("u1", "t1");
    const t0 = 1_000_000;
    setCached(key, { ready: true }, t0);
    expect(getCached(key, t0 + 5_000)).toEqual({ ready: true });
    expect(getCached(key, t0 + 11_000)).toBeNull();
  });

  it("scopes cache entries per learner", () => {
    setCached(cacheKey("u1", "t1"), { ready: true }, 0);
    expect(getCached(cacheKey("u2", "t1"), 0)).toBeNull();
  });

  it("invalidates every learner entry for a template", () => {
    setCached(cacheKey("u1", "t1"), { ready: false }, 0);
    setCached(cacheKey("u2", "t1"), { ready: false }, 0);
    invalidateTemplate("t1");
    expect(getCached(cacheKey("u1", "t1"), 0)).toBeNull();
    expect(getCached(cacheKey("u2", "t1"), 0)).toBeNull();
  });

  it("blocks bursts beyond the bucket and refills over time", () => {
    const key = cacheKey("u1", "t1");
    for (let i = 0; i < 12; i++) expect(consumeToken(key, 0).allowed).toBe(true);
    const blocked = consumeToken(key, 0);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfter).toBeGreaterThan(0);
    expect(consumeToken(key, 60_000).allowed).toBe(true);
  });
});
