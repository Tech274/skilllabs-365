import { corsHeadersFor, requireUser, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { createSession as awsCreate } from "../_shared/cloud-providers/aws.ts";
import { createSession as azureCreate } from "../_shared/cloud-providers/azure.ts";
import { createSession as gcpCreate, platformIdentity, verifyImpersonationBinding, testImpersonation, bulkVerifyImpersonation, type BulkTarget } from "../_shared/cloud-providers/gcp.ts";
import { recordAudit, diffRecords } from "../_shared/admin-audit.ts";

import { resolveAccount, serviceClient, type ProviderKey } from "../_shared/cloud-providers/accounts.ts";
import { revokeAccessSession, auditMint, type AccessSessionRow } from "../_shared/cloud-access-revoke.ts";
import { validateBinding } from "../_shared/access-binding.ts";
import { alertReadinessBlocked } from "../_shared/readiness-alerts.ts";
import { sendAccessGrantedEmail } from "../_shared/notify-email.ts";

type Provider = ProviderKey;

/** Single source of truth for the missing-Entra-identity message shown to learners. */
export const AZURE_OID_MESSAGE =
  "This user is missing azure_object_id on their profile. An admin must set it before granting Azure access.";

/** Single source of truth for the missing-Google-identity message shown to learners. */
export { GCP_PRINCIPAL_EMAIL_MESSAGE, gcpGrantsUserRole } from "../_shared/gcp-identity.ts";
import { GCP_PRINCIPAL_EMAIL_MESSAGE, gcpGrantsUserRole } from "../_shared/gcp-identity.ts";
import { enforceBudget } from "../_shared/budget-policy.ts";

interface ProviderResult {
  federated_url: string;
  provider_session_ref: string | null;
  scope: Record<string, unknown>;
}

interface SessionRow extends AccessSessionRow {
  refresh_count: number;
  federated_url: string | null;
  parent_session_id: string | null;
  last_activity_at: string | null;
  started_at: string;
}

// deno-lint-ignore no-explicit-any
async function logEvent(supabase: any, session_id: string, event_type: string, actor_id: string | null, payload: Record<string, unknown> = {}) {
  await supabase.from("access_session_events").insert({ session_id, event_type, actor_id, payload });
}

/**
 * Return a reserved seat to the template pool. Best-effort: a bookkeeping
 * failure must never mask the original launch error.
 */
async function releaseSeat(
  // deno-lint-ignore no-explicit-any
  admin: any,
  templateId: string,
  userId: string | null,
  sessionId: string | null,
  reason: string,
) {
  try {
    await admin.rpc("release_template_session_quota", {
      _template_id: templateId,
      _user_id: userId,
      _session_id: sessionId,
      _reason: reason,
    });
  } catch { /* best-effort */ }
}

interface DispatchCtx {
  userId: string;
  userEmail?: string | null;
  templateConfig: Record<string, unknown>;
  region: string | null;
  durationMinutes: number;
  azureObjectId?: string | null;
  azureDefaults?: Record<string, unknown> | null;
  credentials?: Record<string, string> | null;
  accountConfig?: Record<string, unknown> | null;
}

/**
 * Load the resource provider account (credentials + config) for a template, plus
 * any provider-specific user context. Credentials are read with the service role only.
 */
async function loadProviderExtras(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  provider: Provider,
  userId: string,
  accountId?: string | null,
): Promise<Partial<DispatchCtx> & { accountId?: string | null }> {
  const admin = serviceClient();
  const account = await resolveAccount(admin, provider, accountId);
  const extras: Partial<DispatchCtx> & { accountId?: string | null } = {
    credentials: account?.credentials ?? null,
    accountConfig: account?.config ?? null,
    accountId: account?.id ?? null,
  };
  if (provider === "azure" || provider === "gcp") {
    const { data: profile } = await supabase
      .from("profiles").select("azure_object_id, gcp_principal_email, email").eq("user_id", userId).maybeSingle();
    extras.userEmail = profile?.email ?? null;
    if (provider === "gcp") {
      // GCP IAM grants must target the learner's real Google identity, which is
      // recorded separately from the platform login email.
      extras.userEmail = profile?.gcp_principal_email?.trim() || null;
    }
    if (provider === "azure") {
      extras.azureObjectId = profile?.azure_object_id ?? null;
      extras.azureDefaults = account?.config ?? null;
    }
  }
  return extras;
}

async function dispatchCreate(provider: Provider, ctx: DispatchCtx): Promise<ProviderResult> {
  if (provider === "aws") return awsCreate(ctx);
  if (provider === "azure") return azureCreate(ctx);
  if (provider === "gcp") return gcpCreate(ctx);
  throw new Error(`Provider "${provider}" is not supported yet. Supported providers: AWS, Azure, GCP.`);
}

Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const auth = await requireUser(req);
    if (auth instanceof Response) return auth;
    const { userId, supabase } = auth;
    if (auth.isServiceRole) return errorResponse("Forbidden: user session required", 403);
    const admin = serviceClient();

    let body: Record<string, unknown> = {};
    try { body = await req.json(); } catch { /* empty */ }
    const action = String(body.action || "");

    // ---------------------------------------------------------------- preview
    // Admin-facing: validate an access binding and describe the scope that would
    // be issued, before any credential is minted.
    if (action === "preview_binding") {
      const { data: isAdmin } = await supabase.rpc("is_platform_admin", { _user_id: userId });
      if (!isAdmin) return errorResponse("Forbidden", 403);

      const provider = String(body.provider || "");
      const binding = (body.binding ?? {}) as Record<string, unknown>;
      const templateId = body.template_id ? String(body.template_id) : null;

      let durationMinutes = Number(body.duration_minutes) || 60;
      let region: string | null = body.region ? String(body.region) : null;
      let accountDefaults: Record<string, unknown> | null = null;

      if (templateId) {
        const { data: tpl } = await supabase
          .from("access_templates")
          .select("session_duration_minutes, region, provider, provider_account_id")
          .eq("id", templateId).maybeSingle();
        if (tpl) {
          durationMinutes = tpl.session_duration_minutes;
          region = tpl.region;
          const account = await resolveAccount(admin, (provider || tpl.provider) as Provider, tpl.provider_account_id);
          accountDefaults = account?.config ?? null;
        }
      }

      const preview = validateBinding(provider, binding, { durationMinutes, region, accountDefaults });
      return jsonResponse({ preview });
    }

    // ------------------------------------------------- GCP impersonation ops
    // Admin-facing helpers for the binding wizard: reveal the governing service
    // account, verify roles/iam.serviceAccountTokenCreator before impersonation
    // is enabled, and run a live (token-minting) impersonation test.
    // Bulk verifier: check roles/iam.serviceAccountTokenCreator for many lab
    // service accounts (across environments) in one consolidated report.
    if (action === "gcp_bulk_verify") {
      const { data: isAdmin } = await supabase.rpc("is_platform_admin", { _user_id: userId });
      if (!isAdmin) return errorResponse("Forbidden", 403);

      const accountId = body.account_id ? String(body.account_id) : null;
      const account = await resolveAccount(admin, "gcp", accountId);
      if (!account) return errorResponse("No GCP resource provider account is connected.", 400);

      const rawTargets = Array.isArray(body.targets) ? body.targets : [];
      const targets: BulkTarget[] = rawTargets
        .map((t) => t as Record<string, unknown>)
        .map((t) => ({
          label: t.label ? String(t.label) : null,
          lab_service_account: String(t.lab_service_account ?? "").trim(),
          project_id: t.project_id ? String(t.project_id) : null,
        }))
        .filter((t) => t.lab_service_account.length > 0)
        .slice(0, 25);
      if (targets.length === 0) return errorResponse("At least one lab_service_account is required", 400);

      const report = await bulkVerifyImpersonation(account.credentials, targets);
      await recordAudit(admin, {
        actorId: userId,
        action: "gcp.impersonation.bulk_verify",
        entityType: "cloud_provider_account",
        entityId: account.id ?? null,
        entityLabel: account.display_name ?? "GCP provider",
        outcome: report.failed === 0 ? "success" : "failed",
        changes: {
          checked: report.rows.length,
          passed: report.passed,
          failed: report.failed,
          rate_limited: report.rate_limited,
          targets: report.rows.map((r) => ({ lab_service_account: r.lab_service_account, ok: r.ok })),
        },
        message: `Bulk impersonation verification: ${report.passed} passed, ${report.failed} failed.`,
      });
      return jsonResponse({ report });
    }

    if (action === "gcp_identity" || action === "gcp_verify_impersonation" || action === "gcp_impersonation_test" || action === "gcp_record_binding_change") {
      const { data: isAdmin } = await supabase.rpc("is_platform_admin", { _user_id: userId });
      if (!isAdmin) return errorResponse("Forbidden", 403);

      const templateId = body.template_id ? String(body.template_id) : null;
      let accountId: string | null = body.account_id ? String(body.account_id) : null;
      let templateName: string | null = null;
      let templateConfig: Record<string, unknown> = {};
      if (templateId) {
        const { data: tpl } = await supabase
          .from("access_templates").select("name, provider_account_id, provider_config").eq("id", templateId).maybeSingle();
        if (tpl) {
          accountId = accountId ?? tpl.provider_account_id ?? null;
          templateName = tpl.name ?? null;
          templateConfig = (tpl.provider_config ?? {}) as Record<string, unknown>;
        }
      }

      if (action === "gcp_record_binding_change") {
        await recordAudit(admin, {
          actorId: userId,
          action: "gcp.impersonation.updated",
          entityType: "access_template",
          entityId: templateId,
          entityLabel: templateName,
          outcome: "success",
          changes: diffRecords(
            (body.before ?? {}) as Record<string, unknown>,
            (body.after ?? {}) as Record<string, unknown>,
          ),
          message: "GCP impersonation binding updated from the binding wizard.",
        });
        return jsonResponse({ recorded: true });
      }

      const account = await resolveAccount(admin, "gcp", accountId);
      if (!account?.credentials) {
        return errorResponse(
          "No GCP resource provider credentials are configured. Add a GCP account with a Service Account JSON under Admin → Resource Providers.",
          400,
        );
      }
      const projectHint =
        (body.project_id ? String(body.project_id) : null) ??
        (templateConfig.project_id as string | undefined) ??
        ((account.config ?? {}).project_id as string | undefined) ?? null;

      if (action === "gcp_identity") {
        const identity = platformIdentity(account.credentials);
        return jsonResponse({ identity, account_id: account.id ?? null, project_id: projectHint });
      }

      const labSa = String(
        body.lab_service_account ?? templateConfig.lab_service_account ?? "",
      ).trim();
      if (!labSa) return errorResponse("lab_service_account required", 400);

      const result = action === "gcp_impersonation_test"
        ? await testImpersonation(account.credentials, labSa, undefined, projectHint)
        : await verifyImpersonationBinding(account.credentials, labSa, projectHint);

      await recordAudit(admin, {
        actorId: userId,
        action: action === "gcp_impersonation_test" ? "gcp.impersonation.test" : "gcp.impersonation.verify",
        entityType: "access_template",
        entityId: templateId,
        entityLabel: templateName,
        outcome: result.ok ? "success" : "failed",
        changes: {
          platform_service_account: result.platform_service_account,
          lab_service_account: result.lab_service_account,
          granted_permissions: result.granted_permissions,
          missing_permissions: result.missing_permissions,
          project_id: projectHint,
          ...(("token_minted" in result) ? { token_minted: (result as { token_minted: boolean }).token_minted } : {}),
        },
        message: result.message,
      });

      return jsonResponse({ result });
    }


    // -------------------------------------------------------------- readiness
    // Learner-facing: can this template actually mint credentials right now?
    // Returns only field names + plain-language reasons, never any secret.
    if (action === "readiness") {
      const template_id = String(body.template_id || "");
      if (!template_id) return errorResponse("template_id required", 400);

      const { data: allowed } = await supabase.rpc("user_can_access_template", { _user_id: userId, _template_id: template_id });
      if (!allowed) return errorResponse("Forbidden: not entitled to this template", 403);

      const { data: tpl } = await supabase.from("access_templates").select("*").eq("id", template_id).maybeSingle();
      if (!tpl) return errorResponse("Template not found", 404);

      const account = await resolveAccount(admin, tpl.provider as Provider, tpl.provider_account_id);
      const check = validateBinding(tpl.provider, (tpl.provider_config ?? {}) as Record<string, unknown>, {
        durationMinutes: tpl.session_duration_minutes,
        region: tpl.region,
        accountDefaults: account?.config ?? null,
      });

      const blockers = check.errors.map((e) => ({ field: e.field, message: e.message }));

      // Azure mints a per-learner RBAC assignment, so the Entra object id is mandatory.
      if (tpl.provider === "azure") {
        const { data: prof } = await admin
          .from("profiles").select("azure_object_id").eq("user_id", userId).maybeSingle();
        if (!prof?.azure_object_id || !String(prof.azure_object_id).trim()) {
          blockers.unshift({ field: "azure_object_id", message: AZURE_OID_MESSAGE });
        }
      }
      // GCP mints a per-learner IAM grant when user_role is set, so the
      // learner's Google identity is mandatory in that mode only.
      if (tpl.provider === "gcp" && gcpGrantsUserRole(tpl.provider_config as Record<string, unknown>, account?.config ?? null)) {
        const { data: prof } = await admin
          .from("profiles").select("gcp_principal_email").eq("user_id", userId).maybeSingle();
        if (!prof?.gcp_principal_email || !String(prof.gcp_principal_email).trim()) {
          blockers.unshift({ field: "gcp_principal_email", message: GCP_PRINCIPAL_EMAIL_MESSAGE });
        }
      }
      if (!account) {
        blockers.unshift({
          field: "provider_account",
          message: "No cloud provider account is linked to this template. An administrator must connect one under Resource Providers.",
        });
      }
      if (tpl.max_sessions !== null && tpl.max_sessions !== undefined
        && Number(tpl.sessions_used ?? 0) >= Number(tpl.max_sessions)) {
        blockers.unshift({
          field: "max_sessions",
          message: `All ${tpl.max_sessions} sessions allotted to this template have been used. An administrator must raise the session limit.`,
        });
      }
      if (tpl.status !== "published") {
        blockers.unshift({ field: "status", message: "This template is not published yet." });
      }


      // Audit every blocked readiness check and alert admins (in-app + email)
      // with the exact binding fields that stopped a learner.
      if (blockers.length > 0) {
        const { data: prof } = await admin
          .from("profiles").select("email").eq("user_id", userId).maybeSingle();
        await alertReadinessBlocked(admin, {
          userId,
          userEmail: prof?.email ?? null,
          templateId: template_id,
          templateName: tpl.name ?? null,
          provider: tpl.provider,
          status: tpl.status,
          providerAccountLinked: Boolean(account),
          blockers,
        });
      }

      return jsonResponse({
        ready: blockers.length === 0,
        provider: tpl.provider,
        blockers,
        warnings: check.warnings.map((w) => ({ field: w.field, message: w.message })),
      });
    }

    // ---------------------------------------------------------------- create
    if (action === "create") {
      const template_id = String(body.template_id || "");
      if (!template_id) return errorResponse("template_id required", 400);

      // Entitlement re-check on the server
      const { data: allowed } = await supabase.rpc("user_can_access_template", { _user_id: userId, _template_id: template_id });
      if (!allowed) return errorResponse("Forbidden: not entitled to this template", 403);

      const { data: tpl } = await supabase.from("access_templates").select("*").eq("id", template_id).maybeSingle();
      if (!tpl) return errorResponse("Template not found", 404);
      if (tpl.status !== "published") return errorResponse("Template is not published", 400);

      // Refuse to mint credentials for a binding that would not be least-privilege valid.
      const createAccount = await resolveAccount(admin, tpl.provider as Provider, tpl.provider_account_id);
      const check = validateBinding(tpl.provider, (tpl.provider_config ?? {}) as Record<string, unknown>, {
        durationMinutes: tpl.session_duration_minutes,
        region: tpl.region,
        accountDefaults: createAccount?.config ?? null,
      });
      if (!check.valid) {
        return errorResponse(
          "This cloud access template is not fully configured yet, so credentials cannot be issued. "
            + `Ask your administrator to complete it: ${check.errors.map((e) => e.message).join(" ")}`,
          400,
        );
      }

      // Azure requires the learner's Entra object id before any RBAC assignment is attempted.
      if (tpl.provider === "azure") {
        const { data: prof } = await admin
          .from("profiles").select("azure_object_id").eq("user_id", userId).maybeSingle();
        if (!prof?.azure_object_id || !String(prof.azure_object_id).trim()) {
          return errorResponse(AZURE_OID_MESSAGE, 422);
        }
      }

      // GCP: an IAM-role template cannot be issued without the learner's Google identity.
      if (tpl.provider === "gcp" && gcpGrantsUserRole(tpl.provider_config as Record<string, unknown>, createAccount?.config ?? null)) {
        const { data: prof } = await admin
          .from("profiles").select("gcp_principal_email").eq("user_id", userId).maybeSingle();
        if (!prof?.gcp_principal_email || !String(prof.gcp_principal_email).trim()) {
          return errorResponse(GCP_PRINCIPAL_EMAIL_MESSAGE, 422);
        }
      }

      // Provider-aware budget policy: refuse paid session creation when the
      // platform (or that specific cloud) has burned through its cap.
      const sessionBudgetBlock = await enforceBudget(admin, {
        provider: tpl.provider,
        estimatedCost: Number(tpl.credit_limit ?? 0),
        actorId: userId,
        actorEmail: auth.email ?? null,
        entityType: "access_template",
        entityId: template_id,
        entityLabel: tpl.name ?? null,
      });
      if (sessionBudgetBlock) {
        return new Response(
          JSON.stringify({
            error: sessionBudgetBlock.message,
            code: "BUDGET_BLOCKED",
            limit: sessionBudgetBlock.limit,
            used_percent: sessionBudgetBlock.usedPercent,
            remaining: sessionBudgetBlock.remaining,
            blockers: sessionBudgetBlock.blockers,
          }),
          { status: 402, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      // One active session per user per template
      const { data: existing } = await supabase
        .from("access_sessions").select("id").eq("user_id", userId).eq("template_id", template_id)
        .in("status", ["created", "active"]).limit(1).maybeSingle();
      if (existing) return errorResponse("You already have an active session for this template", 409);

      // Admin-defined total session quota for this public cloud template.
      // The RPC takes a row lock, so concurrent launches can never double-spend
      // the last seat. Every consumption is written to the seat-event ledger.
      const { data: quota, error: quotaErr } = await admin
        .rpc("consume_template_session_quota", {
          _template_id: template_id,
          _user_id: userId,
          _session_id: null,
          _region: tpl.region ?? null,
        });
      if (quotaErr) return errorResponse(`Could not reserve a session: ${quotaErr.message}`, 500);
      const quotaResult = (quota ?? {}) as {
        ok?: boolean; reason?: string; max_sessions?: number | null; sessions_used?: number; exhausted?: boolean;
      };
      if (!quotaResult.ok) {
        if (quotaResult.reason === "quota_exhausted") {
          await recordAudit(admin, {
            actorId: userId,
            actorEmail: auth.email ?? null,
            action: "access_template.session_quota_exhausted",
            entityType: "access_template",
            entityId: template_id,
            entityLabel: tpl.name ?? null,
            outcome: "blocked",
            changes: { max_sessions: quotaResult.max_sessions, sessions_used: quotaResult.sessions_used },
            message: "Session quota exhausted; template archived.",
          });
          return new Response(
            JSON.stringify({
              error: `This lab template has used all ${quotaResult.max_sessions} of its allotted sessions and is no longer available. Ask an administrator to raise the session limit.`,
              code: "SESSION_QUOTA_EXHAUSTED",
              max_sessions: quotaResult.max_sessions ?? null,
              sessions_used: quotaResult.sessions_used ?? null,
            }),
            { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } },
          );
        }
        return errorResponse("Template not found", 404);
      }

      const expiresAt = new Date(Date.now() + tpl.session_duration_minutes * 60_000).toISOString();


      // Insert in 'created' state first
      const { data: pending, error: insertErr } = await supabase
        .from("access_sessions").insert({
          user_id: userId,
          template_id,
          provider: tpl.provider,
          region: tpl.region,
          status: "created",
          expires_at: expiresAt,
          scope: tpl.provider_config || {},
        }).select().single();
      if (insertErr || !pending) {
        // Roll the reserved seat back: nothing was ever handed to the learner.
        await releaseSeat(admin, template_id, userId, null, "session_insert_failed");
        return errorResponse(`Could not create session: ${insertErr?.message}`, 500);
      }

      await logEvent(supabase, pending.id, "session.created", userId, { template_id });

      try {
        const extras = await loadProviderExtras(supabase, tpl.provider as Provider, userId, tpl.provider_account_id);
        const result = await dispatchCreate(tpl.provider as Provider, {
          userId: userId,
          templateConfig: tpl.provider_config || {},
          region: tpl.region,
          durationMinutes: tpl.session_duration_minutes,
          ...extras,
        });

        await supabase.from("access_sessions").update({
          status: "active",
          federated_url: result.federated_url,
          provider_session_ref: result.provider_session_ref,
          scope: result.scope,
        }).eq("id", pending.id);

        await logEvent(supabase, pending.id, "credentials.generated", userId, { provider: tpl.provider });
        await auditMint(admin, {
          sessionId: pending.id, userId, templateId: template_id, templateName: tpl.name,
          provider: tpl.provider, binding: (tpl.provider_config ?? {}) as Record<string, unknown>,
          action: "grant", expiresAt, trigger: "user_generate",
        });

        // Branded grant notification (best-effort; never blocks the session).
        const grantMail = await sendAccessGrantedEmail(admin, {
          userId, templateName: tpl.name, provider: tpl.provider,
          region: tpl.region, expiresAt,
        });
        await logEvent(supabase, pending.id, "notification.granted", userId, {
          channel: "email", outcome: grantMail.outcome, detail: grantMail.detail ?? null,
        });

        const { data: full } = await supabase.from("access_sessions").select("*").eq("id", pending.id).maybeSingle();
        return jsonResponse({ session: full });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Provider error";
        await supabase.from("access_sessions").update({ status: "failed", error_message: msg }).eq("id", pending.id);
        await logEvent(supabase, pending.id, "credentials.failed", userId, { error: msg });
        await auditMint(admin, {
          sessionId: pending.id, userId, templateId: template_id, templateName: tpl.name,
          provider: tpl.provider, binding: (tpl.provider_config ?? {}) as Record<string, unknown>,
          action: "grant", outcome: "failed", message: msg, trigger: "user_generate",
        });
        // Failed launch: give the seat back so the pool is not silently drained.
        await releaseSeat(admin, template_id, userId, pending.id, `launch_failed: ${msg}`);
        return errorResponse(msg, 502);
      }
    }

    // ------------------------------------------------- refresh / reconnect
    // `refresh`   — explicit user action.
    // `reconnect` — automatic: called when the user returns to the session UI.
    //               Re-mints only when the credentials are close to expiry (or the
    //               provider reference was lost), otherwise it is a cheap no-op.
    if (action === "refresh" || action === "reconnect") {
      const session_id = String(body.session_id || "");
      if (!session_id) return errorResponse("session_id required", 400);

      const { data: sess } = await supabase.from("access_sessions").select("*").eq("id", session_id).maybeSingle() as { data: SessionRow | null };
      if (!sess) return errorResponse("Session not found", 404);
      if (sess.user_id !== userId) return errorResponse("Forbidden", 403);

      // Entitlement can be revoked mid-session: never re-mint for a learner who
      // is no longer assigned to the template.
      const { data: stillEntitled } = await supabase.rpc("user_can_access_template", {
        _user_id: userId,
        _template_id: sess.template_id,
      });
      if (stillEntitled !== true) {
        await revokeAccessSession(admin, sess, { reason: "admin_revoked", actorId: null, actorType: "system" });
        return errorResponse("Your access to this template has been removed.", 403);
      }

      const remainingMs = new Date(sess.expires_at).getTime() - Date.now();

      // Timer already gone: revoke rather than re-mint.
      if (remainingMs <= 0) {
        const res = await revokeAccessSession(admin, sess, { reason: "timer_expired", actorId: userId });
        const { data: full } = await supabase.from("access_sessions").select("*").eq("id", session_id).maybeSingle();
        return jsonResponse({ session: full, remint: false, revoked: true, revoke: res });
      }

      if (sess.status !== "active") return errorResponse("Session is not active", 400);

      const { data: tpl } = await supabase.from("access_templates").select("*").eq("id", sess.template_id).maybeSingle();
      if (!tpl) return errorResponse("Template not found", 404);

      const REMINT_THRESHOLD_MS = 10 * 60_000;
      const staleCredentials = !sess.provider_session_ref || !sess.federated_url;
      const needsRemint = action === "refresh"
        ? true
        : staleCredentials || remainingMs < REMINT_THRESHOLD_MS;

      if (!needsRemint) {
        await supabase.from("access_sessions")
          .update({ last_activity_at: new Date().toISOString() }).eq("id", session_id);
        const { data: full } = await supabase.from("access_sessions").select("*").eq("id", session_id).maybeSingle();
        return jsonResponse({ session: full, remint: false, reason: "credentials_still_valid" });
      }

      if (action === "refresh" && !tpl.refresh_allowed) {
        return errorResponse("Refresh is not allowed for this template", 400);
      }

      // Extending the wall clock is only allowed when the template permits refresh;
      // an automatic reconnect re-mints inside the existing window otherwise.
      const proposedExpiry = tpl.refresh_allowed
        ? new Date(Date.now() + tpl.session_duration_minutes * 60_000)
        : new Date(sess.expires_at);
      const durationMinutes = Math.max(1, Math.round((proposedExpiry.getTime() - Date.now()) / 60_000));

      try {
        const extras = await loadProviderExtras(supabase, sess.provider as Provider, userId, tpl.provider_account_id);
        // Withdraw the old credential first so nothing outlives the re-mint.
        await revokeAccessSession(admin, sess, { reason: "remint", actorId: userId, keepActive: true });
        const result = await dispatchCreate(sess.provider as Provider, {
          userId: userId,
          templateConfig: tpl.provider_config || {},
          region: tpl.region,
          durationMinutes,
          ...extras,
        });

        await supabase.from("access_sessions").update({
          federated_url: result.federated_url,
          provider_session_ref: result.provider_session_ref,
          expires_at: proposedExpiry.toISOString(),
          refresh_count: sess.refresh_count + 1,
          last_activity_at: new Date().toISOString(),
          scope: result.scope,
          error_message: null,
        }).eq("id", session_id);

        await logEvent(supabase, session_id, "credentials.refreshed", userId, {
          refresh_count: sess.refresh_count + 1, trigger: action,
        });
        await auditMint(admin, {
          sessionId: session_id, userId, templateId: sess.template_id, templateName: tpl.name,
          provider: sess.provider, binding: (tpl.provider_config ?? {}) as Record<string, unknown>,
          action: "remint", expiresAt: proposedExpiry.toISOString(), trigger: action,
        });

        const remintMail = await sendAccessGrantedEmail(admin, {
          userId, templateName: tpl.name, provider: sess.provider,
          region: tpl.region, expiresAt: proposedExpiry.toISOString(), remint: true,
        });
        await logEvent(supabase, session_id, "notification.granted", userId, {
          channel: "email", outcome: remintMail.outcome, detail: remintMail.detail ?? null, trigger: action,
        });

        const { data: full } = await supabase.from("access_sessions").select("*").eq("id", session_id).maybeSingle();
        return jsonResponse({ session: full, remint: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Refresh failed";
        await logEvent(supabase, session_id, "credentials.refresh_failed", userId, { error: msg, trigger: action });
        await auditMint(admin, {
          sessionId: session_id, userId, templateId: sess.template_id, templateName: tpl.name,
          provider: sess.provider, binding: (tpl.provider_config ?? {}) as Record<string, unknown>,
          action: "remint", outcome: "failed", message: msg, trigger: action,
        });
        return errorResponse(msg, 502);
      }
    }

    // ------------------------------------------------------------------- end
    if (action === "end") {
      const session_id = String(body.session_id || "");
      if (!session_id) return errorResponse("session_id required", 400);
      const { data: sess } = await supabase.from("access_sessions").select("*").eq("id", session_id).maybeSingle() as { data: SessionRow | null };
      if (!sess) return errorResponse("Session not found", 404);
      let reason: "user_ended" | "admin_revoked" = "user_ended";
      if (sess.user_id !== userId) {
        const { data: isAdmin } = await supabase.rpc("is_platform_admin", { _user_id: userId });
        if (!isAdmin) return errorResponse("Forbidden", 403);
        reason = "admin_revoked";
      }

      const res = await revokeAccessSession(admin, sess, { reason, actorId: userId });
      await logEvent(supabase, session_id, "session.ended", userId, { reason });
      return jsonResponse({ success: true, revoke: res });
    }

    return errorResponse(`Unknown action: ${action}`, 400);
  } catch (err) {
    console.error("cloud-access-session error:", err);
    return errorResponse(err instanceof Error ? err.message : "Unknown error", 500);
  }
});
