import { describe, expect, it } from "vitest";
import {
  filterLaunchRows, orderByAffinity, rankRecentWorkspaces, toLaunchCsv,
  type WorkspaceLaunchRow,
} from "@/lib/workspace-launches";

const row = (over: Partial<WorkspaceLaunchRow> = {}): WorkspaceLaunchRow => ({
  id: "1",
  created_at: "2026-01-10T10:00:00.000Z",
  user_id: "u1",
  user_email: "learner@skillhub365.co.in",
  workspace_id: "w1",
  workspace_name: "JupyterLab",
  launch_type: "direct",
  launch_url: "https://jupyter.org/try",
  generated_email: null,
  ...over,
});

describe("workspace launch report", () => {
  it("filters by user, workspace, type and date window", () => {
    const rows = [
      row(),
      row({ id: "2", user_email: "other@x.io", workspace_name: "Metabase", launch_type: "trial_signup", created_at: "2025-01-01T00:00:00.000Z" }),
    ];
    expect(filterLaunchRows(rows, { user: "learner" })).toHaveLength(1);
    expect(filterLaunchRows(rows, { workspace: "metabase" })[0].id).toBe("2");
    expect(filterLaunchRows(rows, { launchType: "trial_signup" })).toHaveLength(1);
    expect(filterLaunchRows(rows, { from: new Date("2026-01-01T00:00:00.000Z"), to: null })).toHaveLength(1);
    expect(filterLaunchRows(rows, { workspace: "all", launchType: "all" })).toHaveLength(2);
  });

  it("exports CSV with escaped values", () => {
    const csv = toLaunchCsv([row({ workspace_name: "BI, Analytics" })]);
    const [header, line] = csv.split("\n");
    expect(header).toContain("Workspace");
    expect(line).toContain('"BI, Analytics"');
  });

  it("ranks workspaces by usage then recency", () => {
    const order = rankRecentWorkspaces([
      { workspace_id: "a", created_at: "2026-01-01T00:00:00.000Z" },
      { workspace_id: "b", created_at: "2026-02-01T00:00:00.000Z" },
      { workspace_id: "a", created_at: "2026-01-02T00:00:00.000Z" },
      { workspace_id: null, created_at: "2026-01-02T00:00:00.000Z" },
    ]);
    expect(order).toEqual(["a", "b"]);
  });

  it("orders favorites first, then most used", () => {
    const items = [{ id: "x" }, { id: "y" }, { id: "z" }];
    const out = orderByAffinity(items, new Set(["z"]), ["y"]);
    expect(out.map((i) => i.id)).toEqual(["z", "y", "x"]);
  });
});
