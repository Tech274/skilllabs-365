// VM lab template binding readiness.
//
// Phase 3 of the VM binding model: one endpoint that evaluates whether a VM lab
// template can actually provision (provider account + network + image +
// credentials + gateway), lets admins persist a binding, and returns structured
// blockers so the UI can render a checklist instead of leaking raw cloud errors.
import { corsHeadersFor, requireUser, requireAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import { recordAudit } from "../_shared/admin-audit.ts";
import { type VmBindingProvider } from "../_shared/vm-binding.ts";
import {
  evaluateVmBindingReadiness as evaluate,
  persistVmBindingVerdict as persistVerdict,
  VM_BINDING_PROVIDERS as PROVIDERS,
} from "../_shared/vm-binding-readiness.ts";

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

    // evaluate / recheck — admins, instructors and entitled students.
    // `recheck` is the explicit admin re-run: same verdict, but audited.
    const auth = await requireUser(req);
    if (auth instanceof Response) return auth;

    const labTemplateId = String(body.lab_template_id || "");
    if (!labTemplateId) return errorResponse("lab_template_id is required", 400);

    const { data: isAdmin } = await admin.rpc("is_platform_admin", { _user_id: auth.userId });
    if (!auth.isServiceRole && isAdmin !== true) {
      if (action === "recheck") return errorResponse("Forbidden: admin only", 403);
      const { data: allowed } = await admin.rpc("user_can_access_lab_template", {
        _user_id: auth.userId,
        _lab_template_id: labTemplateId,
      });
      if (allowed !== true) return errorResponse("Forbidden: not assigned to this lab", 403);
    }

    const result = await evaluate(admin, labTemplateId);
    if (!result) return errorResponse("Lab template not found", 404);
    await persistVerdict(admin, result);

    if (action === "recheck") {
      await recordAudit(admin, {
        actorId: auth.userId,
        actorEmail: auth.email,
        actorType: "user",
        action: "vm_lab.readiness_rechecked",
        entityType: "lab_template_binding",
        entityId: result.binding_id ?? labTemplateId,
        entityLabel: result.lab_template_name,
        outcome: result.ready ? "success" : "blocked",
        changes: {
          provider: result.provider,
          ready: result.ready,
          blockers: result.blockers.map((b) => b.field),
          warnings: result.warnings.map((w) => w.field),
        },
        message: result.ready
          ? "Readiness re-check passed — this VM lab can launch."
          : `Readiness re-check still blocked: ${result.blockers.map((b) => b.field).join(", ")}`,
      }).catch((e) => console.error("recheck audit failed:", e));
    }

    return jsonResponse(result);
  } catch (e) {
    console.error("vm-template-readiness error:", e);
    return errorResponse(e instanceof Error ? e.message : "Readiness check failed", 500);
  }
});
