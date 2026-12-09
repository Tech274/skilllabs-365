// Shared template readiness evaluation + admin "Resolve" flow.
//
// Readiness answers one question: can this access template mint cloud
// credentials right now? Admins use the same evaluation when they mark a
// readiness block as fixed, which re-validates and pings every affected learner
// so their panel unblocks itself without a refresh.
import { validateBinding } from "./access-binding.ts";
import { resolveAccount, type ProviderKey } from "./cloud-providers/accounts.ts";
import { preflightProvider } from "./provider-preflight.ts";
import { recordAudit } from "./admin-audit.ts";

export interface ReadinessBlocker { field: string; message: string }

export interface TemplateReadiness {
  ready: boolean;
  provider: string;
  template_id: string;
  template_name: string | null;
  blockers: ReadinessBlocker[];
  warnings: ReadinessBlocker[];
  provider_account_linked: boolean;
  /** Template provider_config merged over the linked provider account defaults. */
  effective_config: Record<string, unknown>;
  /** Raw config of the linked provider account (null when none is linked). */
  account_config: Record<string, unknown> | null;
}


/** Evaluates a template's binding + linked resource provider credentials. */
export async function evaluateTemplateReadiness(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  templateId: string,
): Promise<TemplateReadiness | null> {
  const { data: tpl } = await admin
    .from("access_templates").select("*").eq("id", templateId).maybeSingle();
  if (!tpl) return null;

  const account = await resolveAccount(admin, tpl.provider as ProviderKey, tpl.provider_account_id)
    .catch(() => null);

  const check = validateBinding(tpl.provider, (tpl.provider_config ?? {}) as Record<string, unknown>, {
    durationMinutes: tpl.session_duration_minutes,
    region: tpl.region,
    accountDefaults: account?.config ?? null,
  });

  const blockers: ReadinessBlocker[] = check.errors.map((e) => ({ field: e.field, message: e.message }));

  if (!account) {
    blockers.unshift({
      field: "provider_account",
      message: "No cloud provider account is linked to this template. An administrator must connect one under Resource Providers.",
    });
  } else {
    // Credentials on the linked provider must be complete too, otherwise the
    // learner would only discover the gap at connect time.
    const pre = await preflightProvider(admin, tpl.provider, tpl.provider_account_id);
    if (!pre.ok) {
      for (const field of pre.missing_fields) {
        blockers.push({ field, message: `${pre.message} ${pre.suggestion}`.trim() });
      }
    }
  }

  if (tpl.status !== "published") {
    blockers.unshift({ field: "status", message: "This template is not published yet." });
  }

  // A guided lab must have a guide that matches the required format, otherwise
  // learners would open a half-written guide next to a running lab.
  const { data: guide } = await admin
    .from("lab_guides")
    .select("id, status, validation_report")
    .eq("access_template_id", templateId)
    .maybeSingle();

  if (tpl.guided && !guide) {
    blockers.push({
      field: "guide",
      message: "This lab is marked as guided but no guide has been imported yet.",
    });
  } else if (guide && guide.status !== "published") {
    const issues = Array.isArray(guide.validation_report) ? guide.validation_report : [];
    blockers.push({
      field: "guide",
      message: issues.length
        ? `The lab guide does not match the required format: ${issues.map((i: { message: string }) => i.message).join(" ")}`
        : "The lab guide is hidden from learners. Publish it or remove it.",
    });
  }

  const accountConfig = (account?.config ?? null) as Record<string, unknown> | null;

  return {
    ready: blockers.length === 0,
    provider: tpl.provider,
    template_id: templateId,
    template_name: tpl.name ?? null,
    blockers,
    warnings: check.warnings.map((w) => ({ field: w.field, message: w.message })),
    provider_account_linked: Boolean(account),
    effective_config: { ...(accountConfig ?? {}), ...((tpl.provider_config ?? {}) as Record<string, unknown>) },
    account_config: accountConfig,
  };
}

/**
 * Admin marks a readiness block as fixed: re-validate, audit the outcome and
 * notify every learner who was previously blocked on this template so their
 * open panel re-checks immediately (realtime) and resumes their saved request.
 */
export async function resolveReadinessBlock(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  opts: { templateId: string; actorId: string; actorEmail?: string | null; note?: string | null },
): Promise<{ readiness: TemplateReadiness | null; notified: number }> {
  const readiness = await evaluateTemplateReadiness(admin, opts.templateId);
  if (!readiness) return { readiness: null, notified: 0 };

  // Everyone blocked on this template in the recent past.
  const { data: blocks } = await admin
    .from("admin_audit_logs")
    .select("actor_id, changes")
    .eq("action", "template.readiness_blocked")
    .eq("entity_id", opts.templateId)
    .order("created_at", { ascending: false })
    .limit(200);

  const learnerIds = [...new Set<string>(
    (blocks ?? [])
      .map((b: { actor_id: string | null }) => b.actor_id)
      .filter((id: string | null): id is string => Boolean(id)),
  )];

  let notified = 0;
  if (readiness.ready && learnerIds.length > 0) {
    const { error } = await admin.from("notifications").insert(
      learnerIds.map((uid) => ({
        user_id: uid,
        type: "readiness_resolved",
        title: `"${readiness.template_name ?? "Your lab"}" is ready`,
        message:
          `An administrator finished configuring the ${readiness.provider.toUpperCase()} binding. `
          + `Your saved lab request is being re-validated automatically — no need to refresh.`,
      })),
    );
    if (!error) notified = learnerIds.length;
  }

  await recordAudit(admin, {
    actorId: opts.actorId,
    actorEmail: opts.actorEmail ?? null,
    actorType: "user",
    action: readiness.ready ? "template.readiness_resolved" : "template.readiness_resolve_failed",
    entityType: "access_template",
    entityId: opts.templateId,
    entityLabel: readiness.template_name,
    outcome: readiness.ready ? "success" : "blocked",
    changes: {
      provider: readiness.provider,
      blockers: readiness.blockers,
      missing_fields: readiness.blockers.map((b) => b.field),
      learners_notified: notified,
      note: opts.note ?? null,
    },
    message: readiness.ready
      ? `Readiness block cleared; ${notified} learner(s) re-validated automatically.`
      : `Resolve attempted but the template is still blocked: ${readiness.blockers.map((b) => b.field).join(", ")}`,
  });

  return { readiness, notified };
}
