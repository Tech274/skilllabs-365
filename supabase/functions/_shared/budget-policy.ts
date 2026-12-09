// Provider-aware budget policy enforcement for launch paths.
//
// Mirrors src/lib/budget-policy.ts (the admin UI uses the same shape and the
// same allow/warn/block maths). Kept as a separate file because edge functions
// cannot import from the Vite `src/` tree.
import { recordAudit } from "./admin-audit.ts";

export type CloudProviderKey = "aws" | "azure" | "gcp";

export interface BudgetPolicy {
  enabled: boolean;
  global_daily_cap: number;
  global_monthly_cap: number;
  warn_at_percent: number;
  block_at_percent: number;
  provider_caps: Record<CloudProviderKey, number>;
}

export const BUDGET_POLICY_KEY = "budget_policies";

export const DEFAULT_BUDGET_POLICY: BudgetPolicy = {
  enabled: false,
  global_daily_cap: 100,
  global_monthly_cap: 1000,
  warn_at_percent: 80,
  block_at_percent: 100,
  provider_caps: { aws: 300, azure: 300, gcp: 300 },
};

export function normalizeBudgetPolicy(raw: unknown): BudgetPolicy {
  const v = (raw ?? {}) as Partial<BudgetPolicy> & { provider_caps?: Partial<Record<CloudProviderKey, number>> };
  const num = (x: unknown, fallback: number) => {
    const n = Number(x);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    enabled: Boolean(v.enabled),
    global_daily_cap: num(v.global_daily_cap, DEFAULT_BUDGET_POLICY.global_daily_cap),
    global_monthly_cap: num(v.global_monthly_cap, DEFAULT_BUDGET_POLICY.global_monthly_cap),
    warn_at_percent: num(v.warn_at_percent, DEFAULT_BUDGET_POLICY.warn_at_percent),
    block_at_percent: num(v.block_at_percent, DEFAULT_BUDGET_POLICY.block_at_percent),
    provider_caps: {
      aws: num(v.provider_caps?.aws, DEFAULT_BUDGET_POLICY.provider_caps.aws),
      azure: num(v.provider_caps?.azure, DEFAULT_BUDGET_POLICY.provider_caps.azure),
      gcp: num(v.provider_caps?.gcp, DEFAULT_BUDGET_POLICY.provider_caps.gcp),
    },
  };
}

/** Admin-facing validation. Returns the list of problems (empty when valid). */
export function validateBudgetPolicy(policy: BudgetPolicy): string[] {
  const errors: string[] = [];
  if (policy.warn_at_percent < 0 || policy.warn_at_percent > 200) errors.push("Warning percent must be between 0 and 200.");
  if (policy.block_at_percent < 0 || policy.block_at_percent > 200) errors.push("Blocking percent must be between 0 and 200.");
  if (policy.block_at_percent < policy.warn_at_percent) errors.push("Blocking percent must be greater than or equal to the warning percent.");
  if (policy.global_daily_cap <= 0) errors.push("Daily cap must be greater than zero.");
  if (policy.global_monthly_cap <= 0) errors.push("Monthly cap must be greater than zero.");
  if (policy.global_monthly_cap < policy.global_daily_cap) errors.push("Monthly cap must be at least the daily cap.");
  for (const p of ["aws", "azure", "gcp"] as CloudProviderKey[]) {
    if (policy.provider_caps[p] < 0) errors.push(`${p.toUpperCase()} cap cannot be negative.`);
  }
  return errors;
}

