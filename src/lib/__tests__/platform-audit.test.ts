import { describe, expect, it } from "vitest";
import {
  DEFAULT_PLATFORM_AUDIT_COLUMNS, actorOf, filterPlatformAuditRows,
  providerOf, toPlatformAuditCsv, type PlatformAuditRow,
} from "@/lib/platform-audit";

const row = (over: Partial<PlatformAuditRow> = {}): PlatformAuditRow => ({
  id: "1",
  created_at: "2026-01-10T10:00:00.000Z",
  actor_id: "u1",
  actor_email: "admin@skillhub365.co.in",
  actor_type: "user",
  action: "template.readiness_blocked",
  entity_type: "access_template",
  entity_id: "t1",
  entity_label: "AWS Sandbox",
  outcome: "blocked",
  message: "Missing role_arn",
  correlation_id: null,
  changes: { provider: "aws" },
  ...over,
});

describe("platform audit", () => {
  it("reads provider out of the changes payload", () => {
    expect(providerOf(row())).toBe("aws");
    expect(providerOf(row({ changes: {} }))).toBeNull();
    expect(providerOf(row({ changes: { provider: "GCP" } }))).toBe("gcp");
  });

  it("falls back through actor identifiers", () => {
    expect(actorOf(row())).toBe("admin@skillhub365.co.in");
    expect(actorOf(row({ actor_email: null }))).toBe("u1");
    expect(actorOf(row({ actor_email: null, actor_id: null, actor_type: "system" }))).toBe("system");
  });

  it("filters by action, provider, outcome and search", () => {
    const rows = [row(), row({ id: "2", action: "budget.blocked", changes: { provider: "azure" }, outcome: "blocked" })];
    expect(filterPlatformAuditRows(rows, { action: "budget.blocked" })).toHaveLength(1);
    expect(filterPlatformAuditRows(rows, { provider: "azure" })[0].id).toBe("2");
    expect(filterPlatformAuditRows(rows, { outcome: "success" })).toHaveLength(0);
    expect(filterPlatformAuditRows(rows, { search: "budget" })).toHaveLength(1);
    expect(filterPlatformAuditRows(rows, { action: "all", provider: "all" })).toHaveLength(2);
  });

  it("applies the date range window", () => {
    const rows = [row(), row({ id: "2", created_at: "2025-01-01T00:00:00.000Z" })];
    const out = filterPlatformAuditRows(rows, { from: new Date("2026-01-01T00:00:00.000Z"), to: null });
    expect(out.map((r) => r.id)).toEqual(["1"]);
  });

  it("exports only the selected CSV columns and escapes commas", () => {
    const csv = toPlatformAuditCsv([row({ message: "Blocked, needs role_arn" })], ["action", "message"]);
    const [header, line] = csv.split("\n");
    expect(header).toBe("Action,Message");
    expect(line).toBe('template.readiness_blocked,"Blocked, needs role_arn"');
  });

  it("uses a sensible default column set", () => {
    expect(DEFAULT_PLATFORM_AUDIT_COLUMNS).toContain("provider");
    expect(DEFAULT_PLATFORM_AUDIT_COLUMNS).not.toContain("changes");
  });
});
