import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { validateBinding, bindingFingerprint } from "./access-binding.ts";

Deno.test("aws binding requires a well-formed role ARN", () => {
  const bad = validateBinding("aws", { role_arn: "not-an-arn" });
  assertEquals(bad.valid, false);
  assert(bad.errors.some((e) => e.field === "role_arn"));

  const good = validateBinding("aws", {
    role_arn: "arn:aws:iam::123456789012:role/LabReadOnly",
    external_id: "abc",
    session_policy: '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["ec2:Describe*"],"Resource":"*"}]}',
  });
  assertEquals(good.valid, true);
  assertEquals(good.risk, "low");
});

Deno.test("azure binding flags subscription-wide Owner as high risk", () => {
  const p = validateBinding("azure", {
    subscription_id: "dabf81c7-5b1a-42c2-9ea0-ae108280d91e",
    role_definition_id: "8e3af657-a8ff-443c-a75c-2fe8c4bcb635",
  });
  assertEquals(p.valid, true);
  assertEquals(p.risk, "high");
  assert(p.warnings.length > 0);
});

Deno.test("gcp binding rejects malformed role and service account", () => {
  const p = validateBinding("gcp", {
    project_id: "lab-project-01",
    lab_service_account: "nope",
    user_role: "viewer",
  });
  assertEquals(p.valid, false);
  assertEquals(p.errors.length, 2);
});

Deno.test("fingerprint never leaks the external id", () => {
  const fp = bindingFingerprint("aws", { role_arn: "arn:aws:iam::123456789012:role/X", external_id: "s3cret" });
  assertEquals(fp.external_id, "«set»");
});

Deno.test("gcp binding blocks when neither service account nor learner role is set", () => {
  const p = validateBinding("gcp", { project_id: "lab-project-01" });
  assertEquals(p.valid, false);
  assert(p.errors.some((e) => e.field === "gcp_access_method"));

  const ok = validateBinding("gcp", { project_id: "lab-project-01", user_role: "roles/viewer" });
  assertEquals(ok.valid, true);
});
