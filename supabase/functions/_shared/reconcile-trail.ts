// Immutable reconcile audit trail.
//
// Every watchdog queue transition (attempt number, backoff delay, error cause,
// state change) is appended to public.reconcile_audit_trail. The table is
// append-only at the database level, so this file only ever inserts.
import { backoffDelay } from "./retry.ts";

export type ReconcileOutcome = "started" | "succeeded" | "retrying" | "failed" | "skipped" | "deferred";

export interface ReconcileTransition {
  vmId?: string | null;
  labTemplateId?: string | null;
  entityLabel?: string | null;
  provider?: string | null;
  region?: string | null;
  /** Loop stage, e.g. "reconcile-aws" / "cloud-delete" / "watchdog-cleanup". */
  step: string;
  attempt?: number;
  maxAttempts?: number;
  /** Upper bound of the wait before the next attempt; derived when omitted. */
  backoffDelayMs?: number | null;
  fromState?: string | null;
  toState?: string | null;
  outcome: ReconcileOutcome;
  errorCause?: string | null;
  errorMessage?: string | null;
  detail?: Record<string, unknown>;
  correlationId?: string | null;
}

/** Classifies an error message into a stable, filterable cause code. */
export function classifyCause(message: string | null | undefined): string {
  const msg = (message ?? "").toLowerCase();
  if (!msg) return "unknown";
  if (/not configured|missing credential|missing field|providerconfig|awsconfig/.test(msg)) return "config";
  if (/unauthorized|forbidden|access denied|invalid client|expired token/.test(msg)) return "auth";
  if (/throttl|rate limit|too many requests|429/.test(msg)) return "throttled";
  if (/quota|limit exceeded|capacity/.test(msg)) return "quota";
  if (/not found|404|does not exist/.test(msg)) return "not_found";
  if (/timeout|timed out|socket|econnreset|network|dns/.test(msg)) return "network";
  if (/5\d\d|internal server error|service unavailable/.test(msg)) return "provider_error";
  return "unknown";
}

/**
 * Appends one reconcile transition. Never throws — observability must not be
 * able to break the watchdog loop it is observing.
 */
export async function recordReconcileTransition(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  t: ReconcileTransition,
): Promise<void> {
  try {
    const attempt = t.attempt ?? 1;
    const maxAttempts = t.maxAttempts ?? 3;
    const exhausted = attempt >= maxAttempts;
    const delay = t.backoffDelayMs !== undefined
      ? t.backoffDelayMs
      : (t.outcome === "retrying" || (t.outcome === "failed" && !exhausted))
        ? backoffDelay(attempt)
        : null;

    await admin.from("reconcile_audit_trail").insert({
      vm_id: t.vmId ?? null,
      lab_template_id: t.labTemplateId ?? null,
      entity_label: t.entityLabel ?? null,
      provider: t.provider ?? "unknown",
      region: t.region ?? null,
      step: t.step,
      attempt,
      max_attempts: maxAttempts,
      backoff_delay_ms: delay,
      from_state: t.fromState ?? null,
      to_state: t.toState ?? null,
      outcome: t.outcome,
      error_cause: t.errorCause ?? (t.errorMessage ? classifyCause(t.errorMessage) : null),
      error_message: t.errorMessage ? String(t.errorMessage).slice(0, 1000) : null,
      detail: t.detail ?? {},
      correlation_id: t.correlationId ?? null,
    });
  } catch (e) {
    console.error("reconcile trail write failed:", e instanceof Error ? e.message : e);
  }
}

/** Reads the recorded transitions for one lab/provider, newest first. */
export async function readReconcileTrail(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  filter: { vmId?: string | null; provider?: string | null; limit?: number },
) {
  let q = admin
    .from("reconcile_audit_trail")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(Math.min(filter.limit ?? 100, 500));
  if (filter.vmId) q = q.eq("vm_id", filter.vmId);
  if (filter.provider) q = q.eq("provider", filter.provider);
  const { data } = await q;
  return (data ?? []) as Record<string, unknown>[];
}
