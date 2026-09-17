import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Regression guard: the Operations Dashboard must keep its live
 * `virtual_machines` subscription so VM status counts refresh without a manual
 * reload. This was silently dropped once before.
 */
const source = readFileSync(resolve(process.cwd(), "src/pages/Index.tsx"), "utf8");

describe("Operations Dashboard realtime subscription", () => {
  it("subscribes to postgres_changes for virtual_machines", () => {
    const onCalls = [...source.matchAll(/\.on\(\s*"postgres_changes"\s*,\s*\{([^}]*)\}/g)].map((m) => m[1]);
    const vmSubscription = onCalls.find((args) => /table:\s*"virtual_machines"/.test(args));
    expect(vmSubscription, "no virtual_machines postgres_changes subscription found").toBeTruthy();
    expect(vmSubscription).toMatch(/event:\s*"\*"/);
    expect(vmSubscription).toMatch(/schema:\s*"public"/);
  });

  it("refetches VMs and quotas when a change arrives, and cleans the channel up", () => {
    // Handler may be an inline block or concise arrow — capture whichever form.
    const handler =
      /table:\s*"virtual_machines"\s*\}\s*,\s*\(\)\s*=>\s*\{([\s\S]*?)\}\s*\)/.exec(source)?.[1] ??
      /table:\s*"virtual_machines"\s*\}\s*,\s*\(\)\s*=>\s*([^\n)]+)\)/.exec(source)?.[1] ??
      "";
    expect(handler).toContain("fetchVMs()");
    expect(handler).toContain("fetchQuotas()");
    expect(source).toContain("supabase.removeChannel(channel)");
    expect(source).toContain(".subscribe()");
  });
});
