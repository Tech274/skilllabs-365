import { describe, it, expect } from "vitest";
import {
  classifyProvisioningFailure,
  buildErrorBreakdown,
  breakdownAlerts,
  UNKNOWN_ERROR_CLASS,
  type ProvisioningFailureEvent,
} from "../provisioning-error-breakdown";

const evt = (over: Partial<ProvisioningFailureEvent>): ProvisioningFailureEvent => ({
  id: crypto.randomUUID(),
  created_at: "2026-08-24T10:00:00.000Z",
  correlation_id: "c1",
  step: "nic-create",
  status: "failed",
  message: null,
  detail: null,
  ...over,
});

describe("classifyProvisioningFailure", () => {
  it("maps InvalidResourceReference to the network setting", () => {
    const c = classifyProvisioningFailure(
      "Network interface create failed: InvalidResourceReference — Resource /subnets/default not found",
    );
    expect(c.key).toBe("invalid_resource_reference");
    expect(c.adminPath).toBe("/settings?tab=network");
  });

  it("uses the structured code when the message is vague", () => {
    const c = classifyProvisioningFailure("create failed", { code: "ResourceGroupNotFound" });
    expect(c.key).toBe("resource_group_not_found");
  });

  it("detects region mismatch, quota and auth classes", () => {
    expect(classifyProvisioningFailure("subnet is in a different region than the VM").key)
      .toBe("subnet_region_mismatch");
    expect(classifyProvisioningFailure("QuotaExceeded: core quota").key).toBe("quota_exceeded");
    expect(classifyProvisioningFailure("AADSTS7000215 invalid_client").key).toBe("credentials_or_rbac");
  });

  it("falls back to the unknown class", () => {
    expect(classifyProvisioningFailure("something odd happened").key).toBe(UNKNOWN_ERROR_CLASS.key);
    expect(classifyProvisioningFailure(null).key).toBe(UNKNOWN_ERROR_CLASS.key);
  });
});

describe("buildErrorBreakdown", () => {
  it("groups failures, ignores successes and tracks the window", () => {
    const groups = buildErrorBreakdown([
      evt({ message: "InvalidResourceReference subnet missing", correlation_id: "a" }),
      evt({ message: "InvalidResourceReference other subnet", correlation_id: "b", created_at: "2026-08-24T12:00:00.000Z" }),
      evt({ status: "success", message: "InvalidResourceReference ignored" }),
      evt({ message: "QuotaExceeded: core quota", correlation_id: "c" }),
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0].errorClass.key).toBe("invalid_resource_reference");
    expect(groups[0].count).toBe(2);
    expect(groups[0].correlationIds).toEqual(["a", "b"]);
    expect(groups[0].firstSeen).toBe("2026-08-24T10:00:00.000Z");
    expect(groups[0].lastSeen).toBe("2026-08-24T12:00:00.000Z");
    expect(groups[0].samples).toHaveLength(2);
  });

  it("raises alerts with a link to the causing setting", () => {
    const groups = buildErrorBreakdown([evt({ message: "InvalidResourceReference subnet missing" })]);
    const alerts = breakdownAlerts(groups, "the last 24h");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].adminPath).toBe("/settings?tab=network");
    expect(alerts[0].message).toContain("the last 24h");
  });

  it("does not alert on unclassified failures", () => {
    const groups = buildErrorBreakdown([evt({ message: "totally novel failure" })]);
    expect(breakdownAlerts(groups)).toHaveLength(0);
  });
});
