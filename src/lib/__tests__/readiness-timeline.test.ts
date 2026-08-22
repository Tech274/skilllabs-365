import { describe, expect, it } from "vitest";
import { buildResolveTimeline, toReadinessCsv, type ReadinessAuditRow } from "@/lib/readiness-timeline";

const rows: ReadinessAuditRow[] = [
  {
    id: "1",
    created_at: "2026-08-20T10:00:00.000Z",
    action: "template.readiness_blocked",
    outcome: "blocked",
    actor_email: "learner@example.com",
    entity_id: "tpl-1",
    entity_label: "AWS EC2 Fundamentals",
    message: "Missing role_arn",
    changes: { provider: "aws", missing_fields: ["role_arn"], learner_email: "learner@example.com", provider_account_linked: false },
  },
  {
    id: "2",
    created_at: "2026-08-20T11:00:00.000Z",
    action: "template.readiness_resolve_failed",
    outcome: "blocked",
    actor_email: "admin@example.com",
    entity_id: "tpl-1",
    entity_label: "AWS EC2 Fundamentals",
    message: "Still blocked: role_arn",
    changes: { provider: "aws", missing_fields: ["role_arn"] },
  },
  {
    id: "3",
    created_at: "2026-08-20T12:00:00.000Z",
    action: "template.readiness_resolved",
    outcome: "success",
    actor_email: "admin@example.com",
    entity_id: "tpl-1",
    entity_label: "AWS EC2 Fundamentals",
    message: "Readiness block cleared",
    changes: { provider: "aws", missing_fields: [], learners_notified: 2 },
  },
];

describe("readiness resolve timeline", () => {
  it("groups per lab with the latest event as current state", () => {
    const [group] = buildResolveTimeline(rows, "lab");
    expect(group.labId).toBe("tpl-1");
    expect(group.events).toHaveLength(3);
    expect(group.currentState).toBe("resolved");
    expect(group.blockedCount).toBe(1);
    expect(group.failedCount).toBe(1);
    expect(group.learners).toEqual(["learner@example.com"]);
  });

  it("attaches re-validation results to each affected learner", () => {
    const groups = buildResolveTimeline(rows, "learner");
    const learner = groups.find((g) => g.key === "learner@example.com");
    expect(learner).toBeTruthy();
    expect(learner!.events.map((e) => e.kind)).toEqual(["resolved", "resolve_failed", "blocked"]);
    expect(learner!.events[0].learnersNotified).toBe(2);
  });

  it("exports CSV with missing binding fields and the applied filters' rows", () => {
    const csv = toReadinessCsv(rows.slice(0, 1));
    const [header, line] = csv.split("\n");
    expect(header).toContain("missing_fields");
    expect(line).toContain('"role_arn"');
    expect(line).toContain('"learner@example.com"');
    expect(line).toContain('"aws"');
    expect(csv.split("\n")).toHaveLength(2);
  });

  it("escapes quotes and joins multiple missing fields", () => {
    const csv = toReadinessCsv([{
      ...rows[0],
      message: 'He said "no"',
      changes: { ...rows[0].changes, missing_fields: ["role_arn", "external_id"] },
    }]);
    expect(csv).toContain('"role_arn | external_id"');
    expect(csv).toContain('"He said ""no"""');
  });
});
