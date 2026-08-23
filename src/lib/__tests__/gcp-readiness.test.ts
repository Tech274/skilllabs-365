import { describe, it, expect } from "vitest";
import {
  gcpBindingBlockers,
  bindingSaveBlockers,
  gcpReadinessFromCreateError,
  GCP_ACCESS_METHOD_MESSAGE,
  CREDENTIAL_CHECKLIST,
} from "@/lib/cloud-access";

const fields = (b: { field: string }[]) => b.map((x) => x.field);

describe("GCP readiness validation", () => {
  it("blocks when project_id is missing", () => {
    expect(fields(gcpBindingBlockers({ user_role: "roles/viewer" }))).toEqual(["project_id"]);
  });

  it("blocks when both access methods are blank", () => {
    const blockers = gcpBindingBlockers({ project_id: "skilltrack-labs" });
    expect(fields(blockers)).toEqual(["gcp_access_method"]);
    expect(blockers[0].message).toBe(GCP_ACCESS_METHOD_MESSAGE);
  });

  it("accepts a lab service account alone", () => {
    expect(gcpBindingBlockers({
      project_id: "skilltrack-labs",
      lab_service_account: "lab-runner@skilltrack-labs.iam.gserviceaccount.com",
    })).toHaveLength(0);
  });

  it("accepts a learner IAM role alone", () => {
    expect(gcpBindingBlockers({ project_id: "skilltrack-labs", user_role: "roles/viewer" })).toHaveLength(0);
  });

  it("accepts both access methods together", () => {
    expect(gcpBindingBlockers({
      project_id: "skilltrack-labs",
      lab_service_account: "lab-runner@skilltrack-labs.iam.gserviceaccount.com",
      user_role: "roles/viewer",
    })).toHaveLength(0);
  });

  it("rejects malformed values even when both methods are present", () => {
    const blockers = gcpBindingBlockers({
      project_id: "X",
      lab_service_account: "nope",
      user_role: "viewer",
    });
    expect(fields(blockers)).toEqual(["project_id", "lab_service_account", "user_role"]);
  });

  it("treats whitespace-only values as blank", () => {
    expect(fields(gcpBindingBlockers({ project_id: "skilltrack-labs", user_role: "   " })))
      .toEqual(["gcp_access_method"]);
  });

  it("only applies GCP rules to GCP templates", () => {
    expect(bindingSaveBlockers("aws", {})).toHaveLength(0);
    expect(bindingSaveBlockers("azure", {})).toHaveLength(0);
    expect(fields(bindingSaveBlockers("gcp", {}))).toContain("project_id");
  });
});

describe("GCP blocker mapping to the student checklist", () => {
  it("has a checklist row for every field the validator can block on", () => {
    const known = new Set(CREDENTIAL_CHECKLIST.gcp.map((i) => i.field));
    const produced = new Set([
      ...fields(gcpBindingBlockers({})),
      ...fields(gcpBindingBlockers({ project_id: "skilltrack-labs" })),
      ...fields(gcpBindingBlockers({ project_id: "skilltrack-labs", lab_service_account: "nope", user_role: "viewer" })),
    ]);
    for (const field of produced) expect(known.has(field)).toBe(true);
  });

  it("marks the access method row as required in the checklist", () => {
    const row = CREDENTIAL_CHECKLIST.gcp.find((i) => i.field === "gcp_access_method");
    expect(row?.required).toBe(true);
  });

  it("maps a legacy create-time GCP error onto the gcp_access_method blocker", () => {
    const readiness = gcpReadinessFromCreateError(
      "gcp",
      "GCP template is incomplete: set lab_service_account or user_role",
    );
    expect(readiness?.ready).toBe(false);
    expect(fields(readiness!.blockers)).toEqual(["gcp_access_method"]);
  });

  it("ignores unrelated errors and non-GCP providers", () => {
    expect(gcpReadinessFromCreateError("gcp", "Quota exceeded")).toBeNull();
    expect(gcpReadinessFromCreateError("aws", "GCP template is incomplete")).toBeNull();
  });
});
