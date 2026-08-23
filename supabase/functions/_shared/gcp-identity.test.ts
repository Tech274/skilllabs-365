// Learner GCP identity readiness rules shared by template-readiness and
// cloud-access-session. Run with: deno test supabase/functions/
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { gcpIdentityBlocker, gcpGrantsUserRole } from "./gcp-identity.ts";

Deno.test("user_role template without gcp_principal_email is blocked", () => {
  const b = gcpIdentityBlocker({ project_id: "p", user_role: "roles/viewer" }, null, null);
  assertEquals(b?.field, "gcp_principal_email");
  assertEquals(b?.message.includes("An admin must set it"), true);
});

Deno.test("user_role template with gcp_principal_email is ready", () => {
  assertEquals(gcpIdentityBlocker({ user_role: "roles/viewer" }, null, "learner@example.com"), null);
});

Deno.test("blank gcp_principal_email still blocks", () => {
  assertEquals(gcpIdentityBlocker({ user_role: "roles/viewer" }, null, "   ")?.field, "gcp_principal_email");
});

Deno.test("lab_service_account-only template does not require gcp_principal_email", () => {
  assertEquals(
    gcpIdentityBlocker({ project_id: "p", lab_service_account: "sa@p.iam.gserviceaccount.com" }, null, null),
    null,
  );
});

Deno.test("user_role inherited from the provider account still requires identity", () => {
  assertEquals(gcpGrantsUserRole({ project_id: "p" }, { user_role: "roles/viewer" }), true);
  assertEquals(gcpIdentityBlocker({ project_id: "p" }, { user_role: "roles/viewer" }, null)?.field, "gcp_principal_email");
});
