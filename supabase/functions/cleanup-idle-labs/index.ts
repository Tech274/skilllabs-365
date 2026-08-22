import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { corsHeadersFor, corsHeaders, requireAdmin, requireUser, requireOwnerOrAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { correlationIdFrom, ProvisioningTimeline } from "../_shared/provisioning-audit.ts";
import { recordAudit } from "../_shared/admin-audit.ts";
import { claimIdempotency, completeIdempotency, idempotencyKeyFrom, releaseIdempotency } from "../_shared/idempotency.ts";
import { resolveAzureRuntime } from "../_shared/cloud-providers/azure-runtime.ts";
import {
  normalizeAwsRegion, resolveAwsRuntime, describeInstance, startInstance, stopInstance, terminateInstance, type AwsRuntime,
} from "../_shared/cloud-providers/aws-runtime.ts";
import { revokeAccessSession, type AccessSessionRow, type RevokeReason } from "../_shared/cloud-access-revoke.ts";

/**
 * Revoke any live cloud access credentials a learner holds for a provider.
 * Used when their lab VM stops so console/CLI access cannot outlive the lab.
 */
async function revokeCloudAccessForUser(
  // deno-lint-ignore no-explicit-any -- service client, untyped in the edge runtime
  supabase: any,
  userId: string | null | undefined,
  provider: string | null | undefined,
  reason: RevokeReason,
): Promise<number> {
  if (!userId) return 0;
  try {
    let q = supabase
      .from("access_sessions")
      .select("id,user_id,template_id,provider,status,expires_at,provider_session_ref,scope")
      .eq("user_id", userId)
      .in("status", ["created", "active"]);
    if (provider) q = q.eq("provider", provider);
    const { data } = await q;
    let count = 0;
    for (const row of (data ?? []) as AccessSessionRow[]) {
      const res = await revokeAccessSession(supabase, row, { reason, actorType: "system" });
      if (res.ok) count++;
    }
    return count;
  } catch (e) {
    console.error("revokeCloudAccessForUser failed:", e);
    return 0;
  }
}


/**
 * Azure credentials always come from the Resource Providers registry — one VM
 * may belong to a different subscription than the next, so contexts are
 * resolved (and cached) per provider account for the lifetime of a request.
 */
interface AzureCtx { token: string; subscriptionId: string; resourceGroup: string }

function makeAzureResolver(
  // deno-lint-ignore no-explicit-any -- service client, untyped in the edge runtime
  supabase: any,
) {
  const cache = new Map<string, Promise<AzureCtx>>();
  return (accountId?: string | null): Promise<AzureCtx> => {
    const key = accountId ?? "__default__";
    let entry = cache.get(key);
    if (!entry) {
      entry = (async () => {
        const rt = await resolveAzureRuntime(supabase, accountId ?? null);
        const token = await getAzureToken(rt.tenantId, rt.clientId, rt.clientSecret);
        return { token, subscriptionId: rt.subscriptionId, resourceGroup: rt.resourceGroup };
      })();
      cache.set(key, entry);
    }
    return entry;
  };
}

const SOURCE = "cleanup-idle-labs";

const IDLE_TIMEOUT_MINUTES = 15;
const STUCK_PROVISIONING_MINUTES = 10;

/** Get Azure access token */
async function getAzureToken(tenantId: string, clientId: string, clientSecret: string): Promise<string> {
  const res = await fetch(
    `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: "https://management.azure.com/.default",
      }),
    }
  );
  if (!res.ok) throw new Error(`Azure auth failed: ${await res.text()}`);
  return (await res.json()).access_token;
}

type AzureOpResult = { ok: boolean; alreadyGone?: boolean; error?: string };

/** Deallocate an Azure VM */
async function deallocateAzureVM(
  token: string,
  subscriptionId: string,
  resourceGroup: string,
  vmName: string
): Promise<AzureOpResult> {
  const apiVersion = "2024-03-01";
  const res = await fetch(
    `https://management.azure.com/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Compute/virtualMachines/${vmName}/deallocate?api-version=${apiVersion}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    }
  );
  if (res.ok) return { ok: true };
  const body = await res.text();
  // The VM (or its resource group) is already gone — nothing left to stop.
  if (res.status === 404 || /ResourceNotFound|ResourceGroupNotFound/i.test(body)) {
    console.warn(`VM ${vmName} not found on Azure — treating as already stopped`);
    return { ok: true, alreadyGone: true };
  }
  console.error(`Failed to deallocate VM ${vmName}: ${body}`);
  return { ok: false, error: `[${res.status}] ${body}` };
}

/** Start (power on) a deallocated Azure VM */
async function startAzureVM(
  token: string,
  subscriptionId: string,
  resourceGroup: string,
  vmName: string
): Promise<AzureOpResult> {
  const apiVersion = "2024-03-01";
  const res = await fetch(
    `https://management.azure.com/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Compute/virtualMachines/${vmName}/start?api-version=${apiVersion}`,
    { method: "POST", headers: { Authorization: `Bearer ${token}` } }
  );
  if (res.ok) return { ok: true };
  const body = await res.text();
  if (res.status === 404 || /ResourceNotFound|ResourceGroupNotFound/i.test(body)) {
    return { ok: false, alreadyGone: true, error: "VM no longer exists in Azure" };
  }
  console.error(`Failed to start VM ${vmName}: ${body}`);
  return { ok: false, error: `[${res.status}] ${body}` };
}

/** Delete Azure VM and its resources */
async function deleteAzureVM(
  token: string,
  subscriptionId: string,
  resourceGroup: string,
  vmName: string
): Promise<AzureOpResult> {
  const apiVersion = "2024-03-01";
  // Delete VM (NIC and disk have deleteOption: Delete so they'll be cleaned up)
  const res = await fetch(
    `https://management.azure.com/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Compute/virtualMachines/${vmName}?api-version=${apiVersion}&forceDeletion=true`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    }
  );
  if (res.ok || res.status === 204 || res.status === 202) return { ok: true };
  const body = await res.text();
  // Already deleted (or was never created) — the DB record can be terminated.
  if (res.status === 404 || /ResourceNotFound|ResourceGroupNotFound/i.test(body)) {
    console.warn(`VM ${vmName} not found on Azure — treating as already deleted`);
    return { ok: true, alreadyGone: true };
  }
  console.error(`Failed to delete VM ${vmName}: ${body}`);
  return { ok: false, error: `[${res.status}] ${body}` };
}


