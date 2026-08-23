// Reconcile SLA watchdog.
//
// A lab/provider that sits in the reconcile queue past its SLA is a silent
// outage: the lab never terminates, the learner never reconnects and nothing
// surfaces it. This module detects those breaches and alerts platform admins
// in-app and by email (throttled, one alert per lab/provider per cooldown).
import { sendBrandedEmail } from "./notify-email.ts";
import { BRAND } from "./brand.ts";
import { recordAudit } from "./admin-audit.ts";

export const DEFAULT_SLA_MINUTES = 30;
const ALERT_COOLDOWN_MIN = 60;

export interface SlaVm {
  id: string;
  provider?: string | null;
  region?: string | null;
  status: string;
  expires_at: string | null;
  lab_name?: string | null;
}

export interface SlaTrailRow {
  vm_id: string | null;
  provider: string | null;
  step: string;
  outcome: string;
  attempt: number;
  error_message: string | null;
  error_cause: string | null;
  created_at: string;
}

export interface SlaBreach {
  vmId: string;
  labLabel: string;
  provider: string;
  region: string | null;
  status: string;
  /** Minutes the lab has been overdue for reconcile. */
  overdueMinutes: number;
  attempts: number;
  lastError: string | null;
  lastCause: string | null;
  lastStep: string | null;
}

/**
 * Pure SLA evaluation: a VM breaches when its expiry passed more than
 * `slaMinutes` ago and it is still in a non-terminal state.
 */
export function findSlaBreaches(
  vms: SlaVm[],
  trail: SlaTrailRow[],
  options: { slaMinutes?: number; now?: number } = {},
): SlaBreach[] {
  const slaMinutes = options.slaMinutes ?? DEFAULT_SLA_MINUTES;
  const now = options.now ?? Date.now();
  const terminal = new Set(["terminated", "failed", "expired"]);

  const byVm = new Map<string, SlaTrailRow[]>();
  for (const row of trail) {
    if (!row.vm_id) continue;
    const list = byVm.get(row.vm_id) ?? [];
    list.push(row);
    byVm.set(row.vm_id, list);
  }

  const breaches: SlaBreach[] = [];
  for (const vm of vms) {
    if (terminal.has(vm.status)) continue;
    if (!vm.expires_at) continue;
    const overdueMs = now - new Date(vm.expires_at).getTime();
    if (overdueMs < slaMinutes * 60_000) continue;

    const rows = (byVm.get(vm.id) ?? []).slice()
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const failures = rows.filter((r) => r.outcome === "failed" || r.outcome === "retrying" || r.outcome === "deferred");
    const last = failures[0] ?? null;

    breaches.push({
      vmId: vm.id,
      labLabel: vm.lab_name ?? vm.id,
      provider: vm.provider ?? "unknown",
      region: vm.region ?? null,
      status: vm.status,
      overdueMinutes: Math.floor(overdueMs / 60_000),
      attempts: failures.length,
      lastError: last?.error_message ?? null,
      lastCause: last?.error_cause ?? null,
      lastStep: last?.step ?? null,
    });
  }

  return breaches.sort((a, b) => b.overdueMinutes - a.overdueMinutes);
}

/**
 * Detects SLA breaches for the current queue and alerts admins. Returns the
 * breaches found and how many produced a fresh alert. Never throws.
 */
