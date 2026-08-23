import { describe, it, expect } from "vitest";
import {
  publishReadinessBlockers,
  GCP_ACCESS_METHOD_MESSAGE,
  GCP_PRINCIPAL_EMAIL_MESSAGE,
  CREDENTIAL_CHECKLIST,
} from "@/lib/cloud-access";

const fields = (b: { field: string }[]) => b.map((x) => x.field).sort();

describe("publishReadinessBlockers — AWS", () => {
  it("blocks publishing without a role ARN", () => {
    expect(fields(publishReadinessBlockers("aws", {}))).toEqual(["role_arn"]);
  });

  it("blocks a malformed role ARN", () => {
    expect(fields(publishReadinessBlockers("aws", { role_arn: "not-an-arn" }))).toEqual(["role_arn"]);
  });

  it("allows publishing with a valid role ARN", () => {
    expect(publishReadinessBlockers("aws", { role_arn: "arn:aws:iam::123456789012:role/LabAccess" })).toEqual([]);
  });
});

describe("publishReadinessBlockers — Azure", () => {
  it("blocks publishing without a subscription id", () => {
    expect(fields(publishReadinessBlockers("azure", {}))).toEqual(["subscription_id"]);
  });

  it("blocks a non-GUID subscription id", () => {
    expect(fields(publishReadinessBlockers("azure", { subscription_id: "12345" }))).toEqual(["subscription_id"]);
  });

  it("allows publishing with a GUID subscription id", () => {
    expect(publishReadinessBlockers("azure", {
      subscription_id: "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
    })).toEqual([]);
  });
});

describe("publishReadinessBlockers — GCP", () => {
  it("requires a project and an access method", () => {
    expect(fields(publishReadinessBlockers("gcp", {}))).toEqual(["gcp_access_method", "project_id"]);
  });

  it("accepts a lab service account as the access method", () => {
    expect(publishReadinessBlockers("gcp", {
      project_id: "skilltrack-labs",
      lab_service_account: "lab-runner@skilltrack-labs.iam.gserviceaccount.com",
    })).toEqual([]);
  });

  it("accepts a learner IAM role as the access method", () => {
    expect(publishReadinessBlockers("gcp", {
      project_id: "skilltrack-labs",
      user_role: "roles/viewer",
    })).toEqual([]);
  });

  it("explains the missing access method in learner-facing language", () => {
    const blockers = publishReadinessBlockers("gcp", { project_id: "skilltrack-labs" });
    expect(blockers[0]).toEqual({ field: "gcp_access_method", message: GCP_ACCESS_METHOD_MESSAGE });
  });

  it("ignores whitespace-only binding values", () => {
    expect(fields(publishReadinessBlockers("gcp", { project_id: "   ", user_role: "  " })))
      .toEqual(["gcp_access_method", "project_id"]);
  });
});

describe("GCP learner identity requirement", () => {
  /** Mirrors the server rule: only user_role templates need gcp_principal_email. */
  const needsPrincipalEmail = (binding: Record<string, string>) =>
    Boolean((binding.user_role ?? "").trim());

  it("requires gcp_principal_email when the template grants a learner IAM role", () => {
    expect(needsPrincipalEmail({ project_id: "p", user_role: "roles/viewer" })).toBe(true);
  });

  it("does not require gcp_principal_email for lab_service_account-only templates", () => {
    expect(needsPrincipalEmail({
      project_id: "p",
      lab_service_account: "lab-runner@p.iam.gserviceaccount.com",
    })).toBe(false);
  });

  it("surfaces gcp_principal_email in the learner credential checklist", () => {
    const item = CREDENTIAL_CHECKLIST.gcp.find((c) => c.field === "gcp_principal_email");
    expect(item).toBeDefined();
    expect(GCP_PRINCIPAL_EMAIL_MESSAGE).toContain("gcp_principal_email");
  });
});

describe("publishReadinessBlockers — other providers", () => {
  it("does not gate providers without session credential support", () => {
    expect(publishReadinessBlockers("oci", {})).toEqual([]);
  });
});
