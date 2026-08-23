import { describe, it, expect } from "vitest";
import { bindingArtifacts, missingRequiredFields, wizardFor } from "@/lib/binding-wizard";

describe("binding wizard policy generation", () => {
  it("builds an AWS trust policy limited to sts:AssumeRole with the external id condition", () => {
    const [artifact] = bindingArtifacts("aws", {
      role_arn: "arn:aws:iam::123456789012:role/LabRole",
      external_id: "skilltrack-2026",
    });
    const doc = JSON.parse(artifact.content);
    expect(doc.Version).toBe("2012-10-17");
    expect(doc.Statement).toHaveLength(1);
    expect(doc.Statement[0].Action).toBe("sts:AssumeRole");
    expect(doc.Statement[0].Condition.StringEquals["sts:ExternalId"]).toBe("skilltrack-2026");
  });

  it("omits the external id condition when none is configured", () => {
    const [artifact] = bindingArtifacts("aws", { role_arn: "arn:aws:iam::123456789012:role/LabRole" });
    expect(JSON.parse(artifact.content).Statement[0].Condition).toBeUndefined();
  });

  it("includes the inline session policy as a separate downloadable artifact", () => {
    const artifacts = bindingArtifacts("aws", {
      role_arn: "arn:aws:iam::123456789012:role/LabRole",
      session_policy: '{"Version":"2012-10-17","Statement":[]}',
    });
    expect(artifacts).toHaveLength(2);
    expect(artifacts[1].id).toBe("aws-session-policy");
  });

  it("scopes the Azure role assignment to the resource group when one is set", () => {
    const [artifact] = bindingArtifacts("azure", {
      subscription_id: "dabf81c7-5b1a-42c2-9ea0-ae108280d91e",
      resource_group: "rg-labs",
    });
    const doc = JSON.parse(artifact.content);
    expect(doc.scope).toBe("/subscriptions/dabf81c7-5b1a-42c2-9ea0-ae108280d91e/resourceGroups/rg-labs");
    // Defaults to the built-in Reader role — least privilege.
    expect(doc.properties.roleDefinitionId).toContain("acdd72a7-3385-48ef-bd42-f606fba81ae7");
  });

  it("grants GCP impersonation plus an expiring learner role binding", () => {
    const [artifact] = bindingArtifacts("gcp", {
      project_id: "skilltrack-labs",
      lab_service_account: "lab-runner@skilltrack-labs.iam.gserviceaccount.com",
      user_role: "roles/viewer",
    });
    const doc = JSON.parse(artifact.content);
    expect(doc.bindings[0].role).toBe("roles/iam.serviceAccountTokenCreator");
    expect(doc.bindings[1].role).toBe("roles/viewer");
    expect(doc.bindings[1].condition.expression).toContain("request.time <");
  });

  it("reports required fields that are still missing", () => {
    expect(missingRequiredFields("aws", {}).map((f) => f.key)).toEqual(["role_arn"]);
    expect(missingRequiredFields("gcp", { project_id: "skilltrack-labs" })).toHaveLength(0);
    expect(wizardFor("oci")).toBeNull();
  });
});

describe("platform identity substitution", () => {
  it("substitutes the real platform service account into the GCP policy", () => {
    const doc = JSON.parse(
      wizardFor("gcp")!.policy(
        { project_id: "p1", lab_service_account: "lab@p1.iam.gserviceaccount.com" },
        { platformServiceAccount: "gov@p1.iam.gserviceaccount.com" },
      ),
    );
    expect(doc.bindings[0].members).toEqual(["serviceAccount:gov@p1.iam.gserviceaccount.com"]);
  });

  it("falls back to a placeholder when the identity is unknown", () => {
    const doc = JSON.parse(wizardFor("gcp")!.policy({ project_id: "p1" }));
    expect(doc.bindings[0].members[0]).toContain("<PLATFORM_SERVICE_ACCOUNT>");
  });
});
