// Minute-bucketed counters for the learner readiness endpoint.
//
// These answer the cost question "is the student UI polling more than it
// should?" — cache hit ratio, rate-limit pressure and how often admins are
// blocked from publishing. Writes are fire-and-forget: monitoring must never
// add latency to, or fail, the request it is measuring.

export type ReadinessMetric =
  | "cache_hit"
  | "cache_miss"
  | "cache_stale"
  | "rate_limited"
  | "publish_blocked"
  | "forbidden";

export const READINESS_METRICS: ReadinessMetric[] = [
  "cache_hit",
  "cache_miss",
  "cache_stale",
  "rate_limited",
  "publish_blocked",
  "forbidden",
];

export const READINESS_METRIC_LABELS: Record<ReadinessMetric, string> = {
  cache_hit: "Cache hits",
  cache_miss: "Cache misses",
  cache_stale: "Stale served (rate-limited)",
  rate_limited: "429 responses",
  publish_blocked: "Publish blocked",
  forbidden: "Forbidden (not entitled)",
};

/** Default alert thresholds, evaluated over a rolling window. */
export const READINESS_ALERT_THRESHOLDS = {
  /** Below this hit ratio the cache is not absorbing the poll traffic. */
  minCacheHitRatio: 0.35,
  /** 429s per hour before we consider the polling pathological. */
  maxRateLimitedPerHour: 60,
  /** Blocked publish attempts per hour that suggest a misconfigured provider. */
  maxPublishBlockedPerHour: 10,
  /** Total readiness calls per hour that indicate a polling cost spike. */
  maxCallsPerHour: 4_000,
};

interface MinimalClient {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ error: unknown }>;
}

/**
 * Increments a counter. Never throws and never awaited on the hot path —
 * callers may `void` the returned promise.
 */
export async function recordReadinessMetric(
  client: MinimalClient,
  metric: ReadinessMetric,
  opts: { provider?: string | null; templateId?: string | null; count?: number } = {},
): Promise<void> {
  try {
    const { error } = await client.rpc("record_readiness_metric", {
      _metric: metric,
      _provider: opts.provider ?? null,
      _template_id: opts.templateId ?? null,
      _count: opts.count ?? 1,
    });
    if (error) console.error("recordReadinessMetric failed:", error);
  } catch (e) {
    console.error("recordReadinessMetric threw:", e);
  }
}

export interface MetricRow {
  bucket_minute: string;
  metric: string;
  provider: string | null;
  template_id: string | null;
  count: number;
}

export interface ReadinessSummary {
  totals: Record<string, number>;
  calls: number;
  cacheHitRatio: number;
  rateLimitedRatio: number;
  windowHours: number;
}

export function summariseMetrics(rows: MetricRow[], windowHours = 1): ReadinessSummary {
  const totals: Record<string, number> = {};
  for (const m of READINESS_METRICS) totals[m] = 0;
  for (const r of rows) totals[r.metric] = (totals[r.metric] ?? 0) + (r.count ?? 0);

  const served = totals.cache_hit + totals.cache_miss + totals.cache_stale;
  const calls = served + totals.rate_limited;
  return {
    totals,
    calls,
    cacheHitRatio: served > 0 ? (totals.cache_hit + totals.cache_stale) / served : 0,
    rateLimitedRatio: calls > 0 ? totals.rate_limited / calls : 0,
    windowHours,
  };
}

export interface ReadinessAlert {
  metric: string;
  severity: "warning" | "critical";
  value: number;
  threshold: number;
  message: string;
}

/** Turns a rolling-window summary into actionable alerts (no side effects). */
export function evaluateReadinessAlerts(
  summary: ReadinessSummary,
  thresholds = READINESS_ALERT_THRESHOLDS,
): ReadinessAlert[] {
  const alerts: ReadinessAlert[] = [];
  const perHour = (n: number) => (summary.windowHours > 0 ? n / summary.windowHours : n);

  // A low hit ratio only matters once there is real traffic to absorb.
  if (summary.calls >= 60 && summary.cacheHitRatio < thresholds.minCacheHitRatio) {
    alerts.push({
      metric: "cache_hit_ratio",
      severity: "warning",
      value: Number(summary.cacheHitRatio.toFixed(3)),
      threshold: thresholds.minCacheHitRatio,
      message: `Readiness cache hit ratio is ${(summary.cacheHitRatio * 100).toFixed(0)}% over the last ${summary.windowHours}h — most polls are re-reading the template, provider account and profile.`,
    });
  }

  const rl = perHour(summary.totals.rate_limited ?? 0);
  if (rl > thresholds.maxRateLimitedPerHour) {
    alerts.push({
      metric: "rate_limited",
      severity: rl > thresholds.maxRateLimitedPerHour * 3 ? "critical" : "warning",
      value: Math.round(rl),
      threshold: thresholds.maxRateLimitedPerHour,
      message: `${Math.round(rl)} readiness requests/hour were answered with 429 + Retry-After. Learner pages are polling faster than the bucket allows.`,
    });
  }

  const pb = perHour(summary.totals.publish_blocked ?? 0);
  if (pb > thresholds.maxPublishBlockedPerHour) {
    alerts.push({
      metric: "publish_blocked",
      severity: "warning",
      value: Math.round(pb),
      threshold: thresholds.maxPublishBlockedPerHour,
      message: `${Math.round(pb)} cloud access publish attempts/hour were blocked by readiness validation — a provider binding is likely incomplete.`,
    });
  }

  const calls = perHour(summary.calls);
  if (calls > thresholds.maxCallsPerHour) {
    alerts.push({
      metric: "calls",
      severity: calls > thresholds.maxCallsPerHour * 2 ? "critical" : "warning",
      value: Math.round(calls),
      threshold: thresholds.maxCallsPerHour,
      message: `${Math.round(calls)} readiness calls/hour — polling cost spike. Check for learner pages left open on blocked templates.`,
    });
  }

  return alerts;
}
