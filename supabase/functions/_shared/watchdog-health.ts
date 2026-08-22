// Watchdog health monitoring.
//
// A crashed or repeatedly failing labs-watchdog is invisible until labs stop
// expiring. Every failure is recorded in admin_audit_logs; once a run fails
// (or the same lab/provider step fails) 5+ times inside the alert window, all
// platform admins get an in-app notification and an email naming the failing
// lab and provider.
import { recordAudit } from "./admin-audit.ts";
import { sendBrandedEmail } from "./notify-email.ts";
import { BRAND } from "./brand.ts";

export const FAILURE_THRESHOLD = 5;
const WINDOW_MINUTES = 60;
const ALERT_COOLDOWN_MIN = 30;
const AUDIT_ACTION = "watchdog.failure";

export interface WatchdogFailure {
  /** Which part of the loop broke, e.g. "reconcile" / "cleanup" / "run". */
  step: string;
  message: string;
  vmId?: string | null;
  labName?: string | null;
  provider?: string | null;
  correlationId?: string | null;
}

/**
 * Records one watchdog failure and alerts admins when the failure count for the
 * same step crosses the threshold within the window. Never throws.
 */
export async function recordWatchdogFailure(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  failure: WatchdogFailure,
): Promise<{ recent: number; alerted: boolean }> {
  try {
    await recordAudit(admin, {
      actorType: "watchdog",
      action: AUDIT_ACTION,
      entityType: "labs_watchdog",
      entityId: failure.vmId ?? null,
      entityLabel: failure.labName ?? failure.step,
      outcome: "failed",
      changes: {
        step: failure.step,
        provider: failure.provider ?? null,
        vm_id: failure.vmId ?? null,
      },
      message: failure.message,
      correlationId: failure.correlationId ?? null,
    });

    const since = new Date(Date.now() - WINDOW_MINUTES * 60_000).toISOString();
    const { data: recentRows } = await admin
      .from("admin_audit_logs")
      .select("id, changes")
      .eq("action", AUDIT_ACTION)
      .gte("created_at", since)
      .limit(200);

    const sameStep = (recentRows ?? []).filter(
      (r: { changes?: { step?: string } | null }) => (r.changes?.step ?? "") === failure.step,
    );
    const recent = sameStep.length;
    if (recent < FAILURE_THRESHOLD) return { recent, alerted: false };

    const title = `Lab watchdog failing: ${failure.step} (${recent} failures/hour)`;

    // Throttle: one alert per step per cooldown window.
    const cooldownSince = new Date(Date.now() - ALERT_COOLDOWN_MIN * 60_000).toISOString();
    const { data: alerted } = await admin
      .from("notifications")
      .select("id")
      .eq("type", "watchdog_failing")
      .eq("title", title)
      .gte("created_at", cooldownSince)
      .limit(1);
    if (alerted && alerted.length > 0) return { recent, alerted: false };

    const { data: adminRoles } = await admin
      .from("user_roles").select("user_id").in("role", ["admin", "super_admin"]);
    const adminIds: string[] = [...new Set<string>((adminRoles ?? []).map((r: { user_id: string }) => r.user_id))];
    if (adminIds.length === 0) return { recent, alerted: false };

    const message =
      `The lab expiry watchdog has failed ${recent} times in the last hour during "${failure.step}".\n`
      + `Lab: ${failure.labName ?? failure.vmId ?? "n/a"}\n`
      + `Provider: ${(failure.provider ?? "unknown").toUpperCase()}\n`
      + `Last error: ${failure.message}`;

    await admin.from("notifications").insert(
      adminIds.map((uid) => ({ user_id: uid, type: "watchdog_failing", title, message })),
    );

    const { data: profiles } = await admin.from("profiles").select("email").in("user_id", adminIds);
    const recipients: string[] = (profiles ?? [])
      .map((p: { email: string | null }) => p.email)
      .filter((e: string | null): e is string => Boolean(e));

    for (const to of recipients) {
      await sendBrandedEmail({
        to,
        subject: title,
        title: "Lab watchdog needs attention",
        intro:
          `The automated lab expiry watchdog failed ${recent} times in the last hour. Expired labs may not be `
          + `cleaned up until this is fixed.`,
        rows: [
          { label: "Failing step", value: failure.step },
          { label: "Lab", value: failure.labName ?? failure.vmId ?? "—" },
          { label: "Provider", value: (failure.provider ?? "unknown").toUpperCase() },
          { label: "Failures (1h)", value: String(recent) },
          { label: "Last error", value: failure.message.slice(0, 300) },
        ],
        cta: { label: "Open provisioning status", url: `${BRAND.site}/admin/provisioning-status` },
        footerNote: "You are receiving this because you administer cloud labs.",
      });
    }

    return { recent, alerted: true };
  } catch (e) {
    console.error("watchdog failure alert failed:", e instanceof Error ? e.message : e);
    return { recent: 0, alerted: false };
  }
}
