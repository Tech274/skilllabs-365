import { describe, it, expect } from "vitest";
import {
  DEFAULT_BUDGET_POLICY,
  evaluateBudget,
  clampBudgetPolicy,
  normalizeBudgetPolicy,
  validateBudgetPolicy,
  type BudgetPolicy,
  type BudgetSpend,
} from "@/lib/budget-policy";

const policy = (over: Partial<BudgetPolicy> = {}): BudgetPolicy => ({
  ...DEFAULT_BUDGET_POLICY,
  enabled: true,
  global_daily_cap: 100,
  global_monthly_cap: 1000,
  warn_at_percent: 80,
  block_at_percent: 100,
  provider_caps: { aws: 300, azure: 300, gcp: 300 },
  ...over,
});

const spend = (over: Partial<BudgetSpend> = {}): BudgetSpend => ({
  daily: 0,
  monthly: 0,
  perProvider: {},
  ...over,
});

describe("normalizeBudgetPolicy", () => {
  it("fills defaults for missing or invalid values", () => {
    const p = normalizeBudgetPolicy({ enabled: true, global_daily_cap: "nonsense", provider_caps: { aws: 50 } });
    expect(p.enabled).toBe(true);
    expect(p.global_daily_cap).toBe(DEFAULT_BUDGET_POLICY.global_daily_cap);
    expect(p.provider_caps.aws).toBe(50);
    expect(p.provider_caps.gcp).toBe(DEFAULT_BUDGET_POLICY.provider_caps.gcp);
  });

  it("treats null as the default policy", () => {
    expect(normalizeBudgetPolicy(null)).toEqual(DEFAULT_BUDGET_POLICY);
  });
});

describe("validateBudgetPolicy", () => {
  it("accepts a sane policy", () => {
    expect(validateBudgetPolicy(policy())).toEqual([]);
  });

  it("rejects a block percent below the warn percent", () => {
    const errors = validateBudgetPolicy(policy({ warn_at_percent: 90, block_at_percent: 50 }));
    expect(errors.some((e) => e.includes("greater than or equal to the warning percent"))).toBe(true);
  });

  it("rejects a monthly cap below the daily cap", () => {
    const errors = validateBudgetPolicy(policy({ global_daily_cap: 500, global_monthly_cap: 100 }));
    expect(errors.some((e) => e.includes("at least the daily cap"))).toBe(true);
  });
});

describe("evaluateBudget", () => {
  it("allows everything when the policy is disabled", () => {
    const d = evaluateBudget(policy({ enabled: false }), spend({ daily: 9999, monthly: 9999 }));
    expect(d.level).toBe("allow");
  });

  it("allows spend below the warning threshold", () => {
    expect(evaluateBudget(policy(), spend({ daily: 10, monthly: 100 })).level).toBe("allow");
  });

  it("warns once the warning percent is reached", () => {
    const d = evaluateBudget(policy(), spend({ daily: 85, monthly: 100 }));
    expect(d.level).toBe("warn");
    expect(d.limit).toBe("global_daily_cap");
  });

  it("blocks once the blocking percent is reached", () => {
    const d = evaluateBudget(policy(), spend({ daily: 100, monthly: 100 }));
    expect(d.level).toBe("block");
    expect(d.limit).toBe("global_daily_cap");
    expect(d.message).toContain("blocked");
  });

  it("counts the estimated cost of the pending launch", () => {
    const under = evaluateBudget(policy(), spend({ daily: 70, monthly: 70 }));
    expect(under.level).toBe("allow");
    const over = evaluateBudget(policy(), spend({ daily: 70, monthly: 70 }), { estimatedCost: 40 });
    expect(over.level).toBe("block");
  });

  it("blocks on a provider cap even when global budgets are healthy", () => {
    const d = evaluateBudget(
      policy(),
      spend({ daily: 1, monthly: 10, perProvider: { aws: 300 } }),
      { provider: "aws" },
    );
    expect(d.level).toBe("block");
    expect(d.limit).toBe("provider_cap:aws");
  });

  it("only applies the cap of the requested provider", () => {
    const s = spend({ daily: 1, monthly: 10, perProvider: { aws: 300 } });
    expect(evaluateBudget(policy(), s, { provider: "gcp" }).level).toBe("allow");
  });

  it("treats a zero provider cap as uncapped", () => {
    const d = evaluateBudget(
      policy({ provider_caps: { aws: 0, azure: 300, gcp: 300 } }),
      spend({ perProvider: { aws: 9999 } }),
      { provider: "aws" },
    );
    expect(d.level).toBe("allow");
  });

  it("prefers a block over a warning when both apply", () => {
    const d = evaluateBudget(
      policy(),
      spend({ daily: 85, monthly: 100, perProvider: { aws: 300 } }),
      { provider: "aws" },
    );
    expect(d.level).toBe("block");
    expect(d.limit).toBe("provider_cap:aws");
  });

  it("is deterministic for identical inputs", () => {
    const args = [policy(), spend({ daily: 81, monthly: 200 })] as const;
    expect(evaluateBudget(...args)).toEqual(evaluateBudget(...args));
  });
});

describe("budget preflight hardening", () => {
  it("clamps an inverted warn/block policy instead of trusting it", () => {
    const { policy: fixed, errors } = clampBudgetPolicy(policy({ warn_at_percent: 90, block_at_percent: 50 }));
    expect(errors.length).toBeGreaterThan(0);
    expect(fixed.block_at_percent).toBe(90);
  });

  it("reports every breached limit with remaining headroom", () => {
    const d = evaluateBudget(
      policy(),
      spend({ daily: 100, monthly: 1000, perProvider: { aws: 300 } }),
      { provider: "aws" },
    );
    expect(d.level).toBe("block");
    expect(d.blockers.length).toBeGreaterThanOrEqual(3);
    expect(d.blockers.every((b) => b.level === "block")).toBe(true);
    expect(d.remaining).toBe(0);
  });

  it("surfaces policy errors on the decision", () => {
    const d = evaluateBudget(policy({ global_monthly_cap: 1, global_daily_cap: 100 }), spend({ daily: 1, monthly: 1 }));
    expect(d.policyErrors.length).toBeGreaterThan(0);
  });
});
