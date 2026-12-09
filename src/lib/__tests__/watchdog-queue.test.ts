import { describe, expect, it } from "vitest";
import {
  backoffSchedule,
  buildWatchdogQueue,
  formatDelay,
  isDue,
  type QueuedVm,
  type WatchdogFailureRow,
} from "@/lib/watchdog-queue";

const now = Date.parse("2026-08-20T12:00:00.000Z");

const vms: QueuedVm[] = [
  { id: "vm-1", provider: "aws", status: "running", region: "us-east-1", expires_at: "2026-08-20T11:00:00.000Z", lab_name: "AWS Lab" },
  { id: "vm-2", provider: "azure", status: "running", region: "eastus", expires_at: "2026-08-20T13:00:00.000Z", lab_name: "Azure Lab" },
];

const failures: WatchdogFailureRow[] = [
  { id: "f1", created_at: "2026-08-20T11:30:00.000Z", entity_id: "vm-1", entity_label: "AWS Lab", message: "throttled", changes: { step: "reconcile", provider: "aws", vm_id: "vm-1" } },
  { id: "f2", created_at: "2026-08-20T11:40:00.000Z", entity_id: "vm-1", entity_label: "AWS Lab", message: "ProviderConfigError: missing secret access key", changes: { step: "cleanup", provider: "aws", vm_id: "vm-1" } },
];

describe("watchdog queue", () => {
  it("computes the exponential backoff schedule", () => {
    expect(backoffSchedule().map((s) => s.delayMs)).toEqual([400, 800]);
    expect(backoffSchedule(4, 1000, 2000).map((s) => s.delayMs)).toEqual([1000, 2000, 2000]);
    expect(formatDelay(8000)).toBe("8s");
    expect(formatDelay(null)).toBe("—");
  });

  it("marks expired labs as due for reconcile", () => {
    expect(isDue(vms[0], now)).toBe(true);
    expect(isDue(vms[1], now)).toBe(false);
  });

  it("joins failures with labs and reports attempts, steps and next retry", () => {
    const queue = buildWatchdogQueue(failures, vms, now);
    const aws = queue[0];
    expect(aws.vmId).toBe("vm-1");
    expect(aws.state).toBe("failing");
    expect(aws.attempts).toBe(2);
    expect(aws.steps).toEqual(["reconcile", "cleanup"]);
    expect(aws.nextRetryInMs).toBe(800);
    expect(aws.lastError).toContain("missing secret access key");
    expect(queue.find((q) => q.vmId === "vm-2")?.state).toBe("pending");
  });

  it("flags retries as exhausted once attempts reach the limit", () => {
    const many = [0, 1, 2].map((i) => ({ ...failures[0], id: `x${i}` }));
    const [entry] = buildWatchdogQueue(many, [vms[0]], now);
    expect(entry.exhausted).toBe(true);
    expect(entry.nextRetryInMs).toBeNull();
  });
});
