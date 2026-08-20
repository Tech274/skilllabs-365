// Per-session cost anomaly detection.
//
// A lab session has an *expected* spend: its instance type's hourly rate times
// the duration the lab template allows. Anything materially above that means
// something went wrong — a lab that never auto-stopped, a template whose size
// was changed after launch, an instance running outside its scheduled window,
// or an untagged instance nobody owns.
//
// This module is pure: callers pass what they know and receive a verdict plus
// human-readable reasons, so the same logic drives the API response, the UI
// alert and the persisted capacity_cost_alerts row.

export interface CostAnomalyThresholds {
  /** Spend above expected x this multiplier is anomalous. */
  ratio_warning: number;
  ratio_critical: number;
  /** Absolute USD floor below which nothing is ever flagged (noise guard). */
  min_cost_usd: number;
  /** Absolute USD ceiling for a single session, regardless of ratio. */
  max_session_usd: number;
}

export const DEFAULT_COST_THRESHOLDS: CostAnomalyThresholds = {
  ratio_warning: 1.25,
  ratio_critical: 2,
  min_cost_usd: 0.05,
  max_session_usd: 5,
};

export interface CostAnomalyInput {
  instanceType: string;
  region: string;
  hourlyRate: number;
  /** Hours the session has actually been billing. */
  actualHours: number;
  /** Duration the lab template allows, in minutes. */
  allowedMinutes: number;
  /** Rate the launch was priced at, when it differs from the live rate. */
  quotedHourlyRate?: number | null;
  tags?: Record<string, string> | null;
  stillRunning: boolean;
  thresholds?: Partial<CostAnomalyThresholds>;
}

export interface CostAnomalyVerdict {
  anomalous: boolean;
  severity: "ok" | "warning" | "critical";
  expected_cost: number;
  actual_cost: number;
  /** Cost if the session runs to the end of its allowed window. */
  projected_cost: number;
  ratio: number;
  expected_hours: number;
  actual_hours: number;
  hourly_rate: number;
  currency: "USD";
  reasons: string[];
  recommendation: string | null;
  thresholds: CostAnomalyThresholds;
}

const round = (n: number) => Number(n.toFixed(4));

export function evaluateCostAnomaly(input: CostAnomalyInput): CostAnomalyVerdict {
  const thresholds: CostAnomalyThresholds = { ...DEFAULT_COST_THRESHOLDS, ...(input.thresholds ?? {}) };
  const expectedHours = Math.max(0, input.allowedMinutes) / 60;
  const rate = Number(input.hourlyRate) || 0;
  const expectedCost = round(expectedHours * rate);
  const actualCost = round(Math.max(0, input.actualHours) * rate);
  const projectedCost = input.stillRunning
    ? round(Math.max(input.actualHours, expectedHours) * rate)
    : actualCost;

  const reasons: string[] = [];
  let severity = "ok" as CostAnomalyVerdict["severity"];
  const bump = (next: CostAnomalyVerdict["severity"]) => {
    if (next === "critical" || (next === "warning" && severity === "ok")) severity = next;
  };

  const ratio = expectedCost > 0 ? actualCost / expectedCost : actualCost > 0 ? Infinity : 0;

  if (actualCost >= thresholds.min_cost_usd) {
    if (ratio >= thresholds.ratio_critical) {
      bump("critical");
      reasons.push(
        `Spend is ${ratio.toFixed(1)}x the expected ${expectedCost.toFixed(2)} USD for a ${input.allowedMinutes}-minute lab.`,
      );
    } else if (ratio >= thresholds.ratio_warning) {
      bump("warning");
      reasons.push(
        `Spend is ${ratio.toFixed(2)}x the expected ${expectedCost.toFixed(2)} USD for this lab's allowed duration.`,
      );
    }

    if (actualCost >= thresholds.max_session_usd) {
      bump("critical");
      reasons.push(`Single session has cost ${actualCost.toFixed(2)} USD, above the ${thresholds.max_session_usd} USD cap.`);
    }
  }

  if (input.actualHours > expectedHours + 0.25) {
    bump(input.actualHours > expectedHours * 2 ? "critical" : "warning");
    reasons.push(
      `Instance has been billing ${input.actualHours.toFixed(2)}h against an allowed ${expectedHours.toFixed(2)}h window.`,
    );
  }

  const quoted = Number(input.quotedHourlyRate ?? 0);
  if (quoted > 0 && rate > quoted * 1.1) {
    bump("warning");
    reasons.push(
      `Live rate for ${input.instanceType} in ${input.region} is ${rate.toFixed(4)} USD/h, above the ${quoted.toFixed(4)} USD/h quoted at launch.`,
    );
  }

  const tags = input.tags ?? {};
  if (!tags["skilllabs:managed"] || !tags["skilllabs:owner"]) {
    bump("warning");
    reasons.push("Instance is missing the skilllabs ownership tags, so this spend cannot be attributed to a learner.");
  }

  let recommendation: string | null = null;
  if (severity === "critical") {
    recommendation = input.stillRunning
      ? "Stop or terminate this lab now — it is well past its expected spend."
      : "Review this session: it finished well above the expected cost for its template.";
  } else if (severity === "warning") {
    recommendation = input.stillRunning
      ? "Watch this session; shorten the template duration or use a smaller instance type if it repeats."
      : "Consider tightening the template's duration or instance size.";
  }

  return {
    anomalous: severity !== "ok",
    severity,
    expected_cost: expectedCost,
    actual_cost: actualCost,
    projected_cost: projectedCost,
    ratio: Number.isFinite(ratio) ? round(ratio) : 0,
    expected_hours: round(expectedHours),
    actual_hours: round(input.actualHours),
    hourly_rate: rate,
    currency: "USD",
    reasons,
    recommendation,
    thresholds,
  };
}

/** Persist an anomaly into capacity_cost_alerts, deduplicated per session+severity. */
export async function recordCostAnomaly(opts: {
  // deno-lint-ignore no-explicit-any -- service client
  admin: any;
  vmId: string;
  region: string;
  verdict: CostAnomalyVerdict;
}): Promise<boolean> {
  const { admin, vmId, region, verdict } = opts;
  if (!verdict.anomalous) return false;

  const metric = `session_cost:${vmId}`;
  const { data: existing } = await admin
    .from("capacity_cost_alerts")
    .select("id, severity")
    .eq("metric", metric)
    .gte("created_at", new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  // Only escalate: don't re-log the same severity for the same session.
  if (existing && !(existing.severity === "warning" && verdict.severity === "critical")) return false;

  await admin.from("capacity_cost_alerts").insert({
    kind: "cost_anomaly",
    metric,
    region,
    severity: verdict.severity,
    threshold: verdict.expected_cost,
    value: verdict.actual_cost,
    message: `Lab session ${vmId.slice(0, 8)} in ${region}: ${verdict.reasons.join(" ")}`,
  });
  return true;
}
