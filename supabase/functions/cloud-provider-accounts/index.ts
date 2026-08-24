// Admin CRUD + connection testing for Resource Providers (cloud provider accounts).
// Credentials never leave the server: reads return a masked map of which keys are set.
import { corsHeadersFor, requireAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient, maskCredentials, testAccount, CREDENTIAL_FIELDS } from "../_shared/cloud-providers/accounts.ts";
import {
  azureRuntimeFromAccount, checkAzureSubnetReadiness, listAzureNetworks, listAzureGalleryImages,
  rotateVmAdminCredential, validateAzureCredentials, vmProvisioningGaps, dryRunAzureProvisioning,
} from "../_shared/cloud-providers/azure-runtime.ts";
import { verifyAzureSubscription } from "../_shared/azure-preflight.ts";
import { loadAzureNetworkDefaults, normalizeNetworkDefaults } from "../_shared/azure-network-settings.ts";
import { validateAzureNetwork } from "../_shared/cloud-providers/azure-network-validate.ts";
import { diffRecords, recordAudit } from "../_shared/admin-audit.ts";
import { preflightProvider } from "../_shared/provider-preflight.ts";


const PROVIDERS = ["aws", "azure", "gcp", "oci", "ibm", "alibaba", "digitalocean", "other"];

function publicRow(row: any) {
  const { credentials, ...rest } = row;
  let readiness: { ready: boolean; missing: { field: string; label: string }[] } | null = null;
  if (row.provider === "aws") {
    const creds = (credentials ?? {}) as Record<string, string>;
    const cfg = (row.config ?? {}) as Record<string, unknown>;
    const missing: { field: string; label: string }[] = [];
    if (!creds.access_key_id) missing.push({ field: "access_key_id", label: "AWS Access Key ID" });
    if (!creds.secret_access_key) missing.push({ field: "secret_access_key", label: "AWS Secret Access Key" });
    if (!cfg.default_role_arn) missing.push({ field: "default_role_arn", label: "Default Role ARN" });
    readiness = { ready: missing.length === 0, missing };
  }
  if (row.provider === "azure") {
    try {
      const runtime = azureRuntimeFromAccount({ ...row, credentials: credentials ?? {} });
      const missing = vmProvisioningGaps(runtime);
      readiness = { ready: missing.length === 0, missing };
    } catch (e) {
      readiness = {
        ready: false,
        missing: [{ field: "account", label: e instanceof Error ? e.message : "Account incomplete" }],
      };
    }
  }
  return { ...rest, credential_keys: maskCredentials(credentials), readiness };
}

function slugify(input: string) {
  return input.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 60);
}

const ACTIVE_VM_STATUSES = ["provisioning", "starting", "running", "idle", "stopped", "deallocated"];

interface DependencyReport {
  account_id: string;
  lab_templates: { id: string; name: string; status: string | null }[];
  access_templates: { id: string; name: string; status: string | null }[];
  active_vms: { id: string; status: string; region: string | null; user_id: string | null; created_at: string }[];
  active_sessions: { id: string; vm_id: string | null; status: string; user_id: string | null; started_at: string }[];
  counts: Record<string, number>;
  blocking: boolean;
  summary: string;
}

// deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
async function collectDependencies(admin: any, id: string): Promise<DependencyReport> {
  const [labs, access, vms] = await Promise.all([
    admin.from("lab_templates").select("id, name, status").eq("provider_account_id", id).order("name"),
    admin.from("access_templates").select("id, name, status").eq("provider_account_id", id).order("name"),
    admin.from("virtual_machines")
      .select("id, status, region, user_id, created_at")
      .eq("provider_account_id", id).in("status", ACTIVE_VM_STATUSES).order("created_at", { ascending: false }),
  ]);

  const activeVms = (vms.data ?? []) as DependencyReport["active_vms"];
  let sessions: DependencyReport["active_sessions"] = [];
  if (activeVms.length) {
    const { data } = await admin
      .from("sessions")
      .select("id, vm_id, status, user_id, started_at")
      .in("vm_id", activeVms.map((v) => v.id))
      .is("ended_at", null)
      .order("started_at", { ascending: false });
    sessions = (data ?? []) as DependencyReport["active_sessions"];
  }

  const labRows = (labs.data ?? []) as DependencyReport["lab_templates"];
  const accessRows = (access.data ?? []) as DependencyReport["access_templates"];
  const counts = {
    lab_templates: labRows.length,
    access_templates: accessRows.length,
    active_vms: activeVms.length,
    active_sessions: sessions.length,
  };
  const parts: string[] = [];
  if (counts.lab_templates) parts.push(`${counts.lab_templates} lab template(s)`);
  if (counts.access_templates) parts.push(`${counts.access_templates} access template(s)`);
  if (counts.active_vms) parts.push(`${counts.active_vms} active VM(s)`);
  if (counts.active_sessions) parts.push(`${counts.active_sessions} live session(s)`);

  return {
    account_id: id,
    lab_templates: labRows,
    access_templates: accessRows,
    active_vms: activeVms,
    active_sessions: sessions,
    counts,
    blocking: parts.length > 0,
    summary: parts.length
      ? `Still referenced by ${parts.join(", ")}.`
      : "No references remain; this account can be deleted.",
  };
}


Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const auth = await requireAdmin(req);
    if (auth instanceof Response) return auth;
    const { userId } = auth;
    const admin = serviceClient();

    let body: Record<string, any> = {};
    if (req.method !== "GET") {
      try { body = await req.json(); } catch { /* empty */ }
    }
    const action = String(body.action || (req.method === "GET" ? "list" : ""));

    if (action === "list") {
      const { data, error } = await admin
        .from("cloud_provider_accounts").select("*").order("provider").order("display_name");
      if (error) return errorResponse(error.message, 500);
      return jsonResponse({ accounts: (data ?? []).map(publicRow), credential_fields: CREDENTIAL_FIELDS });
    }

    if (action === "create" || action === "update") {
      const provider = String(body.provider || "");
      if (!PROVIDERS.includes(provider)) return errorResponse(`provider must be one of ${PROVIDERS.join("|")}`, 400);
      const display_name = String(body.display_name || "").trim();
      if (!display_name) return errorResponse("display_name is required", 400);

      const payload: Record<string, unknown> = {
        provider,
        display_name,
        slug: slugify(String(body.slug || display_name)) || crypto.randomUUID().slice(0, 8),
        description: body.description ? String(body.description) : null,
        status: body.status === "disabled" ? "disabled" : "active",
        is_default: Boolean(body.is_default),
        default_region: body.default_region ? String(body.default_region) : null,
        config: body.config && typeof body.config === "object" ? body.config : {},
      };

      // Only overwrite credentials when non-empty values are supplied.
      const incoming = (body.credentials && typeof body.credentials === "object") ? body.credentials : {};
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(incoming)) {
        if (typeof v === "string" && v.trim().length) cleaned[k] = v.trim();
      }

      if (action === "create") {
        payload.credentials = cleaned;
        payload.created_by = userId;
        if (payload.is_default) {
          await admin.from("cloud_provider_accounts").update({ is_default: false }).eq("provider", provider);
        }
        const { data, error } = await admin.from("cloud_provider_accounts").insert(payload).select().single();
        if (error) return errorResponse(error.message, 400);
        await recordAudit(admin, {
          actorId: userId, action: "provider.create", entityType: "cloud_provider_account",
          entityId: data.id, entityLabel: data.display_name,
          changes: diffRecords({}, { ...payload, credentials: undefined, credential_keys: Object.keys(cleaned) }),
          message: `Created ${provider} resource provider "${display_name}"`,
        });
        return jsonResponse({ account: publicRow(data) });
      }

      const id = String(body.id || "");
      if (!id) return errorResponse("id is required", 400);
      const { data: current } = await admin.from("cloud_provider_accounts").select("*").eq("id", id).maybeSingle();
      if (!current) return errorResponse("Account not found", 404);
      payload.credentials = { ...(current.credentials ?? {}), ...cleaned };
      if (Array.isArray(body.clear_credential_keys)) {
        for (const k of body.clear_credential_keys) delete (payload.credentials as Record<string, string>)[String(k)];
      }
      if (payload.is_default) {
        await admin.from("cloud_provider_accounts").update({ is_default: false }).eq("provider", provider).neq("id", id);
      }
      const { data, error } = await admin.from("cloud_provider_accounts").update(payload).eq("id", id).select().single();
      if (error) return errorResponse(error.message, 400);
      await recordAudit(admin, {
        actorId: userId, action: "provider.update", entityType: "cloud_provider_account",
        entityId: id, entityLabel: data.display_name,
        changes: {
          ...diffRecords(
            { ...current, credentials: undefined, config: undefined },
            { ...data, credentials: undefined, config: undefined },
          ),
          config: diffRecords(
            (current.config ?? {}) as Record<string, unknown>,
            (data.config ?? {}) as Record<string, unknown>,
          ),
          credentials_changed: Object.keys(cleaned),
          credentials_cleared: Array.isArray(body.clear_credential_keys) ? body.clear_credential_keys : [],
        },
        message: `Updated resource provider "${data.display_name}"`,
      });
      return jsonResponse({ account: publicRow(data) });
    }

    if (action === "list_subnets") {
      const id = String(body.id || "");
      if (!id) return errorResponse("id is required", 400);
      const { data: row } = await admin.from("cloud_provider_accounts").select("*").eq("id", id).maybeSingle();
      if (!row) return errorResponse("Account not found", 404);
      if (row.provider !== "azure") return errorResponse("Subnet discovery is only available for Azure accounts", 400);
      try {
        const runtime = azureRuntimeFromAccount(row as any);
        const networks = await listAzureNetworks(runtime);
        return jsonResponse(networks);
      } catch (e) {
        return errorResponse(e instanceof Error ? e.message : "Failed to list subnets", 400);
      }
    }

    if (action === "check_subnet_readiness") {
      const id = String(body.id || "");
      if (!id) return errorResponse("id is required", 400);
      const { data: row } = await admin.from("cloud_provider_accounts").select("*").eq("id", id).maybeSingle();
      if (!row) return errorResponse("Account not found", 404);
      if (row.provider !== "azure") return errorResponse("Subnet readiness is only available for Azure accounts", 400);
      try {
        const runtime = azureRuntimeFromAccount(row as any);
        const networkDefaults = await loadAzureNetworkDefaults(admin);
        const readiness = await checkAzureSubnetReadiness(runtime, networkDefaults);
        return jsonResponse({ readiness });
      } catch (e) {
        return errorResponse(e instanceof Error ? e.message : "Subnet readiness check failed", 400);
      }
    }

    // Live validation of the saved (or unsaved) Azure network settings: does the
    // resource group / VNet / subnet exist, and is the VNet in the lab region?
    if (action === "validate_network") {
      const id = String(body.id || "");
      let row: any = null;
      if (id) {
        const { data } = await admin.from("cloud_provider_accounts").select("*").eq("id", id).maybeSingle();
        row = data;
        if (!row) return errorResponse("Account not found", 404);
      } else {
        const { data } = await admin.from("cloud_provider_accounts")
          .select("*").eq("provider", "azure").eq("status", "active")
          .order("is_default", { ascending: false }).limit(1).maybeSingle();
        row = data;
        if (!row) return errorResponse("No active Azure resource provider is registered.", 400);
      }
      if (row.provider !== "azure") return errorResponse("Network validation is only available for Azure accounts", 400);
      try {
        const runtime = azureRuntimeFromAccount(row as any);
        const defaults = body.network
          ? normalizeNetworkDefaults(body.network)
          : await loadAzureNetworkDefaults(admin);
        const validation = await validateAzureNetwork(runtime, defaults, {
          region: body.region ? String(body.region) : undefined,
          subnetId: body.subnet_id !== undefined ? (body.subnet_id ? String(body.subnet_id) : null) : undefined,
        });
        await recordAudit(admin, {
          actorId: userId,
          action: "provider.validate_network",
          entityType: "cloud_provider_account",
          entityId: row.id,
          entityLabel: row.display_name,
          message: `Validated Azure network settings for "${row.display_name}"`,
          changes: { ok: validation.ok, issues: validation.issues.map((i) => i.code), region: validation.region },
        });
        return jsonResponse({ validation, account: { id: row.id, display_name: row.display_name } });
      } catch (e) {
        return errorResponse(e instanceof Error ? e.message : "Network validation failed", 400);
      }
    }

    // Subscription state probe: is the linked Azure subscription Enabled?
    if (action === "subscription_status") {
      const id = String(body.id || "");
      if (!id) return errorResponse("id is required", 400);
      const { data: row } = await admin.from("cloud_provider_accounts").select("*").eq("id", id).maybeSingle();
      if (!row) return errorResponse("Account not found", 404);
      if (row.provider !== "azure") return errorResponse("Subscription status is only available for Azure accounts", 400);
      try {
        const runtime = azureRuntimeFromAccount(row as any);
        const probe = await verifyAzureSubscription({
          tenantId: runtime.tenantId,
          clientId: runtime.clientId,
          clientSecret: runtime.clientSecret,
          subscriptionId: runtime.subscriptionId,
          accountName: runtime.displayName,
        });
        await admin.from("cloud_provider_accounts").update({
          last_test_status: probe.ok ? "ok" : "failed",
          last_test_message: probe.message.slice(0, 500),
          last_tested_at: new Date().toISOString(),
        }).eq("id", id);
        return jsonResponse({
          status: {
            ok: probe.ok,
            state: (probe.details as Record<string, unknown> | undefined)?.state ?? (probe.ok ? "Enabled" : null),
            subscriptionId: runtime.subscriptionId,
            displayName: (probe.details as Record<string, unknown> | undefined)?.display_name ?? null,
            code: probe.code ?? null,
            message: probe.message,
            setting: probe.setting ?? null,
            suggestion: probe.suggestion ?? null,
            checkedAt: new Date().toISOString(),
          },
        });
      } catch (e) {
        return errorResponse(e instanceof Error ? e.message : "Subscription status check failed", 400);
      }
    }

    // Dry-run provisioning: validates subscription, subnet plan, RBAC and
    // subnet NSG/route configuration without creating any Azure resource.
    if (action === "dry_run") {
      const id = String(body.id || "");
      if (!id) return errorResponse("id is required", 400);
      const { data: row } = await admin.from("cloud_provider_accounts").select("*").eq("id", id).maybeSingle();
      if (!row) return errorResponse("Account not found", 404);
      if (row.provider !== "azure") return errorResponse("Dry-run provisioning is only available for Azure accounts", 400);
      try {
        const runtime = azureRuntimeFromAccount(row as any);
        const networkDefaults = await loadAzureNetworkDefaults(admin);
        const report = await dryRunAzureProvisioning(admin, runtime, networkDefaults);
        for (const gap of vmProvisioningGaps(runtime)) {
          report.ok = false;
          report.blockers.push({
            field: gap.field,
            message: `${gap.label} is not configured on this account.`,
            suggestion: "Complete this field on the provider account below.",
          });
        }
        await recordAudit(admin, {
          actorId: userId, action: "provider.dry_run", entityType: "cloud_provider_account",
          entityId: id, entityLabel: row.display_name,
          outcome: report.ok ? "success" : "failed", message: report.summary.slice(0, 500),
          changes: { subnet_id: report.subnet?.subnetId ?? null, blockers: report.blockers },
        });
        return jsonResponse({ report });
      } catch (e) {
        return errorResponse(e instanceof Error ? e.message : "Dry run failed", 400);
      }
    }


    if (action === "list_gallery_images") {

      const id = String(body.id || "");
      if (!id) return errorResponse("id is required", 400);
      const { data: row } = await admin.from("cloud_provider_accounts").select("*").eq("id", id).maybeSingle();
      if (!row) return errorResponse("Account not found", 404);
      if (row.provider !== "azure") {
        return errorResponse("Compute Image Gallery is only available for Azure accounts", 400);
      }
      try {
        const runtime = azureRuntimeFromAccount(row as any);
        return jsonResponse(await listAzureGalleryImages(runtime));
      } catch (e) {
        return errorResponse(e instanceof Error ? e.message : "Failed to list gallery images", 400);
      }
    }

    // Dependency inspection: what still references this provider account?
    if (action === "dependencies") {
      const id = String(body.id || "");
      if (!id) return errorResponse("id is required", 400);
      const deps = await collectDependencies(admin, id);
      return jsonResponse({ dependencies: deps });
    }

    // Reassign or detach lab / access templates from this provider account.
    if (action === "reassign_templates") {
      const id = String(body.id || "");
      if (!id) return errorResponse("id is required", 400);
      const targetRaw = body.target_account_id;
      const target = targetRaw ? String(targetRaw) : null; // null = detach
      const scope = String(body.scope || "all"); // all | lab | access
      const ids: string[] | null = Array.isArray(body.template_ids) && body.template_ids.length
        ? body.template_ids.map((t: unknown) => String(t))
        : null;

      const { data: source } = await admin
        .from("cloud_provider_accounts").select("id, display_name, provider").eq("id", id).maybeSingle();
      if (!source) return errorResponse("Account not found", 404);

      let targetRow: { id: string; display_name: string; provider: string } | null = null;
      if (target) {
        const { data: t } = await admin
          .from("cloud_provider_accounts").select("id, display_name, provider").eq("id", target).maybeSingle();
        if (!t) return errorResponse("Target account not found", 404);
        if (t.provider !== source.provider) {
          return errorResponse("The target account must use the same cloud provider.", 400);
        }
        if (t.id === source.id) return errorResponse("Pick a different target account.", 400);
        targetRow = t;
      }

      const moved: Record<string, number> = {};
      for (const table of ["lab_templates", "access_templates"]) {
        if (scope === "lab" && table !== "lab_templates") continue;
        if (scope === "access" && table !== "access_templates") continue;
        let q = admin.from(table).update({ provider_account_id: target }).eq("provider_account_id", id);
        if (ids) q = q.in("id", ids);
        const { data, error } = await q.select("id");
        if (error) return errorResponse(error.message, 400);
        moved[table] = (data ?? []).length;
      }

      await recordAudit(admin, {
        actorId: userId,
        action: target ? "provider.reassign_templates" : "provider.detach_templates",
        entityType: "cloud_provider_account",
        entityId: id, entityLabel: source.display_name,
        changes: { target_account_id: target, target_label: targetRow?.display_name ?? null, scope, moved, template_ids: ids },
        message: target
          ? `Reassigned templates from "${source.display_name}" to "${targetRow?.display_name}"`
          : `Detached templates from "${source.display_name}"`,
      });

      return jsonResponse({ success: true, moved, dependencies: await collectDependencies(admin, id) });
    }

    if (action === "delete") {
      const id = String(body.id || "");
      if (!id) return errorResponse("id is required", 400);
      const { data: doomed } = await admin
        .from("cloud_provider_accounts").select("display_name, provider").eq("id", id).maybeSingle();

      const deps = await collectDependencies(admin, id);
      if (deps.blocking) {
        await recordAudit(admin, {
          actorId: userId, action: "provider.delete_blocked", entityType: "cloud_provider_account",
          entityId: id, entityLabel: doomed?.display_name ?? id, outcome: "blocked",
          changes: {
            lab_templates: deps.lab_templates,
            access_templates: deps.access_templates,
            active_vms: deps.active_vms,
            active_sessions: deps.active_sessions,
            counts: deps.counts,
          },
          message: `Delete blocked: ${deps.summary}`,
        });
        return new Response(
          JSON.stringify({ error: `Cannot delete this provider. ${deps.summary}`, dependencies: deps }),
          { status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      await admin.from("virtual_machines").update({ provider_account_id: null }).eq("provider_account_id", id);
      const { error } = await admin.from("cloud_provider_accounts").delete().eq("id", id);

      if (error) return errorResponse(error.message, 400);
      await recordAudit(admin, {
        actorId: userId, action: "provider.delete", entityType: "cloud_provider_account",
        entityId: id, entityLabel: doomed?.display_name ?? id,
        message: `Deleted resource provider "${doomed?.display_name ?? id}"`,
      });
      return jsonResponse({ success: true });
    }


    if (action === "test") {
      const id = body.id ? String(body.id) : null;
      let provider = String(body.provider || "");
      let config = (body.config && typeof body.config === "object") ? body.config : {};
      let credentials: Record<string, string> = {};

      if (id) {
        const { data: row } = await admin.from("cloud_provider_accounts").select("*").eq("id", id).maybeSingle();
        if (!row) return errorResponse("Account not found", 404);
        provider = row.provider;
        config = { ...(row.config ?? {}), ...config };
        credentials = { ...(row.credentials ?? {}) };
      }
      if (body.credentials && typeof body.credentials === "object") {
        for (const [k, v] of Object.entries(body.credentials)) {
          if (typeof v === "string" && v.trim().length) credentials[k] = v.trim();
        }
      }
      if (!PROVIDERS.includes(provider)) return errorResponse("provider is required", 400);

      const result = await testAccount({ provider, config, credentials });
      if (id) {
        await admin.from("cloud_provider_accounts").update({
          last_test_status: result.ok ? "ok" : "failed",
          last_test_message: result.message.slice(0, 500),
          last_tested_at: new Date().toISOString(),
        }).eq("id", id);
      }
      await recordAudit(admin, {
        actorId: userId, action: "provider.test", entityType: "cloud_provider_account",
        entityId: id, entityLabel: String(body.display_name ?? id ?? provider),
        outcome: result.ok ? "success" : "failed", message: result.message.slice(0, 500),
      });
      return jsonResponse({ result });
    }

    // Admin credential validation screen: field-level preflight for every
    // provider, plus a live connection test — shown before users try to connect.
    if (action === "preflight") {
      const id = String(body.id || "");
      if (!id) return errorResponse("id is required", 400);
      const { data: row } = await admin.from("cloud_provider_accounts").select("*").eq("id", id).maybeSingle();
      if (!row) return errorResponse("Account not found", 404);

      const preflight = await preflightProvider(admin, row.provider, id);
      let test: { ok: boolean; message: string; details?: Record<string, unknown> } | null = null;
      if (preflight.ok && body.run_test !== false) {
        test = await testAccount({
          provider: row.provider,
          config: (row.config ?? {}) as Record<string, unknown>,
          credentials: (row.credentials ?? {}) as Record<string, string>,
        });
        await admin.from("cloud_provider_accounts").update({
          last_test_status: test.ok ? "ok" : "failed",
          last_test_message: test.message.slice(0, 500),
          last_tested_at: new Date().toISOString(),
        }).eq("id", id);
      }

      await recordAudit(admin, {
        actorId: userId, action: "provider.preflight", entityType: "cloud_provider_account",
        entityId: id, entityLabel: row.display_name,
        outcome: preflight.ok && (test?.ok ?? true) ? "success" : "failed",
        changes: { missing_fields: preflight.missing_fields, provider: row.provider },
        message: (test?.message ?? preflight.message).slice(0, 500),
      });

      return jsonResponse({ preflight, test });
    }

    if (action === "validate_credentials" || action === "rotate_credential") {
      const id = String(body.id || "");
      if (!id) return errorResponse("id is required", 400);
      const { data: row } = await admin.from("cloud_provider_accounts").select("*").eq("id", id).maybeSingle();
      if (!row) return errorResponse("Account not found", 404);
      if (row.provider !== "azure") {
        // Non-Azure providers validate through the generic preflight + live test.
        if (action === "rotate_credential") {
          return errorResponse("Credential rotation is currently available for Azure accounts only", 400);
        }
        const preflight = await preflightProvider(admin, row.provider, id);
        const test = preflight.ok
          ? await testAccount({
            provider: row.provider,
            config: (row.config ?? {}) as Record<string, unknown>,
            credentials: (row.credentials ?? {}) as Record<string, string>,
          })
          : { ok: false, message: `${preflight.message} ${preflight.suggestion}`.trim() };
        await admin.from("cloud_provider_accounts").update({
          last_test_status: test.ok ? "ok" : "failed",
          last_test_message: test.message.slice(0, 500),
          last_tested_at: new Date().toISOString(),
        }).eq("id", id);
        return jsonResponse({
          validation: {
            ok: test.ok,
            authMode: row.provider,
            issues: test.ok ? [] : [{ field: preflight.missing_fields[0] ?? "credentials", message: test.message }],
          },
          preflight,
        });
      }


      try {
        const runtime = azureRuntimeFromAccount(row as any);

        if (action === "validate_credentials") {
          const validation = await validateAzureCredentials(runtime);
          await admin.from("cloud_provider_accounts").update({
            last_test_status: validation.ok ? "ok" : "failed",
            last_test_message: validation.ok
              ? "Credentials validated"
              : validation.issues.map((i) => i.message).join(" ").slice(0, 500),
            last_tested_at: new Date().toISOString(),
          }).eq("id", id);
          await recordAudit(admin, {
            actorId: userId, action: "provider.validate_credentials", entityType: "cloud_provider_account",
            entityId: id, entityLabel: row.display_name,
            outcome: validation.ok ? "success" : "failed",
            changes: { auth_mode: validation.authMode, issues: validation.issues },
            message: validation.ok ? "Credentials valid" : validation.issues.map((i) => i.message).join(" | "),
          });
          return jsonResponse({ validation });
        }

        const rotation = await rotateVmAdminCredential(admin, runtime, Number(body.expires_in_days) || 90);
        await recordAudit(admin, {
          actorId: userId, action: "provider.rotate_credential", entityType: "cloud_provider_account",
          entityId: id, entityLabel: row.display_name,
          changes: { mode: rotation.mode, expires_at: rotation.expiresAt },
          message: `Rotated the VM admin credential (${rotation.mode})`,
        });
        return jsonResponse({ rotation });
      } catch (e) {
        const message = e instanceof Error ? e.message : "Credential operation failed";
        await recordAudit(admin, {
          actorId: userId, action: `provider.${action}`, entityType: "cloud_provider_account",
          entityId: id, entityLabel: row.display_name, outcome: "failed", message,
        });
        return errorResponse(message, 400);
      }
    }

    return errorResponse(`Unknown action: ${action}`, 400);
  } catch (e) {
    console.error("cloud-provider-accounts error:", e);
    return errorResponse(e instanceof Error ? e.message : "Unknown error", 500);
  }
});
