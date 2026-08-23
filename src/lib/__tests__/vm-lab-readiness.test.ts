import { describe, it, expect } from "vitest";
import {
  isVmBindingBlocked,
  vmReadinessArea,
  vmReadinessChecklist,
  vmReadinessSummary,
} from "@/lib/vm-lab-readiness";

describe("isVmBindingBlocked", () => {
  it("detects the structured launch-gate payload", () => {
    expect(isVmBindingBlocked({ code: "VM_BINDING_BLOCKED", blockers: [] })).toBe(true);
  });

  it("detects payloads that only carry blockers", () => {
    expect(isVmBindingBlocked({ blockers: [{ field: "subnet_id", message: "x" }] })).toBe(true);
  });

  it("ignores ordinary provisioning errors", () => {
    expect(isVmBindingBlocked({ error: "Azure quota exceeded" })).toBe(false);
    expect(isVmBindingBlocked(null)).toBe(false);
    expect(isVmBindingBlocked("VM_BINDING_BLOCKED")).toBe(false);
  });
});

describe("vmReadinessArea", () => {
  it("maps cloud fields to learner-facing areas", () => {
    expect(vmReadinessArea("subscription_id")).toBe("provider");
    expect(vmReadinessArea("subnet_id")).toBe("network");
    expect(vmReadinessArea("ami_id")).toBe("image");
    expect(vmReadinessArea("admin_username")).toBe("credential");
    expect(vmReadinessArea("connection_protocol")).toBe("gateway");
    expect(vmReadinessArea("idle_timeout_minutes")).toBe("session");
  });

  it("falls back to other for unknown fields", () => {
    expect(vmReadinessArea("something_new")).toBe("other");
  });
});

describe("vmReadinessChecklist", () => {
  it("returns an empty list when there are no blockers", () => {
    expect(vmReadinessChecklist([])).toEqual([]);
    expect(vmReadinessChecklist(null)).toEqual([]);
  });

  it("de-duplicates repeated fields", () => {
    const items = vmReadinessChecklist([
      { field: "subnet_id", message: "Subnet ID is required." },
      { field: "subnet_id", message: "Subnet ID must be fully qualified." },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].detail).toBe("Subnet ID is required.");
  });

  it("never leaks the raw field name as the learner label", () => {
    const items = vmReadinessChecklist([{ field: "image_reference", message: "Image reference is required." }]);
    expect(items[0].label).not.toContain("image_reference");
    expect(items[0].area).toBe("image");
  });

  it("keeps the admin message as the detail line", () => {
    const items = vmReadinessChecklist([{ field: "provider_account", message: "No resource provider account is linked." }]);
    expect(items[0].detail).toBe("No resource provider account is linked.");
  });

  it("substitutes a default detail when the message is blank", () => {
    const items = vmReadinessChecklist([{ field: "binding", message: "" }]);
    expect(items[0].detail).toContain("administrator");
  });
});

describe("vmReadinessSummary", () => {
  it("reports readiness when nothing is outstanding", () => {
    expect(vmReadinessSummary([])).toContain("ready to launch");
  });

  it("lists each distinct area once", () => {
    const items = vmReadinessChecklist([
      { field: "subnet_id", message: "a" },
      { field: "security_group_id", message: "b" },
      { field: "ami_id", message: "c" },
    ]);
    const summary = vmReadinessSummary(items);
    expect(summary).toContain("Lab network");
    expect(summary).toContain("Machine image and size");
    expect(summary.match(/Lab network/g)).toHaveLength(1);
  });
});
