import { describe, expect, it } from "vitest";
import {
  breachesSla,
  overdueMinutes,
  summarizeTrail,
  toTrailCsv,
  type ReconcileTrailRow,
} from "@/lib/reconcile-trail";
import { filterReadinessRows, buildResolveTimeline, toTimelineCsv, type ReadinessAuditRow } from "@/lib/readiness-timeline";

const row = (over: Partial<ReconcileTrailRow>): ReconcileTrailRow => ({
  id: "t1",
  created_at: "2026-08-22T10:00:00.000Z",
  vm_id: "vm-1",
  lab_template_id: null,
  entity_label: "AWS EC2 Lab",
  provider: "aws",
  region: "us-east-1",
  step: "reconcile-aws",
  attempt: 1,
  max_attempts: 3,
  backoff_delay_ms: 400,
  from_state: "provisioning",
  to_state: null,
  outcome: "failed",
  error_cause: "throttled",
  error_message: "Rate exceeded",
  correlation_id: "corr-1",
  ...over,
});

describe("reconcile audit trail", () => {
  it("summarizes attempts, failures and causes per lab/provider", () => {
    const [summary] = summarizeTrail([
      row({}),
      row({ id: "t2", created_at: "2026-08-22T10:05:00.000Z", attempt: 2, error_cause: "network" }),
      row({ id: "t3", created_at: "2026-08-22T10:10:00.000Z", attempt: 3, outcome: "succeeded", to_state: "running", error_cause: null }),
    ]);
    expect(summary.attempts).toBe(3);
    expect(summary.failures).toBe(2);
    expect(summary.lastOutcome).toBe("succeeded");
    expect(summary.causes).toEqual(["throttled", "network"]);
  });

  it("exports the trail with attempt, backoff and error cause", () => {
    const csv = toTrailCsv([row({})]);
    expect(csv.split("\n")[0]).toContain("backoff_delay_ms");
    expect(csv).toContain('"throttled"');
    expect(csv).toContain('"400"');
  });

  it("flags SLA breaches from the expiry timestamp", () => {
    const now = Date.parse("2026-08-22T12:00:00.000Z");
    expect(overdueMinutes("2026-08-22T11:00:00.000Z", now)).toBe(60);
    expect(breachesSla("2026-08-22T11:00:00.000Z", 30, now)).toBe(true);
    expect(breachesSla("2026-08-22T11:50:00.000Z", 30, now)).toBe(false);
    expect(breachesSla(null, 30, now)).toBe(false);
  });
});

const readinessRows: ReadinessAuditRow[] = [
  {
    id: "1", created_at: "2026-08-22T10:00:00.000Z", action: "template.readiness_blocked", outcome: "blocked",
    actor_email: "learner@example.com", entity_id: "tpl-1", entity_label: "AWS Lab", message: null,
    changes: { provider: "aws", missing_fields: ["role_arn"], learner_email: "learner@example.com" },
  },
  {
    id: "2", created_at: "2026-06-01T10:00:00.000Z", action: "template.readiness_resolved", outcome: "success",
    actor_email: "admin@example.com", entity_id: "tpl-1", entity_label: "AWS Lab", message: "fixed",
    changes: { provider: "aws", missing_fields: [], learners_notified: 2 },
  },
];

describe("advanced timeline filters", () => {
  const now = Date.parse("2026-08-22T12:00:00.000Z");

  it("filters by status, cloud, missing field and relative range", () => {
    expect(filterReadinessRows(readinessRows, { status: "resolved" }, now)).toHaveLength(1);
    expect(filterReadinessRows(readinessRows, { cloud: "azure" }, now)).toHaveLength(0);
    expect(filterReadinessRows(readinessRows, { missingField: "role_arn" }, now)).toHaveLength(1);
    expect(filterReadinessRows(readinessRows, { range: "24h" }, now)).toHaveLength(1);
    expect(filterReadinessRows(readinessRows, { range: "30d" }, now).map((r) => r.id)).toEqual(["1"]);
  });

  it("supports a custom time range and actor search", () => {
    const custom = filterReadinessRows(readinessRows, {
      range: "custom", from: "2026-05-01T00:00:00.000Z", to: "2026-07-01T00:00:00.000Z",
    }, now);
    expect(custom.map((r) => r.id)).toEqual(["2"]);
    expect(filterReadinessRows(readinessRows, { actor: "admin@" }, now).map((r) => r.id)).toEqual(["2"]);
  });

  it("exports the timeline view with fix actions and re-validation outcomes", () => {
    const groups = buildResolveTimeline(readinessRows, "lab");
    const csv = toTimelineCsv(groups, "lab");
    expect(csv.split("\n")[0]).toContain("fix_action");
    expect(csv).toContain('"marked fixed & re-validated"');
    expect(csv).toContain('"re-validation passed"');
    expect(csv).toContain('"readiness block raised"');
    expect(csv.split("\n")).toHaveLength(3);
  });
});
