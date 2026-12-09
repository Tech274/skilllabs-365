// Phase 5 — shared VM lab binding readiness evaluation.
//
// Both the admin/learner readiness endpoint and `provision-lab` need the same
// verdict: can this VM lab template actually provision right now? Keeping the
// evaluation in one module means a launch can never disagree with the checklist
// the admin sees in Lab Management → Provider Binding.
import { preflightProvider } from "./provider-preflight.ts";
import {
  mergeVmBindingConfig,
  validateVmBinding,
  type VmBindingIssue,
  type VmBindingProvider,
} from "./vm-binding.ts";

export const VM_BINDING_PROVIDERS: VmBindingProvider[] = ["azure", "aws", "gcp"];

// deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
export type Admin = any;

export interface VmBindingReadiness {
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

export async function evaluateVmBindingReadiness(
  admin: Admin,
  labTemplateId: string,
): Promise<VmBindingReadiness | null> {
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

  if (!VM_BINDING_PROVIDERS.includes(provider)) {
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
  if (VM_BINDING_PROVIDERS.includes(provider)) {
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

/** Persist the freshly computed verdict so admin lists render without re-validating. */
export async function persistVmBindingVerdict(admin: Admin, result: VmBindingReadiness) {
  if (!result.binding_id) return;
  await admin.from("lab_template_bindings").update({
    status: result.ready ? "ready" : "blocked",
    blockers: result.blockers,
    warnings: result.warnings,
    last_checked_at: new Date().toISOString(),
  }).eq("id", result.binding_id);
}

/**
 * Launch gate used by `provision-lab`.
 *
 * Backwards compatible on purpose: templates that never got a binding row keep
 * launching through the legacy provider preflight path. Once an admin creates a
 * binding, that binding becomes the contract and a blocked binding stops the
 * launch with a structured checklist instead of a raw cloud error.
 */
export async function vmBindingLaunchGate(
  admin: Admin,
  labTemplateId: string,
): Promise<{ blocked: boolean; readiness: VmBindingReadiness | null }> {
  const readiness = await evaluateVmBindingReadiness(admin, labTemplateId).catch(() => null);
  if (!readiness) return { blocked: false, readiness: null };
  await persistVmBindingVerdict(admin, readiness).catch(() => {});
  if (!readiness.binding_id) return { blocked: false, readiness };
  return { blocked: !readiness.ready, readiness };
}