/** Extract VM name from azure_vm_id (could be full resource path or just name) */
function extractVmName(azureVmId: string): string {
  if (azureVmId.includes("/")) {
    const parts = azureVmId.split("/");
    return parts[parts.length - 1];
  }
  return azureVmId;
}

Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    // Parse optional body for manual trigger (before auth so we can branch on action)
    let action = "auto-cleanup";
    let targetVmId: string | null = null;
    let rawBody: Record<string, unknown> = {};
    try {
      rawBody = await req.json();
      action = (rawBody.action as string) || action;
      targetVmId = (rawBody.vm_id as string) || null;
    } catch { /* no body = scheduled run */ }
    const correlationId = correlationIdFrom(req);

    // Owner-scoped actions (cancel / stop / delete a specific VM) only need a
    // signed-in user — ownership is verified against the VM row below.
    // Everything else (bulk cleanup, purge, guacamole reset) stays admin only.
    const OWNER_SCOPED = new Set(["cancel-provisioning", "stop-vm", "start-vm", "delete-vm"]);
    const auth = OWNER_SCOPED.has(action) && targetVmId
      ? await requireUser(req)
      : await requireAdmin(req);
    if (auth instanceof Response) return auth;

    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;

    const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const azureFor = makeAzureResolver(supabase);

    // --- Provider-agnostic lifecycle helpers --------------------------------
    // A VM row carries the cloud it lives on; AWS instances are stopped and
    // terminated through EC2, Azure VMs through ARM. Everything below calls
    // these helpers so both providers get cleaned up by the same rules.
    const awsCache = new Map<string, Promise<AwsRuntime>>();
    const awsFor = (accountId?: string | null): Promise<AwsRuntime> => {
      const key = accountId ?? "__default__";
      let entry = awsCache.get(key);
      if (!entry) {
        entry = resolveAwsRuntime(supabase, accountId ?? null);
        awsCache.set(key, entry);
      }
      return entry;
    };
    interface CloudVmRow {
      provider?: string | null;
      azure_vm_id?: string | null;
      provider_account_id?: string | null;
      region?: string | null;
    }
    const cloudResourceName = (vm: CloudVmRow): string | null =>
      vm.azure_vm_id ? (vm.provider === "aws" ? vm.azure_vm_id : extractVmName(vm.azure_vm_id)) : null;

    const stopCloudVm = async (vm: CloudVmRow): Promise<AzureOpResult> => {
      if (!vm.azure_vm_id) return { ok: true, alreadyGone: true };
      if (vm.provider === "aws") {
        const rt = await awsFor(vm.provider_account_id);
        const res = await stopInstance(rt, vm.azure_vm_id, normalizeAwsRegion(vm.region) || rt.region);
        return res.ok ? { ok: true, alreadyGone: res.missing } : { ok: false, error: res.error };
      }
      const az = await azureFor(vm.provider_account_id);
      return await deallocateAzureVM(az.token, az.subscriptionId, az.resourceGroup, extractVmName(vm.azure_vm_id));
    };

    const startCloudVm = async (vm: CloudVmRow): Promise<AzureOpResult> => {
      if (!vm.azure_vm_id) return { ok: false, alreadyGone: true, error: "No cloud resource attached to this VM" };
      if (vm.provider === "aws") {
        const rt = await awsFor(vm.provider_account_id);
        const res = await startInstance(rt, vm.azure_vm_id, normalizeAwsRegion(vm.region) || rt.region);
        return res.ok ? { ok: true } : { ok: false, error: res.error };
      }
      const az = await azureFor(vm.provider_account_id);
      return await startAzureVM(az.token, az.subscriptionId, az.resourceGroup, extractVmName(vm.azure_vm_id));
    };

    const deleteCloudVm = async (vm: CloudVmRow): Promise<AzureOpResult> => {
      if (!vm.azure_vm_id) return { ok: true, alreadyGone: true };
      if (vm.provider === "aws") {
        const rt = await awsFor(vm.provider_account_id);
        const res = await terminateInstance(rt, vm.azure_vm_id, normalizeAwsRegion(vm.region) || rt.region);
        return res.ok ? { ok: true, alreadyGone: res.missing } : { ok: false, error: res.error };
      }
      const az = await azureFor(vm.provider_account_id);
      return await deleteAzureVM(az.token, az.subscriptionId, az.resourceGroup, extractVmName(vm.azure_vm_id));
    };


    // Student-owned cancellation of a provisioning / running VM
    if (action === "cancel-provisioning") {
      if (!targetVmId) return errorResponse("vm_id required", 400);

      const { data: vm } = await supabase
        .from("virtual_machines")
        .select("id, azure_vm_id, status, user_id, lab_template_id, provider_account_id")
        .eq("id", targetVmId)
        .maybeSingle();
      if (!vm) return errorResponse("VM not found", 404);

      const forbidden = await requireOwnerOrAdmin(auth, vm.user_id);
      if (forbidden) return forbidden;

      const timeline = new ProvisioningTimeline(supabase, {
        correlationId,
        userId: vm.user_id,
        vmId: vm.id,
        labTemplateId: vm.lab_template_id,
      });

      // Terminal already -> nothing to do. Cancelling twice must be a no-op,
      // never a second Azure delete call.
      if (vm.status === "terminated" || vm.status === "failed") {
        await timeline.skipped(SOURCE, "cancel", "VM was already stopped — cancellation ignored", { status: vm.status });
        return jsonResponse({ success: true, action: "already-cancelled", vm_id: targetVmId, correlation_id: correlationId });
      }

      // Idempotency key guards concurrent duplicate cancels.
      const cancelKey = idempotencyKeyFrom(req, { ...rawBody, idempotency_key: rawBody.idempotency_key ?? `cancel:${targetVmId}` });
      const claim = await claimIdempotency(supabase, {
        key: cancelKey,
        userId: auth.userId,
        action: "cancel-provisioning",
        correlationId,
      });
      if (claim.outcome === "replay") {
        await timeline.skipped(SOURCE, "cancel", "Duplicate cancellation replayed", { key: cancelKey });
        return jsonResponse({ ...claim.response, idempotent_replay: true });
      }
      if (claim.outcome === "in_progress") {
        await timeline.skipped(SOURCE, "cancel", "Duplicate cancellation ignored — one is already running", { key: cancelKey });
        return jsonResponse({ success: true, action: "cancel-in-progress", vm_id: targetVmId, idempotent_replay: true });
      }

      try {
        await timeline.start(SOURCE, "cancel", "Cancelling lab and releasing Azure resources");

        await supabase
          .from("sessions")
          .update({ ended_at: new Date().toISOString(), status: "completed" })
          .eq("vm_id", targetVmId)
          .eq("status", "active");

        if (vm.azure_vm_id) {
          try {
            await deleteCloudVm(vm);
          } catch (e) {
            console.error("cancel-provisioning: cloud delete failed", e);
            await timeline.failed(SOURCE, "cloud-delete", e instanceof Error ? e.message : "Cloud delete failed");
          }
        }


        await supabase.from("virtual_machines").update({ status: "terminated" }).eq("id", targetVmId);
        const response = { success: true, action: "cancelled", vm_id: targetVmId, correlation_id: correlationId };
        await completeIdempotency(supabase, {
          key: cancelKey,
          userId: auth.userId,
          action: "cancel-provisioning",
          response,
        });
        await timeline.success(SOURCE, "cancel", "Lab cancelled and Azure resources released");
        return jsonResponse(response);
      } catch (e) {
        await releaseIdempotency(supabase, { key: cancelKey, userId: auth.userId, action: "cancel-provisioning" });
        throw e;
      }
    }

    // Handle targeted stop/delete actions
    if ((action === "stop-vm" || action === "start-vm" || action === "delete-vm") && targetVmId) {
      const { data: vm } = await supabase
        .from("virtual_machines")
        .select("id, azure_vm_id, status, provider, region, provider_account_id, user_id")
        .eq("id", targetVmId)
        .maybeSingle();

      if (!vm) {
        return errorResponse("VM not found", 404);
      }

      const forbidden = await requireOwnerOrAdmin(auth, vm.user_id);
      if (forbidden) return forbidden;

      if (action !== "start-vm") {
        await supabase
          .from("sessions")
          .update({ ended_at: new Date().toISOString(), status: "completed" })
          .eq("vm_id", targetVmId)
          .eq("status", "active");
      }

      const vmName = cloudResourceName(vm);
      const cloud = vm.provider === "aws" ? "AWS" : "Azure";

      if (action === "stop-vm") {
        if (vmName) {
          try {
            const stop = await stopCloudVm(vm);
            if (!stop.ok) return errorResponse(`${cloud} refused to stop "${vmName}": ${stop.error}`, 502);
          } catch (e) {
            return errorResponse(
              `Cloud credentials unavailable for this VM: ${e instanceof Error ? e.message : String(e)}. Check Admin → Resource Providers.`,
              502,
            );
          }
        }
        await supabase.from("virtual_machines").update({ status: "deallocated" }).eq("id", targetVmId);
        // Event-driven revocation: the lab is gone, so any cloud credentials the
        // learner holds for the same provider must die with it.
        const revoked = await revokeCloudAccessForUser(supabase, vm.user_id, vm.provider, "vm_stopped");
        return jsonResponse({ success: true, action: "stopped", vm_id: targetVmId, cloud_access_revoked: revoked });

      }

      if (action === "start-vm") {
        const startedAtMs = Date.now();
        const auditStart = async (
          outcome: "success" | "failed" | "blocked",
          message: string,
          extra: Record<string, unknown> = {},
        ) => {
          await recordAudit(supabase, {
            actorId: auth.userId,
            actorType: "user",
            action: "vm.start",
            entityType: "virtual_machine",
            entityId: targetVmId,
            entityLabel: vmName ?? targetVmId,
            outcome,
            message,
            correlationId,
            changes: {
              provider: vm.provider ?? "azure",
              region: vm.region ?? null,
              from_status: vm.status,
              requested_at: new Date(startedAtMs).toISOString(),
              duration_ms: Date.now() - startedAtMs,
              ...extra,
            },
          });
        };

        if (!["stopped", "deallocated", "expired", "idle"].includes(vm.status)) {
          await auditStart("blocked", `VM is ${vm.status} — start not allowed`);
          return errorResponse(`VM is ${vm.status} — only stopped or deallocated VMs can be started.`, 400);
        }
        if (!vmName) {
          await auditStart("blocked", "No cloud resource linked to this VM");
          return errorResponse("This VM has no cloud resource to start. Launch the lab again.", 400);
        }
        try {
          const started = await startCloudVm(vm);
          if (!started.ok) {
            if (started.alreadyGone) {
              await supabase.from("virtual_machines").update({ status: "terminated" }).eq("id", targetVmId);
              await auditStart("failed", `${cloud} resource no longer exists`);
              return errorResponse(`${cloud} resource "${vmName}" no longer exists — launch the lab again.`, 410);
            }
            await auditStart("failed", `${cloud} refused to start: ${started.error}`);
            return errorResponse(`${cloud} refused to start "${vmName}": ${started.error}`, 502);
          }
        } catch (e) {
          const detail = e instanceof Error ? e.message : String(e);
          await auditStart("failed", `Cloud credentials unavailable: ${detail}`);
          return errorResponse(
            `Cloud credentials unavailable for this VM: ${detail}. Check Admin → Resource Providers.`,
            502,
          );
        }
        // A restarted EC2 instance gets a brand-new public IP, so the stored
        // address must be refreshed before Guacamole tries to reach the host.
        let refreshedIp: string | null = null;
        const update: Record<string, unknown> = { status: "starting", idle_minutes: 0 };
        if (vm.provider === "aws") {
          try {
            const rt = await awsFor(vm.provider_account_id);
            const region = normalizeAwsRegion(vm.region) || rt.region;
            for (let i = 0; i < 8; i++) {
              const inst = await describeInstance(rt, vm.azure_vm_id!, region);
              if (inst?.publicIp) {
                refreshedIp = inst.publicIp;
                update.public_ip = inst.publicIp;
                if (inst.privateIp) update.private_ip = inst.privateIp;
                if (inst.state === "running") update.status = "running";
                break;
              }
              await new Promise((r) => setTimeout(r, 3000));
            }
          } catch (e) {
            console.warn(`Could not refresh IP after start for ${vmName}:`, e);
          }
        }
        await supabase.from("virtual_machines").update(update).eq("id", targetVmId);
        await auditStart("success", `Start requested — VM is ${update.status}`, {
          to_status: update.status,
          public_ip: refreshedIp,
        });
        return jsonResponse({
          success: true,
          action: "starting",
          vm_id: targetVmId,
          status: update.status,
          provider: vm.provider ?? "azure",
          region: vm.region ?? null,
          public_ip: refreshedIp,
          correlation_id: correlationId,
        });
      }

      if (action === "delete-vm") {
        // A lab that failed mid-provision may have no usable cloud resource;
        // it must never stay stuck — terminate the record regardless.
        const failedMidProvision = vm.status === "failed" || vm.status === "provisioning";
        if (vmName) {
          try {
            const del = await deleteCloudVm(vm);
            if (!del.ok && !failedMidProvision) {
              return errorResponse(`${cloud} refused to delete "${vmName}": ${del.error}`, 502);
            }
            if (!del.ok) {
              console.warn(`Force-terminating ${vmName} (status ${vm.status}) after ${cloud} error: ${del.error}`);
            }
          } catch (e) {
            if (!failedMidProvision) {
              return errorResponse(
                `Cloud credentials unavailable for this VM: ${e instanceof Error ? e.message : String(e)}. Check Admin → Resource Providers.`,
                502,
              );
            }
          }
        }
        await supabase.from("virtual_machines").update({ status: "terminated" }).eq("id", targetVmId);
        return jsonResponse({ success: true, action: "deleted", vm_id: targetVmId });
      }

    }

    // Handle clear-guacamole: remove all connections from Guacamole gateway
    if (action === "clear-guacamole") {
      const GUACAMOLE_URL = Deno.env.get("GUACAMOLE_URL");
      const GUACAMOLE_ADMIN_USERNAME = Deno.env.get("GUACAMOLE_ADMIN_USERNAME");
      const GUACAMOLE_ADMIN_PASSWORD = Deno.env.get("GUACAMOLE_ADMIN_PASSWORD");
      if (!GUACAMOLE_URL || !GUACAMOLE_ADMIN_USERNAME || !GUACAMOLE_ADMIN_PASSWORD) {
        return new Response(JSON.stringify({ error: "Guacamole secrets not configured" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Auth with Guacamole (try with and without /guacamole suffix)
      let guacToken = "";
      let guacBase = "";
      const candidates = [GUACAMOLE_URL.replace(/\/+$/, "")];
      if (!candidates[0].endsWith("/guacamole")) candidates.push(candidates[0] + "/guacamole");
      else candidates.push(candidates[0].replace(/\/guacamole$/, ""));

      for (const base of candidates) {
        const res = await fetch(`${base}/api/tokens`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: `username=${encodeURIComponent(GUACAMOLE_ADMIN_USERNAME)}&password=${encodeURIComponent(GUACAMOLE_ADMIN_PASSWORD)}`,
        });
        if (res.ok) {
          const data = await res.json();
          guacToken = data.authToken;
          guacBase = base;
          break;
        }
        await res.text();
      }

      if (!guacToken) {
        return new Response(JSON.stringify({ error: "Failed to authenticate with Guacamole" }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Get data source
      const dsRes = await fetch(`${guacBase}/api/session/data?token=${guacToken}`);
      const rawSources = dsRes.ok ? await dsRes.json() : {};
      const sources: string[] = Array.isArray(rawSources) ? rawSources : Object.keys(rawSources || {});
      const dataSource = sources.find(s => s === "postgresql") || sources[0] || "postgresql";

      // List all connections
      const connRes = await fetch(`${guacBase}/api/session/data/${dataSource}/connections?token=${guacToken}`);
      const connections = connRes.ok ? await connRes.json() : {};
      const connIds = Object.keys(connections);

      let deleted = 0;
      for (const connId of connIds) {
        const delRes = await fetch(
          `${guacBase}/api/session/data/${dataSource}/connections/${connId}?token=${guacToken}`,
          { method: "DELETE" }
        );
        if (delRes.ok || delRes.status === 204) deleted++;
        else await delRes.text();
      }

      // Also list active sessions
      const activeRes = await fetch(`${guacBase}/api/session/data/${dataSource}/activeConnections?token=${guacToken}`);
      const activeSessions = activeRes.ok ? await activeRes.json() : {};
      const activeIds = Object.keys(activeSessions);

      // Kill active sessions
      for (const activeId of activeIds) {
        await fetch(
          `${guacBase}/api/session/data/${dataSource}/activeConnections/${activeId}?token=${guacToken}`,
          { method: "DELETE" }
        );
      }

      return new Response(JSON.stringify({
        success: true,
        action: "clear-guacamole",
        connections_found: connIds.length,
        connections_deleted: deleted,
        active_sessions_found: activeIds.length,
        active_sessions_killed: activeIds.length,
      }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Handle purge: delete all failed/terminated VM records from database
    if (action === "purge-failed") {
      // First clean up any Azure resources that might still exist
      const { data: purgeVMs } = await supabase
        .from("virtual_machines")
        .select("id, azure_vm_id, status, provider, region, provider_account_id")
        .in("status", ["failed", "terminated"]);

      let purged = 0;
      if (purgeVMs?.length) {
        for (const vm of purgeVMs) {
          if (vm.azure_vm_id) {
            const vmName = cloudResourceName(vm) ?? vm.azure_vm_id;
            try {
              await deleteCloudVm(vm);
            } catch (e) {
              console.error("purge-failed: azure delete skipped", e);
            }
          }
          // Delete the DB record entirely
          await supabase.from("virtual_machines").delete().eq("id", vm.id);
          purged++;
        }
      }

      return new Response(JSON.stringify({ success: true, action: "purged", count: purged }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const now = new Date();
    const idleCutoff = new Date(now.getTime() - IDLE_TIMEOUT_MINUTES * 60 * 1000).toISOString();
    const stuckCutoff = new Date(now.getTime() - STUCK_PROVISIONING_MINUTES * 60 * 1000).toISOString();
    const results: string[] = [];

    // 1. Find sessions that are active but idle for 15+ minutes based on last_activity_at
    const { data: idleSessions } = await supabase
      .from("sessions")
      .select("id, vm_id, started_at, idle_minutes, last_activity_at")
      .eq("status", "active")
      .is("ended_at", null)
      .lt("last_activity_at", idleCutoff);

    // 2. Find VMs that are running but their session was ended (stopped labs)
    // NOTE: Exclude "provisioning" VMs — they don't have sessions yet and are handled
    // separately by the stuck-provisioning check (10min timeout)
    const { data: orphanVMs } = await supabase
      .from("virtual_machines")
      .select("id, azure_vm_id, status, provider, region, provider_account_id")
      .eq("status", "running")
      .not("azure_vm_id", "is", null);

    // Check which running VMs have no active session
    const activeSessionVmIds = new Set<string>();
    const { data: activeSessions } = await supabase
      .from("sessions")
      .select("vm_id")
      .eq("status", "active")
      .is("ended_at", null);

    if (activeSessions) {
      activeSessions.forEach((s) => { if (s.vm_id) activeSessionVmIds.add(s.vm_id); });
    }

    // 3. Find expired VMs
    const { data: expiredVMs } = await supabase
      .from("virtual_machines")
      .select("id, azure_vm_id, status, expires_at, provider, region, provider_account_id")
      .in("status", ["running", "provisioning"])
      .not("azure_vm_id", "is", null)
      .lt("expires_at", now.toISOString());

    // Process idle sessions: end session + deallocate VM
    if (idleSessions?.length) {
      for (const session of idleSessions) {
        // End the session
        await supabase
          .from("sessions")
          .update({ ended_at: now.toISOString(), status: "completed", disconnect_reason: "idle_timeout" })
          .eq("id", session.id);
        await supabase.from("session_events").insert({
          session_id: session.id,
          event_type: "idle_timeout",
          event_data: { reason: "idle_timeout", ended_by: "cleanup-idle-labs" },
        });


        if (session.vm_id) {
          // Get VM details
          const { data: vm } = await supabase
            .from("virtual_machines")
            .select("azure_vm_id, provider, region, provider_account_id, user_id")
            .eq("id", session.vm_id)
            .maybeSingle();

          if (vm?.azure_vm_id) {
            const vmName = cloudResourceName(vm) ?? vm.azure_vm_id;
            const deallocated = await stopCloudVm(vm);
            if (deallocated.ok) {
              await supabase.from("virtual_machines").update({ status: "deallocated" }).eq("id", session.vm_id);
              await revokeCloudAccessForUser(supabase, vm.user_id, vm.provider, "vm_stopped");
              results.push(`Idle session ${session.id}: deallocated VM ${vmName}`);

            }
          }
        }
      }
    }

    // Process orphan VMs (running but no active session)
    if (orphanVMs?.length) {
      for (const vm of orphanVMs) {
        if (activeSessionVmIds.has(vm.id)) continue; // VM still has active session
        if (!vm.azure_vm_id) continue;

        const vmName = cloudResourceName(vm) ?? vm.azure_vm_id;
        const deallocated = await stopCloudVm(vm);
        if (deallocated.ok) {
          await supabase.from("virtual_machines").update({ status: "deallocated" }).eq("id", vm.id);
          results.push(`Orphan VM ${vmName}: deallocated`);
        }
      }
    }

    // Process expired VMs
    if (expiredVMs?.length) {
      for (const vm of expiredVMs) {
        if (!vm.azure_vm_id) continue;

        // End any active sessions for this VM
        await supabase
          .from("sessions")
          .update({ ended_at: now.toISOString(), status: "completed" })
          .eq("vm_id", vm.id)
          .eq("status", "active");

        const vmName = cloudResourceName(vm) ?? vm.azure_vm_id;
        const deleted = await deleteCloudVm(vm);
        if (deleted.ok) {
          await supabase.from("virtual_machines").update({ status: "terminated" }).eq("id", vm.id);
          results.push(`Expired VM ${vmName}: deleted`);
        }
      }
    }

    // 4. Mark VMs stuck in 'provisioning' for 10+ minutes as 'failed'
    const { data: stuckVMs } = await supabase
      .from("virtual_machines")
      .select("id, azure_vm_id, created_at, provider, region, provider_account_id")
      .eq("status", "provisioning")
      .lt("created_at", stuckCutoff);

    if (stuckVMs?.length) {
      for (const vm of stuckVMs) {
        // If it has an Azure VM, try to clean it up
        if (vm.azure_vm_id) {
          const vmName = cloudResourceName(vm) ?? vm.azure_vm_id;
          await deleteCloudVm(vm);
        }
        // End any sessions tied to this VM
        await supabase
          .from("sessions")
          .update({ ended_at: now.toISOString(), status: "completed" })
          .eq("vm_id", vm.id)
          .eq("status", "active");

        await supabase.from("virtual_machines").update({ status: "failed" }).eq("id", vm.id);
        results.push(`Stuck provisioning VM ${vm.id.substring(0, 8)}: marked failed (created ${vm.created_at})`);
      }
    }

    // 5. Check Azure quota and send notifications to admins if > 80%
    try {
      const az = await azureFor(null);
      const quotaRes = await fetch(
        `https://management.azure.com/subscriptions/${az.subscriptionId}/providers/Microsoft.Compute/locations/eastus/usages?api-version=2024-03-01`,
        { headers: { Authorization: `Bearer ${az.token}` } }
      );
      if (quotaRes.ok) {
        const quotaData = await quotaRes.json();
        const relevant = quotaData.value?.filter((u: any) =>
          ["cores", "standardBSFamily"].includes(u.name?.value)
        ) || [];

        const { data: adminRoles } = await supabase
          .from("user_roles")
          .select("user_id")
          .eq("role", "admin");
        const adminIds = adminRoles?.map((r: any) => r.user_id) || [];

        for (const q of relevant) {
          const pct = q.limit > 0 ? Math.round((q.currentValue / q.limit) * 100) : 0;
          if (pct >= 80 && adminIds.length > 0) {
            const severity = pct >= 95 ? "critical" : "warning";
            const notifications = adminIds.map((uid: string) => ({
              user_id: uid,
              type: severity === "critical" ? "quota_critical" : "quota_warning",
              title: `${severity === "critical" ? "⚠️ Quota Critical" : "Quota Warning"}: ${q.name?.localizedValue || q.name?.value}`,
              message: `East US — ${q.currentValue}/${q.limit} cores used (${pct}%).${severity === "critical" ? " Students cannot launch new labs." : " Consider cleaning up unused VMs."}`,
            }));
            await supabase.from("notifications").insert(notifications);
            results.push(`Quota alert (${severity}): ${q.name?.value} at ${pct}%`);
          }
        }
      }
    } catch (e) {
      console.error("Quota check for notifications failed:", e);
    }

    // 6. Cleanup Guacamole connections + scoped users for any completed sessions
    //    that still have lingering guac metadata (per-session resource cleanup).
    try {
      const { data: orphanGuacSessions } = await supabase
        .from("sessions")
        .select("id, guac_connection_id, guac_username")
        .neq("status", "active")
        .or("guac_connection_id.not.is.null,guac_username.not.is.null")
        .limit(200);

      if (orphanGuacSessions?.length) {
        const GUACAMOLE_URL = Deno.env.get("GUACAMOLE_URL");
        const GUACAMOLE_ADMIN_USERNAME = Deno.env.get("GUACAMOLE_ADMIN_USERNAME");
        const GUACAMOLE_ADMIN_PASSWORD = Deno.env.get("GUACAMOLE_ADMIN_PASSWORD");

        if (GUACAMOLE_URL && GUACAMOLE_ADMIN_USERNAME && GUACAMOLE_ADMIN_PASSWORD) {
          const candidates = [GUACAMOLE_URL.replace(/\/+$/, "")];
          if (!candidates[0].endsWith("/guacamole")) candidates.push(candidates[0] + "/guacamole");
          else candidates.push(candidates[0].replace(/\/guacamole$/, ""));

          let guacToken = "", guacBase = "";
          for (const base of candidates) {
            const r = await fetch(`${base}/api/tokens`, {
              method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: `username=${encodeURIComponent(GUACAMOLE_ADMIN_USERNAME)}&password=${encodeURIComponent(GUACAMOLE_ADMIN_PASSWORD)}`,
            });
            if (r.ok) { const d = await r.json(); guacToken = d.authToken; guacBase = base; break; }
            await r.text();
          }

          if (guacToken) {
            // Resolve data source
            let dataSource = "postgresql";
            const dsRes = await fetch(`${guacBase}/api/session/data?token=${guacToken}`);
            if (dsRes.ok) {
              const raw = await dsRes.json();
              const sources: string[] = Array.isArray(raw) ? raw : Object.keys(raw || {});
              dataSource = sources.find((s) => s === "postgresql") || sources[0] || "postgresql";
            }

            let cleaned = 0;
            for (const s of orphanGuacSessions) {
              if (s.guac_connection_id) {
                await fetch(`${guacBase}/api/session/data/${dataSource}/connections/${s.guac_connection_id}?token=${guacToken}`, { method: "DELETE" }).catch(() => {});
              }
              if (s.guac_username) {
                await fetch(`${guacBase}/api/session/data/${dataSource}/users/${encodeURIComponent(s.guac_username)}?token=${guacToken}`, { method: "DELETE" }).catch(() => {});
              }
              await supabase.from("sessions")
                .update({ guac_connection_id: null, guac_username: null })
                .eq("id", s.id);
              cleaned++;
            }
            // Revoke admin token
            await fetch(`${guacBase}/api/tokens/${guacToken}`, { method: "DELETE" }).catch(() => {});
            if (cleaned) results.push(`Guacamole cleanup: removed ${cleaned} orphan session(s)`);
          }
        }
      }
    } catch (e) {
      console.error("Guacamole orphan cleanup failed:", e);
    }

    // 7. Expire access_sessions whose expires_at has passed
    try {
      const { data: expired } = await supabase
        .from("access_sessions")
        .select("id, provider, provider_session_ref")
        .in("status", ["created", "active"])
        .lt("expires_at", new Date().toISOString())
        .limit(500);

      if (expired?.length) {
        const { revokeSession: awsRevoke } = await import("../_shared/cloud-providers/aws.ts");
        const { revokeSession: azureRevoke } = await import("../_shared/cloud-providers/azure.ts");
        const { revokeSession: gcpRevoke } = await import("../_shared/cloud-providers/gcp.ts");
        for (const s of expired) {
          try {
            if (s.provider === "aws") await awsRevoke(s.provider_session_ref);
            else if (s.provider === "azure") await azureRevoke(s.provider_session_ref);
            else await gcpRevoke(s.provider_session_ref);
          } catch (e) { console.warn(`revoke failed for session ${s.id}:`, e); }
          await supabase.from("access_sessions").update({
            status: "expired",
            ended_at: new Date().toISOString(),
          }).eq("id", s.id);
          await supabase.from("access_session_events").insert({
            session_id: s.id,
            event_type: "session.expired",
            payload: { reason: "expires_at_reached" },
          });
        }
        results.push(`Access sessions expired: ${expired.length}`);
      }
    } catch (e) {
      console.error("access_sessions expiry sweep failed:", e);
    }

    console.log(`Cleanup completed: ${results.length} actions taken`, results);



    return new Response(
      JSON.stringify({
        success: true,
        actions_taken: results.length,
        details: results,
        idle_timeout_minutes: IDLE_TIMEOUT_MINUTES,
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error: unknown) {
    console.error("cleanup-idle-labs error:", error);
    const message = error instanceof Error ? error.message : "Unknown error";
    return new Response(
      JSON.stringify({ error: message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
