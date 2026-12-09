import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { findSlaBreaches, type SlaTrailRow, type SlaVm } from "./reconcile-sla.ts";
import { classifyCause } from "./reconcile-trail.ts";

const now = Date.parse("2026-08-22T12:00:00.000Z");

const vms: SlaVm[] = [
  { id: "vm-1", provider: "aws", region: "us-east-1", status: "running", expires_at: "2026-08-22T11:00:00.000Z", lab_name: "AWS Lab" },
  { id: "vm-2", provider: "azure", region: "eastus", status: "running", expires_at: "2026-08-22T11:50:00.000Z" },
  { id: "vm-3", provider: "aws", region: "us-east-1", status: "terminated", expires_at: "2026-08-20T11:00:00.000Z" },
];

const trail: SlaTrailRow[] = [
  {
    vm_id: "vm-1", provider: "aws", step: "reconcile-aws", outcome: "failed", attempt: 3,
    error_message: "Rate exceeded", error_cause: "throttled", created_at: "2026-08-22T11:30:00.000Z",
  },
  {
    vm_id: "vm-1", provider: "aws", step: "reconcile-aws", outcome: "deferred", attempt: 2,
    error_message: "Rate exceeded", error_cause: "throttled", created_at: "2026-08-22T11:20:00.000Z",
  },
];

Deno.test("SLA breach only for labs overdue past the threshold and still live", () => {
  const breaches = findSlaBreaches(vms, trail, { slaMinutes: 30, now });
  assertEquals(breaches.length, 1);
  assertEquals(breaches[0].vmId, "vm-1");
  assertEquals(breaches[0].overdueMinutes, 60);
  assertEquals(breaches[0].attempts, 2);
  assertEquals(breaches[0].lastCause, "throttled");
  assertEquals(breaches[0].lastStep, "reconcile-aws");
});

Deno.test("classifies error causes for the reconcile trail", () => {
  assertEquals(classifyCause("Rate exceeded, too many requests"), "throttled");
  assertEquals(classifyCause("AwsConfigError: role_arn not configured"), "config");
  assertEquals(classifyCause("Access denied"), "auth");
  assertEquals(classifyCause("connection timed out"), "network");
  assertEquals(classifyCause(null), "unknown");
});
