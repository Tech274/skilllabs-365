/**
 * Template readiness blocking: audit payload + admin alerting.
 *
 * When a learner cannot generate a cloud access link because the template's
 * cloud binding is incomplete, we (a) write a structured audit entry so admins
 * can filter by user / lab / cloud / missing field, and (b) notify every
 * platform admin in-app and by email with the exact missing items.
 */
import { recordAudit, type AuditEntry } from "./admin-audit.ts";
import { sendBrandedEmail, type EmailResult } from "./notify-email.ts";
import { BRAND } from "./brand.ts";

export interface Blocker {
  field: string;
  message: string;
}

export interface ReadinessBlockContext {
  userId: string;
  userEmail?: string | null;
  templateId: string;
  templateName?: string | null;
  provider: string;
  status?: string | null;
  providerAccountLinked: boolean;
  blockers: Blocker[];
}

/** Structured audit entry for a blocked readiness check (pure — unit tested). */
export function buildReadinessAudit(ctx: ReadinessBlockContext): AuditEntry {
  const fields = ctx.blockers.map((b) => b.field);
  return {
    actorId: ctx.userId,
    actorEmail: ctx.userEmail ?? null,
    actorType: "user",
    action: "template.readiness_blocked",
    entityType: "access_template",
    entityId: ctx.templateId,
    entityLabel: ctx.templateName ?? null,
    outcome: "blocked",
    changes: {
      provider: ctx.provider,
      status: ctx.status ?? null,
      provider_account_linked: ctx.providerAccountLinked,
      missing_fields: fields,
      blockers: ctx.blockers,
      learner_email: ctx.userEmail ?? null,
    },
    message: `Link generation blocked: ${fields.join(", ") || "unknown"}`,
  };
}

/** Human-readable alert body shared by the in-app notification and the email. */
export function readinessAlertText(ctx: ReadinessBlockContext): { title: string; message: string } {
  const who = ctx.userEmail || "A learner";
  const lab = ctx.templateName || "a cloud access template";
  const lines = ctx.blockers.map((b) => `• ${b.field} — ${b.message}`).join("\n");
  return {
    title: `Blocked: ${lab} (${ctx.provider.toUpperCase()})`,
    message:
      `${who} could not generate cloud access for "${lab}" because the ${ctx.provider.toUpperCase()} `
      + `binding is incomplete.\nMissing:\n${lines}`,
  };
}

/** Minutes between repeat alerts for the same template. */
const ALERT_COOLDOWN_MIN = 30;

/**
 * Records the audit entry and alerts every platform admin (in-app + email).
 * Best-effort: never throws, never blocks the learner's request.
 */
export async function alertReadinessBlocked(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  ctx: ReadinessBlockContext,
): Promise<{ notified: number; email: EmailResult["outcome"] | "throttled" | "none" }> {
  try {
    await recordAudit(admin, buildReadinessAudit(ctx));
  } catch { /* audit failures are logged inside recordAudit */ }

  try {
    const since = new Date(Date.now() - ALERT_COOLDOWN_MIN * 60_000).toISOString();
    const { title, message } = readinessAlertText(ctx);

    const { data: recent } = await admin
      .from("notifications")
      .select("id")
      .eq("type", "binding_blocked")
      .eq("title", title)
      .gte("created_at", since)
      .limit(1);
    if (recent && recent.length > 0) return { notified: 0, email: "throttled" };

    const { data: adminRoles } = await admin
      .from("user_roles").select("user_id").in("role", ["admin", "super_admin"]);
    const adminIds: string[] = [...new Set<string>((adminRoles ?? []).map((r: { user_id: string }) => r.user_id))];
    if (adminIds.length === 0) return { notified: 0, email: "none" };

    await admin.from("notifications").insert(
      adminIds.map((uid) => ({ user_id: uid, type: "binding_blocked", title, message })),
    );

    const { data: profiles } = await admin
      .from("profiles").select("email").in("user_id", adminIds);
    const recipients: string[] = (profiles ?? [])
      .map((p: { email: string | null }) => p.email)
      .filter((e: string | null): e is string => Boolean(e));

    let outcome: EmailResult["outcome"] | "none" = "none";
    for (const to of recipients) {
      const res = await sendBrandedEmail({
        to,
        subject: title,
        title: "A learner is blocked by an incomplete cloud binding",
        intro:
          `${ctx.userEmail || "A learner"} tried to generate ${ctx.provider.toUpperCase()} access for `
          + `"${ctx.templateName || ctx.templateId}" and was blocked. Complete the binding and the learner's `
          + `saved request resumes automatically.`,
        rows: [
          { label: "Learner", value: ctx.userEmail || ctx.userId },
          { label: "Lab template", value: ctx.templateName || ctx.templateId },
          { label: "Cloud", value: ctx.provider.toUpperCase() },
          { label: "Missing fields", value: ctx.blockers.map((b) => b.field).join(", ") || "—" },
          ...ctx.blockers.map((b) => ({ label: b.field, value: b.message })),
        ],
        cta: { label: "Fix the binding", url: `${BRAND.site}/admin/access-templates/${ctx.templateId}` },
        footerNote: "You are receiving this because you administer cloud access templates.",
      });
      outcome = res.outcome;
    }

    return { notified: adminIds.length, email: outcome };
  } catch (e) {
    console.error("readiness alert failed:", e instanceof Error ? e.message : e);
    return { notified: 0, email: "none" };
  }
}
