import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { buildReadinessAudit, readinessAlertText } from "./readiness-alerts.ts";

const ctx = {
  userId: "11111111-1111-1111-1111-111111111111",
  userEmail: "learner@example.com",
  templateId: "22222222-2222-2222-2222-222222222222",
  templateName: "AWS EC2 Fundamentals",
  provider: "aws",
  status: "published",
  providerAccountLinked: false,
  blockers: [{ field: "role_arn", message: "Role ARN is required." }],
};

Deno.test("readiness audit records the blocked outcome and missing fields", () => {
  const entry = buildReadinessAudit(ctx);
  assertEquals(entry.action, "template.readiness_blocked");
  assertEquals(entry.outcome, "blocked");
  assertEquals(entry.entityType, "access_template");
  assertEquals(entry.entityId, ctx.templateId);
  assertEquals((entry.changes as Record<string, unknown>).missing_fields, ["role_arn"]);
  assertEquals((entry.changes as Record<string, unknown>).provider_account_linked, false);
  assert(entry.message?.includes("role_arn"));
});

Deno.test("alert text names the learner, lab and each missing field", () => {
  const { title, message } = readinessAlertText(ctx);
  assert(title.includes("AWS EC2 Fundamentals"));
  assert(title.includes("AWS"));
  assert(message.includes("learner@example.com"));
  assert(message.includes("role_arn"));
});
