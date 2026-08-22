import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { functions: { invoke: (...args: unknown[]) => invoke(...args) } },
}));

import {
  canDownloadArtifact,
  isReadinessResolvedNotification,
  preflightErrorMessage,
  resolveReadinessBlock,
} from "@/lib/readiness-flow";

beforeEach(() => invoke.mockReset());

describe("admin Resolve re-validation", () => {
  it("returns the re-validation result and learner notification count", async () => {
    invoke.mockResolvedValue({
      data: { resolved: true, notified: 3, readiness: { ready: true, provider: "aws", template_id: "tpl-1", template_name: "AWS Lab", blockers: [], provider_account_linked: true } },
      error: null,
    });
    const out = await resolveReadinessBlock("tpl-1", "rotated keys");
    expect(invoke).toHaveBeenCalledWith("readiness-admin", {
      body: { action: "resolve", template_id: "tpl-1", note: "rotated keys" },
    });
    expect(out.resolved).toBe(true);
    expect(out.notified).toBe(3);
    expect(out.readiness?.ready).toBe(true);
  });

  it("keeps the block when bindings are still incomplete", async () => {
    invoke.mockResolvedValue({
      data: { resolved: false, notified: 0, readiness: { ready: false, provider: "aws", template_id: "tpl-1", template_name: "AWS Lab", blockers: [{ field: "role_arn", message: "Role ARN is required." }], provider_account_linked: false } },
      error: null,
    });
    const out = await resolveReadinessBlock("tpl-1");
    expect(out.resolved).toBe(false);
    expect(out.readiness?.blockers[0].field).toBe("role_arn");
  });

  it("surfaces edge function errors instead of claiming success", async () => {
    invoke.mockResolvedValue({ data: null, error: { message: "Forbidden" } });
    const out = await resolveReadinessBlock("tpl-1");
    expect(out).toMatchObject({ resolved: false, error: "Forbidden" });
  });
});

describe("realtime student updates", () => {
  it("re-checks only on readiness_resolved notifications", () => {
    expect(isReadinessResolvedNotification({ new: { type: "readiness_resolved" } })).toBe(true);
    expect(isReadinessResolvedNotification({ type: "readiness_resolved" })).toBe(true);
    expect(isReadinessResolvedNotification({ new: { type: "watchdog_failing" } })).toBe(false);
    expect(isReadinessResolvedNotification(null)).toBe(false);
  });
});

describe("AWS preflight error messaging", () => {
  it("names the account and every missing field", () => {
    const msg = preflightErrorMessage({
      ok: false,
      provider: "aws",
      account_name: "SkillTrack AWS",
      missing_fields: ["access_key_id", "secret_access_key"],
      message: "Credentials are incomplete.",
      suggestion: "Update them under Admin → Resource Providers.",
    });
    expect(msg).toContain("SkillTrack AWS is missing: access_key_id, secret_access_key.");
    expect(msg).toContain("Admin → Resource Providers");
    expect(msg).not.toContain("ProviderConfigError");
  });

  it("returns null when the provider is ready", () => {
    expect(preflightErrorMessage({ ok: true, provider: "aws" })).toBeNull();
  });
});

describe("artifact download RBAC", () => {
  it("allows downloads only when the server authorises the admin", async () => {
    invoke.mockResolvedValue({ data: { allowed: true }, error: null });
    await expect(canDownloadArtifact("trust-policy", "tpl-1")).resolves.toEqual({ allowed: true, error: null });
    expect(invoke).toHaveBeenCalledWith("readiness-admin", {
      body: { action: "artifact_access", template_id: "tpl-1", artifact: "trust-policy" },
    });
  });

  it("denies the download for non-admins", async () => {
    invoke.mockResolvedValue({ data: null, error: { message: "Admin access required" } });
    await expect(canDownloadArtifact("trust-policy")).resolves.toEqual({
      allowed: false,
      error: "Admin access required",
    });
  });
});