export async function checkReconcileSla(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  options: { slaMinutes?: number; correlationId?: string | null } = {},
): Promise<{ breaches: SlaBreach[]; alerted: number }> {
  const slaMinutes = options.slaMinutes ?? DEFAULT_SLA_MINUTES;
  try {
    const { data: vmRows } = await admin
      .from("virtual_machines")
      .select("id, provider, region, status, expires_at, lab_templates(name)")
      .in("status", ["provisioning", "starting", "running", "idle", "stopped", "deallocated"])
      .not("expires_at", "is", null)
      .limit(200);

    const vms: SlaVm[] = ((vmRows ?? []) as Record<string, unknown>[]).map((v) => ({
      id: String(v.id),
      provider: (v.provider as string) ?? null,
      region: (v.region as string) ?? null,
      status: String(v.status),
      expires_at: (v.expires_at as string) ?? null,
      lab_name: ((v.lab_templates as { name?: string } | null)?.name) ?? null,
    }));

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data: trail } = await admin
      .from("reconcile_audit_trail")
      .select("vm_id, provider, step, outcome, attempt, error_message, error_cause, created_at")
      .gte("created_at", since)
      .limit(500);

    const breaches = findSlaBreaches(vms, (trail ?? []) as SlaTrailRow[], { slaMinutes });
    if (breaches.length === 0) return { breaches, alerted: 0 };

    const { data: adminRoles } = await admin
      .from("user_roles").select("user_id").in("role", ["admin", "super_admin"]);
    const adminIds: string[] = [...new Set<string>((adminRoles ?? []).map((r: { user_id: string }) => r.user_id))];

    const { data: profiles } = adminIds.length
      ? await admin.from("profiles").select("email").in("user_id", adminIds)
      : { data: [] };
    const recipients: string[] = ((profiles ?? []) as { email: string | null }[])
      .map((p) => p.email).filter((e): e is string => Boolean(e));

    const cooldownSince = new Date(Date.now() - ALERT_COOLDOWN_MIN * 60_000).toISOString();
    let alerted = 0;

    for (const b of breaches) {
      const title = `Reconcile SLA breached: ${b.labLabel} (${b.provider.toUpperCase()})`;

      const { data: recent } = await admin
        .from("notifications")
        .select("id")
        .eq("type", "reconcile_sla_breach")
        .eq("title", title)
        .gte("created_at", cooldownSince)
        .limit(1);
      if (recent && recent.length > 0) continue;

      const message =
        `This lab has been stuck in the reconcile queue for ${b.overdueMinutes} minute(s), past the `
        + `${slaMinutes}-minute SLA.\nProvider: ${b.provider.toUpperCase()}\nStatus: ${b.status}\n`
        + `Failed attempts: ${b.attempts}\nLast error: ${b.lastError ?? "none recorded"}`;

      if (adminIds.length > 0) {
        await admin.from("notifications").insert(
          adminIds.map((uid) => ({ user_id: uid, type: "reconcile_sla_breach", title, message })),
        );
      }

      for (const to of recipients) {
        await sendBrandedEmail({
          to,
          subject: title,
          title: "A lab is stuck in the reconcile queue",
          intro:
            `The reconcile queue has not cleared this lab within the ${slaMinutes}-minute SLA. `
            + `Cloud resources may still be running and billing.`,
          rows: [
            { label: "Lab", value: b.labLabel },
            { label: "Provider", value: b.provider.toUpperCase() },
            { label: "Region", value: b.region ?? "—" },
            { label: "Current status", value: b.status },
            { label: "Overdue", value: `${b.overdueMinutes} min` },
            { label: "Failed attempts", value: String(b.attempts) },
            { label: "Last error", value: (b.lastError ?? "none recorded").slice(0, 300) },
          ],
          cta: { label: "Open watchdog queue", url: `${BRAND.site}/admin/watchdog-queue` },
          footerNote: "You are receiving this because you administer cloud labs.",
        });
      }

      await recordAudit(admin, {
        actorType: "watchdog",
        action: "reconcile.sla_breach",
        entityType: "virtual_machine",
        entityId: b.vmId,
        entityLabel: b.labLabel,
        outcome: "failed",
        changes: {
          provider: b.provider,
          overdue_minutes: b.overdueMinutes,
          sla_minutes: slaMinutes,
          attempts: b.attempts,
          error_cause: b.lastCause,
          step: b.lastStep,
        },
        message: `Reconcile SLA breached by ${b.overdueMinutes} min`,
        correlationId: options.correlationId ?? null,
      });

      alerted++;
    }

    return { breaches, alerted };
  } catch (e) {
    console.error("reconcile SLA check failed:", e instanceof Error ? e.message : e);
    return { breaches: [], alerted: 0 };
  }
}
