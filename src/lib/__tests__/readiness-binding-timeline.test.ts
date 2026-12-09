import { describe, it, expect } from "vitest";
import {
  bindingFields,
  buildBindingTimeline,
  filterBindingTimeline,
  toBindingTimelineCsv,
  type BindingAuditRow,
} from "@/lib/readiness-binding-timeline";

const row = (over: Partial<BindingAuditRow>): BindingAuditRow => ({
  id: Math.random().toString(36).slice(2),
  created_at: "2026-01-01T00:00:00Z",
  action: "template.binding_updated",
  actor_email: "admin@skillhub365.co.in",
  entity_id: "tpl-1",
  entity_label: "GCP Data Lab",
  outcome: "blocked",
  message: null,
  changes: { provider: "gcp", fields: ["project_id"], blockers_after: [] },
  ...over,
});

describe("buildBindingTimeline", () => {
  it("diffs blockers between consecutive events", () => {
    const groups = buildBindingTimeline([
      row({
        created_at: "2026-01-02T10:00:00Z",
        changes: { provider: "gcp", fields: ["lab_service_account"], blockers_after: [] },
      }),
      row({
        created_at: "2026-01-01T10:00:00Z",
        changes: {
          provider: "gcp",
          fields: ["project_id"],
          blockers_after: [{ field: "gcp_access_method", message: "missing" }],
        },
      }),
    ]);

    expect(groups).toHaveLength(1);
    const [latest, first] = groups[0].events; // newest first
    expect(first.introduced).toEqual(["gcp_access_method"]);
    expect(latest.cleared).toEqual(["gcp_access_method"]);
    expect(groups[0].ready).toBe(true);
    expect(groups[0].currentBlockers).toEqual([]);
  });

  it("keeps a template blocked while the access method is still missing", () => {
    const groups = buildBindingTimeline([
      row({
        action: "template.readiness_blocked",
        changes: { provider: "gcp", missing_fields: ["gcp_access_method"] },
      }),
    ]);
    expect(groups[0].ready).toBe(false);
    expect(groups[0].currentBlockers).toEqual(["gcp_access_method"]);
  });

  it("ignores unrelated audit actions and rows without a template", () => {
    expect(buildBindingTimeline([
      row({ action: "binding.artifact_download" }),
      row({ entity_id: null }),
    ])).toEqual([]);
  });
});

describe("filterBindingTimeline", () => {
  const groups = buildBindingTimeline([
    row({
      created_at: "2026-01-05T10:00:00Z",
      changes: { provider: "gcp", fields: ["gcp_access_method"], blockers_after: [] },
    }),
    row({
      entity_id: "tpl-2",
      entity_label: "Azure Lab",
      created_at: "2026-01-06T10:00:00Z",
      changes: {
        provider: "azure",
        fields: ["subscription_id"],
        blockers_after: [{ field: "azure_object_id", message: "missing" }],
      },
    }),
  ]);

  it("filters by provider, field and state", () => {
    expect(filterBindingTimeline(groups, { provider: "gcp" }).map((g) => g.templateId)).toEqual(["tpl-1"]);
    expect(filterBindingTimeline(groups, { field: "gcp_access_method" })).toHaveLength(1);
    expect(filterBindingTimeline(groups, { state: "blocked" }).map((g) => g.templateId)).toEqual(["tpl-2"]);
    expect(filterBindingTimeline(groups, { state: "ready" }).map((g) => g.templateId)).toEqual(["tpl-1"]);
  });

  it("filters by template text and date range", () => {
    expect(filterBindingTimeline(groups, { template: "azure" })).toHaveLength(1);
    expect(filterBindingTimeline(groups, { from: "2026-01-06" }).map((g) => g.templateId)).toEqual(["tpl-2"]);
    expect(filterBindingTimeline(groups, { to: "2026-01-05" }).map((g) => g.templateId)).toEqual(["tpl-1"]);
  });

  it("collects every field for the filter dropdown", () => {
    expect(bindingFields(groups)).toContain("gcp_access_method");
    expect(bindingFields(groups)).toContain("azure_object_id");
  });
});

describe("toBindingTimelineCsv", () => {
  it("exports one row per event with quoted values", () => {
    const groups = buildBindingTimeline([row({})]);
    const csv = toBindingTimelineCsv(groups);
    const lines = csv.split("\n");
    expect(lines[0]).toContain("blockers_after");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"GCP Data Lab"');
  });
});
