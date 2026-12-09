// Deno tests for the Phase 1 GCP identity rule.
// Run with: deno test supabase/functions/
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { gcpGrantsUserRole, GCP_PRINCIPAL_EMAIL_MESSAGE } from "./index.ts";
import { validateBinding } from "../_shared/access-binding.ts";

Deno.test("gcpGrantsUserRole: true when the template sets a learner IAM role", () => {
  assertEquals(gcpGrantsUserRole({ project_id: "p", user_role: "roles/viewer" }, null), true);
});

Deno.test("gcpGrantsUserRole: true when only the account defaults set a role", () => {
  assertEquals(gcpGrantsUserRole({ project_id: "p" }, { user_role: "roles/viewer" }), true);
});

Deno.test("gcpGrantsUserRole: false for lab_service_account-only templates", () => {
  assertEquals(
    gcpGrantsUserRole({ project_id: "p", lab_service_account: "sa@p.iam.gserviceaccount.com" }, null),
    false,
  );
});

Deno.test("GCP principal email message names the profile field", () => {
  assertEquals(GCP_PRINCIPAL_EMAIL_MESSAGE.includes("gcp_principal_email"), true);
});

Deno.test("publish validation parity: AWS binding without role_arn is invalid", () => {
  const check = validateBinding("aws", {});
  assertEquals(check.valid, false);
  assertEquals(check.errors.some((e) => e.field === "role_arn"), true);
});

Deno.test("publish validation parity: Azure binding without subscription_id is invalid", () => {
  const check = validateBinding("azure", {});
  assertEquals(check.errors.some((e) => e.field === "subscription_id"), true);
});

Deno.test("publish validation parity: GCP binding without an access method is invalid", () => {
  const check = validateBinding("gcp", { project_id: "skilltrack-labs" });
  assertEquals(check.errors.some((e) => e.field === "gcp_access_method"), true);
});