/** Preflight clamp so a misconfigured policy can never disable enforcement. */
export function clampBudgetPolicy(policy: BudgetPolicy): { policy: BudgetPolicy; errors: string[] } {
  const errors = validateBudgetPolicy(policy);
  if (errors.length === 0) return { policy, errors };
  const clamp = (n: number, fallback: number) => (Number.isFinite(n) && n > 0 ? n : fallback);
  const warn = Math.min(Math.max(policy.warn_at_percent, 0), 200);
  const daily = clamp(policy.global_daily_cap, DEFAULT_BUDGET_POLICY.global_daily_cap);
  return {
    errors,
    policy: {
      ...policy,
      warn_at_percent: warn,
      block_at_percent: Math.min(Math.max(policy.block_at_percent, warn), 200),
      global_daily_cap: daily,
      global_monthly_cap: Math.max(clamp(policy.global_monthly_cap, DEFAULT_BUDGET_POLICY.global_monthly_cap), daily),
      provider_caps: {
        aws: Math.max(policy.provider_caps.aws, 0),
        azure: Math.max(policy.provider_caps.azure, 0),
        gcp: Math.max(policy.provider_caps.gcp, 0),
      },
    },
  };
}

export interface BudgetSpend {
  daily: number;
  monthly: number;
  perProvider: Partial<Record<CloudProviderKey, number>>;
}

export type BudgetDecisionLevel = "allow" | "warn" | "block";

export interface BudgetBlocker {
  limit: string;
  label: string;
  level: Exclude<BudgetDecisionLevel, "allow">;
  cap: number;
  used: number;
  usedPercent: number;
  remaining: number;
  message: string;
}

export interface BudgetDecision {
  level: BudgetDecisionLevel;
  limit: string | null;
  usedPercent: number;
  message: string;
  blockers: BudgetBlocker[];
  remaining: number | null;
  policyErrors: string[];
}

const allowed: BudgetDecision = {
  level: "allow", limit: null, usedPercent: 0, message: "Within budget.",
  blockers: [], remaining: null, policyErrors: [],
};

export function evaluateBudget(
  rawPolicy: BudgetPolicy,
  spend: BudgetSpend,
  opts: { provider?: CloudProviderKey | string | null; estimatedCost?: number } = {},
): BudgetDecision {
  if (!rawPolicy.enabled) return allowed;
  const { policy, errors: policyErrors } = clampBudgetPolicy(rawPolicy);

  const add = Math.max(0, opts.estimatedCost ?? 0);
  const provider = (opts.provider ?? "") as CloudProviderKey;
  const checks: { limit: string; used: number; cap: number; label: string }[] = [
    { limit: "global_daily_cap", used: spend.daily + add, cap: policy.global_daily_cap, label: "daily platform budget" },
    { limit: "global_monthly_cap", used: spend.monthly + add, cap: policy.global_monthly_cap, label: "monthly platform budget" },
  ];
  if (provider && policy.provider_caps[provider] !== undefined) {
    checks.push({
      limit: `provider_cap:${provider}`,
      used: (spend.perProvider[provider] ?? 0) + add,
      cap: policy.provider_caps[provider],
      label: `${provider.toUpperCase()} monthly budget`,
    });
  }

  const blockers: BudgetBlocker[] = [];
  for (const c of checks) {
    if (c.cap <= 0) continue;
    const pct = (c.used / c.cap) * 100;
    const level: BudgetDecisionLevel = pct >= policy.block_at_percent
      ? "block"
      : pct >= policy.warn_at_percent
        ? "warn"
        : "allow";
    if (level === "allow") continue;
    blockers.push({
      limit: c.limit,
      label: c.label,
      level,
      cap: c.cap,
      used: Math.round(c.used * 100) / 100,
      usedPercent: Math.round(pct * 10) / 10,
      remaining: Math.round(Math.max(0, c.cap - c.used) * 100) / 100,
      message: level === "block"
        ? `Launch blocked: the ${c.label} of $${c.cap} is exhausted (estimated $${c.used.toFixed(2)} used, ${Math.round(pct)}%). Ask an administrator to raise the cap or wait for the next period.`
        : `Heads up: ${Math.round(pct)}% of the ${c.label} ($${c.cap}) is already used.`,
    });
  }

  blockers.sort((a, b) =>
    (a.level === b.level ? b.usedPercent - a.usedPercent : a.level === "block" ? -1 : 1));
  const worst = blockers[0];
  if (!worst) return { ...allowed, policyErrors };
  return {
    level: worst.level,
    limit: worst.limit,
    usedPercent: worst.usedPercent,
    message: worst.message,
    blockers,
    remaining: worst.remaining,
    policyErrors,
  };
}

// deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
type Db = any;

export async function loadBudgetPolicy(admin: Db): Promise<BudgetPolicy> {
  const { data } = await admin
    .from("platform_settings").select("value").eq("key", BUDGET_POLICY_KEY).maybeSingle();
  return normalizeBudgetPolicy(data?.value ?? null);
}

const HOUR_MS = 3_600_000;

/**
 * Best-effort spend estimate from what the current schema records: VM uptime
 * priced by `virtual_machines.hourly_rate`, plus credits consumed by cloud
 * access sessions.
 */
export async function estimateSpend(admin: Db, now: Date = new Date()): Promise<BudgetSpend> {
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();

  const [{ data: vms }, { data: sessions }] = await Promise.all([
    admin.from("virtual_machines")
      .select("provider, hourly_rate, created_at, updated_at, status")
      .gte("created_at", monthStart),
    admin.from("access_sessions")
      .select("provider, credit_consumed, started_at")
      .gte("started_at", monthStart),
  ]);

  const spend: BudgetSpend = { daily: 0, monthly: 0, perProvider: {} };
  const bump = (provider: string | null, amount: number, startedAt: string) => {
    if (!Number.isFinite(amount) || amount <= 0) return;
    spend.monthly += amount;
    if (startedAt >= dayStart) spend.daily += amount;
    const key = (provider ?? "").toLowerCase() as CloudProviderKey;
    if (key) spend.perProvider[key] = (spend.perProvider[key] ?? 0) + amount;
  };

  for (const vm of vms ?? []) {
    const rate = Number(vm.hourly_rate ?? 0);
    if (!rate) continue;
    const start = new Date(vm.created_at).getTime();
    const end = ["terminated", "stopped", "deallocated", "expired", "failed"].includes(vm.status)
      ? new Date(vm.updated_at ?? vm.created_at).getTime()
      : now.getTime();
    bump(vm.provider, (Math.max(0, end - start) / HOUR_MS) * rate, vm.created_at);
  }
  for (const s of sessions ?? []) {
    bump(s.provider, Number(s.credit_consumed ?? 0), s.started_at);
  }
  return spend;
}

/**
 * Single entry point for launch paths. Returns null when the launch may
 * proceed, or a blocking decision (already audited) when it may not.
 */
export async function enforceBudget(
  admin: Db,
  opts: {
    provider?: string | null;
    estimatedCost?: number;
    actorId?: string | null;
    actorEmail?: string | null;
    entityType: string;
    entityId?: string | null;
    entityLabel?: string | null;
  },
): Promise<BudgetDecision | null> {
  const policy = await loadBudgetPolicy(admin);
  if (!policy.enabled) return null;

  const spend = await estimateSpend(admin);
  const decision = evaluateBudget(policy, spend, { provider: opts.provider, estimatedCost: opts.estimatedCost });
  if (decision.level !== "block") return null;

  await recordAudit(admin, {
    actorId: opts.actorId ?? null,
    actorEmail: opts.actorEmail ?? null,
    actorType: "user",
    action: "budget.blocked",
    entityType: opts.entityType,
    entityId: opts.entityId ?? null,
    entityLabel: opts.entityLabel ?? null,
    outcome: "blocked",
    changes: {
      provider: opts.provider ?? null,
      limit: decision.limit,
      used_percent: decision.usedPercent,
      remaining: decision.remaining,
      policy_errors: decision.policyErrors,
      blockers: decision.blockers.map((b) => ({ limit: b.limit, cap: b.cap, used: b.used, used_percent: b.usedPercent })),
      estimated_cost: opts.estimatedCost ?? null,
      spend_daily: Math.round(spend.daily * 100) / 100,
      spend_monthly: Math.round(spend.monthly * 100) / 100,
    },
    message: decision.message,
  }).catch((e) => console.error("budget audit failed:", e));

  return decision;
}
