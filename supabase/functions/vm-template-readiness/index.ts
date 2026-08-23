// VM lab template binding readiness.
//
// Phase 3 of the VM binding model: one endpoint that evaluates whether a VM lab
// template can actually provision (provider account + network + image +
// credentials + gateway), lets admins persist a binding, and returns structured
// blockers so the UI can render a checklist instead of leaking raw cloud errors.
import { corsHeadersFor, requireUser, requireAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import { preflightProvider } from "../_shared/provider-preflight.ts";
import { recordAudit } from "../_shared/admin-audit.ts";
import {
  mergeVmBindingConfig,
  validateVmBinding,
  type VmBindingIssue,
  type VmBindingProvider,
} from "../_shared/vm-binding.ts";

const PROVIDERS: VmBindingProvider[] = ["azure", "aws", "gcp"];

// deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
type Admin = any;

interface EvaluateResult {
  ready: boolean;
  lab_template_id: string;
  lab_template_name: string | null;
  provider: string;
  binding_id: string | null;
  binding_status: string;
  provider_account_id: string | null;
  provider_account_linked: boolean;
  blockers: VmBindingIssue[];
  warnings: VmBindingIssue[];
  effective_config: Record<string, unknown>;
  last_checked_at: string | null;
}

async function evaluate(admin: Admin, labTemplateId: string): Promise<EvaluateResult | null> {
  const { data: tpl } = await admin
    .from("lab_templates")
    .select("id, name, provider, provider_account_id, status")
    .eq("id", labTemplateId).maybeSingle();
  if (!tpl) return null;

  const { data: binding } = await admin
    .from("lab_template_bindings")
    .select("*")
    .eq("lab_template_id", labTemplateId)
    .neq("status", "archived")
    .order("updated_at", { ascending: false })
    .limit(1).maybeSingle();

  const provider = String(binding?.provider ?? tpl.provider) as VmBindingProvider;
  const accountId = (binding?.provider_account_id ?? tpl.provider_account_id ?? null) as string | null;

  let accountConfig: Record<string, unknown> | null = null;
  if (accountId) {
    const { data: acct } = await admin
      .from("cloud_provider_accounts").select("config, status").eq("id", accountId).maybeSingle();
    if (acct) accountConfig = (acct.config ?? {}) as Record<string, unknown>;
  }

  const blockers: VmBindingIssue[] = [];
  const warnings: VmBindingIssue[] = [];

  if (!PROVIDERS.includes(provider)) {
    blockers.push({ field: "provider", message: `Provider "${provider}" is not supported for VM labs yet.` });
  }
  if (!binding) {
    blockers.push({
      field: "binding",
      message: "No provider binding exists for this lab template. Create one under Lab Management → Provider Binding.",
    });
  }
  if (!accountId) {
    blockers.push({
      field: "provider_account",
      message: "No resource provider account is linked. An administrator must link one under Admin → Resource Providers.",
    });
  } else {
    const pre = await preflightProvider(admin, provider, accountId);
    if (!pre.ok) {
      for (const field of pre.missing_fields) {
        blockers.push({ field, message: `${pre.message} ${pre.suggestion}`.trim() });
      }
    }
  }

  const config = (binding?.config ?? {}) as Record<string, unknown>;
  if (PROVIDERS.includes(provider)) {
    const check = validateVmBinding(provider, config, accountConfig);
    blockers.push(...check.blockers);
    warnings.push(...check.warnings);
  }

  return {
    ready: blockers.length === 0,
    lab_template_id: labTemplateId,
    lab_template_name: tpl.name ?? null,
    provider,
    binding_id: binding?.id ?? null,
    binding_status: blockers.length === 0 ? "ready" : "blocked",
    provider_account_id: accountId,
    provider_account_linked: Boolean(accountId),
    blockers,
    warnings,
    effective_config: mergeVmBindingConfig(config, accountConfig),
    last_checked_at: binding?.last_checked_at ?? null,
  };
}

/** Persist the freshly computed verdict so admin lists can render without re-validating. */
async function persistVerdict(admin: Admin, result: EvaluateResult) {
  if (!result.binding_id) return;
  await admin.from("lab_template_bindings").update({
    status: result.ready ? "ready" : "blocked",
    blockers: result.blockers,
    warnings: result.warnings,
    last_checked_at: new Date().toISOString(),
  }).eq("id", result.binding_id);
}

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });

  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "evaluate");
    const admin = serviceClient();

    if (action === "list") {
      const auth = await requireAdmin(req);
      if (auth instanceof Response) return auth;
      const { data, error } = await admin
        .from("lab_template_bindings")
        .select("*, lab_templates(name, provider, status)")
        .neq("status", "archived")
        .order("updated_at", { ascending: false });
      if (error) return errorResponse(error.message, 500);
      return jsonResponse({ bindings: data ?? [] });
    }

    if (action === "save") {
      const auth = await requireAdmin(req);
      if (auth instanceof Response) return auth;

      const labTemplateId = String(body.lab_template_id || "");
      const provider = String(body.provider || "") as VmBindingProvider;
      if (!labTemplateId) return errorResponse("lab_template_id is required", 400);
      if (!PROVIDERS.includes(provider)) return errorResponse("provider must be azure, aws or gcp", 400);
      const config = (body.config ?? {}) as Record<string, unknown>;
      if (typeof config !== "object" || Array.isArray(config)) {
        return errorResponse("config must be an object", 400);
      }
      const accountId = body.provider_account_id ? String(body.provider_account_id) : null;

      const { data: existing } = await admin
        .from("lab_template_bindings").select("id, config")
        .eq("lab_template_id", labTemplateId).eq("provider", provider)
        .neq("status", "archived").maybeSingle();

      const row = {
        lab_template_id: labTemplateId,
        provider,
        provider_account_id: accountId,
        config,
        status: "draft",
        updated_by: auth.userId,
      };

      if (existing) {
        const { error } = await admin.from("lab_template_bindings").update(row).eq("id", existing.id);
        if (error) return errorResponse(error.message, 500);
      } else {
        const { error } = await admin.from("lab_template_bindings")
          .insert({ ...row, created_by: auth.userId });
        if (error) return errorResponse(error.message, 500);
      }

      const result = await evaluate(admin, labTemplateId);
      if (!result) return errorResponse("Lab template not found", 404);
      await persistVerdict(admin, result);

      await recordAudit(admin, {
        actorId: auth.userId,
        actorEmail: auth.email,
        actorType: "user",
        action: existing ? "lab_binding.updated" : "lab_binding.created",
        entityType: "lab_template_binding",
        entityId: result.binding_id ?? labTemplateId,
        entityLabel: result.lab_template_name,
        outcome: result.ready ? "success" : "blocked",
        changes: {
          provider,
          provider_account_id: accountId,
          config_keys: Object.keys(config).sort(),
          blockers: result.blockers.map((b) => b.field),
          warnings: result.warnings.map((w) => w.field),
        },
        message: result.ready
          ? "Binding saved and validated as ready."
          : `Binding saved but blocked: ${result.blockers.map((b) => b.field).join(", ")}`,
      });

      return jsonResponse(result);
    }

    // evaluate — admins, instructors and entitled students.
    const auth = await requireUser(req);
    if (auth instanceof Response) return auth;

    const labTemplateId = String(body.lab_template_id || "");
    if (!labTemplateId) return errorResponse("lab_template_id is required", 400);

    if (!auth.isServiceRole) {
      const { data: allowed } = await admin.rpc("user_can_access_lab_template", {
        _user_id: auth.userId,
        _lab_template_id: labTemplateId,
      });
      if (allowed !== true) {
        const { data: isAdmin } = await admin.rpc("is_platform_admin", { _user_id: auth.userId });
        if (isAdmin !== true) return errorResponse("Forbidden: not assigned to this lab", 403);
      }
    }

    const result = await evaluate(admin, labTemplateId);
    if (!result) return errorResponse("Lab template not found", 404);
    await persistVerdict(admin, result);
    return jsonResponse(result);
  } catch (e) {
    console.error("vm-template-readiness error:", e);
    return errorResponse(e instanceof Error ? e.message : "Readiness check failed", 500);
  }
});
