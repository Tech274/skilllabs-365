// Orphan/expiry watchdog.
//
// Scans for labs and sessions that are past their expires_at (or hopelessly
// stuck) and triggers an idempotent cancellation + Azure cleanup for each one.
// Safe to run every minute: every action is guarded by a deterministic
// idempotency key so repeated runs never delete twice or double-log.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { autoExtendAwsLabs } from "../_shared/cloud-providers/aws-extend.ts";
import { corsHeadersFor, requireAdmin, jsonResponse, errorResponse } from "../_shared/auth.ts";
import { correlationIdFrom, ProvisioningTimeline } from "../_shared/provisioning-audit.ts";
import { claimIdempotency, completeIdempotency, releaseIdempotency } from "../_shared/idempotency.ts";
import { resolveAzureRuntime } from "../_shared/cloud-providers/azure-runtime.ts";
import {
  awsStateToVmStatus,
  describeInstance,
  normalizeAwsRegion,
  resolveAwsRuntime,
  terminateInstance,
} from "../_shared/cloud-providers/aws-runtime.ts";
import { azureStatusToVmStatus } from "../_shared/vm-state.ts";
import { tryWithRetry, withRetry } from "../_shared/retry.ts";
import { findExpiredSessions } from "../_shared/expiry-schema.ts";
import { recordWatchdogFailure } from "../_shared/watchdog-health.ts";
import { recordReconcileTransition } from "../_shared/reconcile-trail.ts";
import { checkReconcileSla } from "../_shared/reconcile-sla.ts";

const SOURCE = "labs-watchdog";
const WATCHDOG_USER = "00000000-0000-0000-0000-000000000000";
const STUCK_PROVISIONING_MINUTES = 20;
const RECONCILE_AFTER_MINUTES = 2;
const MAX_PER_RUN = 50;

async function getAzureToken(tenantId: string, clientId: string, clientSecret: string): Promise<string> {
  const res = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      scope: "https://management.azure.com/.default",
    }),
  });
  if (!res.ok) throw new Error(`Azure auth failed: ${await res.text()}`);
  return (await res.json()).access_token;
}

async function deleteAzureVM(
  token: string,
  subscriptionId: string,
  resourceGroup: string,
  vmName: string,
): Promise<boolean> {
  const res = await fetch(
    `https://management.azure.com/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Compute/virtualMachines/${vmName}?api-version=2024-03-01&forceDeletion=true`,
    { method: "DELETE", headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok && res.status !== 202 && res.status !== 204) {
    console.error(`watchdog: delete VM ${vmName} failed: ${await res.text()}`);
    return false;
  }
  return true;
}

function extractVmName(azureVmId: string): string {
  return azureVmId.includes("/") ? azureVmId.split("/").pop()! : azureVmId;
}

interface WatchdogVm {
  id: string;
  user_id: string | null;
  lab_template_id: string | null;
  azure_vm_id: string | null;
  status: string;
  expires_at: string | null;
  provider_account_id: string | null;
  provider?: string | null;
  region?: string | null;
}

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch { /* scheduled invocation without body */ }

  const dryRun = body.dry_run === true;

  // Scheduled runs authenticate with the cron shared secret; humans must be admins.
  const cronSecret = Deno.env.get("CRON_SHARED_SECRET");
  const isCron = !!cronSecret && req.headers.get("x-cron-secret") === cronSecret;
  if (!isCron) {
    const auth = await requireAdmin(req);
    if (auth instanceof Response) return auth;
  }

  const correlationId = correlationIdFrom(req);
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!SUPABASE_URL || !SERVICE_KEY) return errorResponse("Backend not configured", 500);

  const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const now = new Date();
  const nowIso = now.toISOString();
  const stuckCutoff = new Date(now.getTime() - STUCK_PROVISIONING_MINUTES * 60_000).toISOString();
  const actions: string[] = [];
  const skipped: string[] = [];

  try {
    // 0. Extend AWS labs that are about to expire but are still in active use,
    // refreshing their STS credentials and re-validating the network first.
    const extensions = dryRun ? [] : await autoExtendAwsLabs({ supabase, now });
    for (const ext of extensions) {
      const line = `vm ${ext.vm_id.slice(0, 8)}: ${ext.extended ? "auto-extended" : "not extended"} — ${ext.reason}`;
      (ext.extended ? actions : skipped).push(line);
    }

    // 1. Labs past expires_at, plus labs wedged in provisioning far too long.
    const VM_COLS = "id, user_id, lab_template_id, azure_vm_id, status, expires_at, provider_account_id, provider, region";
    const { data: expiredVms } = await supabase
      .from("virtual_machines")
      .select(VM_COLS)
      .in("status", ["provisioning", "starting", "running", "deallocated"])
      .not("expires_at", "is", null)
      .lt("expires_at", nowIso)
      .limit(MAX_PER_RUN);

    const { data: stuckVms } = await supabase
      .from("virtual_machines")
      .select(VM_COLS)
      .eq("status", "provisioning")
      .lt("created_at", stuckCutoff)
      .limit(MAX_PER_RUN);

    const targets = new Map<string, WatchdogVm>();
    for (const vm of [...(expiredVms ?? []), ...(stuckVms ?? [])] as WatchdogVm[]) targets.set(vm.id, vm);

    // 2. Sessions to close. The expiry column moved from `sessions` to
    // `virtual_machines` over time, so resolve the schema first and fall back
    // safely (logging the mismatch) instead of crashing on a missing column.
    const targetIds = [...targets.keys()];
    const { schema: expirySchema, sessions: expiredSessions } = await findExpiredSessions(supabase, {
      nowIso,
      expiredVmIds: targetIds,
      limit: MAX_PER_RUN * 4,
    });
    if (expirySchema.mismatch) {
      skipped.push(`schema: ${expirySchema.detail}`);
      await recordWatchdogFailure(supabase, {
        step: "expiry-schema",
        message: expirySchema.detail,
        correlationId,
      });
    }

    if (dryRun) {
      return jsonResponse({
        dry_run: true,
        correlation_id: correlationId,
        expiry_source: expirySchema.source,

        expired_vms: targetIds,
        expired_sessions: expiredSessions.map((s) => s.id),
      });
    }

    // Close expired sessions first so the UI stops showing them as live.
    for (const s of expiredSessions) {
      await supabase
        .from("sessions")
        .update({ status: "completed", ended_at: nowIso })
        .eq("id", s.id)
        .eq("status", "active");
      actions.push(`session ${s.id.slice(0, 8)}: closed (expired)`);
    }


    // Azure credentials always come from the Resource Providers registry, keyed
    // by the account that provisioned each VM.
    const azureCache = new Map<string, Promise<{ token: string; subscriptionId: string; resourceGroup: string }>>();
    const azureFor = (accountId?: string | null) => {
      const key = accountId ?? "__default__";
      let entry = azureCache.get(key);
      if (!entry) {
        entry = (async () => {
          const rt = await resolveAzureRuntime(supabase, accountId ?? null);
          return {
            token: await getAzureToken(rt.tenantId, rt.clientId, rt.clientSecret),
            subscriptionId: rt.subscriptionId,
            resourceGroup: rt.resourceGroup,
          };
        })();
        azureCache.set(key, entry);
      }
      return entry;
    };

    // 2b. Reconcile rows still marked `provisioning` against Azure, so a VM that
    // finished after the launching tab was closed never stays stale.
    const { data: pendingVms } = await supabase
      .from("virtual_machines")
      .select(VM_COLS)
      .eq("status", "provisioning")
      .not("azure_vm_id", "is", null)
      .lt("created_at", new Date(now.getTime() - RECONCILE_AFTER_MINUTES * 60_000).toISOString())
      .limit(MAX_PER_RUN);

    for (const vm of (pendingVms ?? []) as WatchdogVm[]) {
      if (!vm.azure_vm_id) continue;
      const vmName = extractVmName(vm.azure_vm_id);
      try {
        // Only Azure VMs can be reconciled through ARM. AWS instances are handled
        // by their own runtime; other providers are skipped instead of crashing
        // the loop with an Azure credential error.
        if ((vm.provider ?? "azure") !== "azure") {
          if (vm.provider === "aws") {
            // Transient EC2/STS hiccups back off instead of killing the loop.
            const attempt = await tryWithRetry(async () => {
              const runtime = await resolveAwsRuntime(supabase, vm.provider_account_id);
              return await describeInstance(runtime, vm.azure_vm_id!, normalizeAwsRegion(vm.region) || runtime.region);
            }, { attempts: 3, baseMs: 500, label: `aws-describe:${vm.id.slice(0, 8)}` });

            if (!attempt.ok) {
              const message = attempt.error instanceof Error ? attempt.error.message : String(attempt.error);
              skipped.push(`vm ${vm.id.slice(0, 8)}: reconcile deferred after ${attempt.attempts} attempt(s) — ${message}`);
              await recordWatchdogFailure(supabase, {
                step: "reconcile-aws", message, vmId: vm.id, provider: "aws", correlationId,
              });
              await recordReconcileTransition(supabase, {
                vmId: vm.id, labTemplateId: vm.lab_template_id, provider: "aws", region: vm.region,
                step: "reconcile-aws", attempt: attempt.attempts, outcome: "deferred",
                fromState: vm.status, errorMessage: message, correlationId,
              });
              continue;
            }

            const instance = attempt.value ?? null;
            const awsMapped = instance ? awsStateToVmStatus(instance.state) : "terminated";
            if (awsMapped !== "provisioning") {
              const awsPatch: Record<string, unknown> = { status: awsMapped };
              if (instance?.publicIp) awsPatch.public_ip = instance.publicIp;
              if (instance?.privateIp) awsPatch.private_ip = instance.privateIp;
              await supabase.from("virtual_machines").update(awsPatch).eq("id", vm.id).eq("status", "provisioning");
              if (awsMapped === "running" && !(vm.expires_at && vm.expires_at < nowIso)) targets.delete(vm.id);
              await recordReconcileTransition(supabase, {
                vmId: vm.id, labTemplateId: vm.lab_template_id, provider: "aws", region: vm.region,
                step: "reconcile-aws", attempt: attempt.attempts, outcome: "succeeded",
                fromState: "provisioning", toState: awsMapped, correlationId,
              });
              actions.push(`vm ${vm.id.slice(0, 8)}: reconciled -> ${awsMapped}`);
            }
          } else {
            skipped.push(`vm ${vm.id.slice(0, 8)}: reconcile skipped (${vm.provider} not supported)`);
          }
          continue;
        }
        const az = await withRetry(() => azureFor(vm.provider_account_id), {
          attempts: 3, baseMs: 500, label: `azure-auth:${vm.id.slice(0, 8)}`,
        });

        const ivRes = await fetch(
          `https://management.azure.com/subscriptions/${az.subscriptionId}/resourceGroups/${az.resourceGroup}/providers/Microsoft.Compute/virtualMachines/${vmName}/instanceView?api-version=2024-03-01`,
          { headers: { Authorization: `Bearer ${az.token}` } },
        );
        if (ivRes.status === 404) {
          await supabase.from("virtual_machines").update({ status: "failed" }).eq("id", vm.id).eq("status", "provisioning");
          actions.push(`vm ${vm.id.slice(0, 8)}: reconciled -> failed (not found in Azure)`);
          continue;
        }
        if (!ivRes.ok) continue;
        const mapped = azureStatusToVmStatus((await ivRes.json()).statuses || []);
        if (!mapped || mapped === "provisioning") continue;

        const patch: Record<string, unknown> = { status: mapped };
        if (mapped === "running") {
          const nicRes = await fetch(
            `https://management.azure.com/subscriptions/${az.subscriptionId}/resourceGroups/${az.resourceGroup}/providers/Microsoft.Network/networkInterfaces/${vmName}-nic?api-version=2024-03-01`,
            { headers: { Authorization: `Bearer ${az.token}` } },
          );
          if (nicRes.ok) {
            const ip = (await nicRes.json())?.properties?.ipConfigurations?.[0]?.properties?.privateIPAddress;
            if (ip) patch.private_ip = ip;
          }
        }
        await supabase.from("virtual_machines").update(patch).eq("id", vm.id).eq("status", "provisioning");

        // A VM that actually came up is no longer "stuck" — leave it running.
        if (mapped === "running" && !(vm.expires_at && vm.expires_at < nowIso)) targets.delete(vm.id);

        const timeline = new ProvisioningTimeline(supabase, {
          correlationId,
          userId: vm.user_id,
          vmId: vm.id,
          labTemplateId: vm.lab_template_id,
          labels: { vm_name: vmName, region: vm.region ?? null },
        });
        await timeline.success(SOURCE, "reconcile-status", `Azure reports ${mapped}; record updated without a client poll`, {
          previous_status: "provisioning",
          new_status: mapped,
        });
        await recordReconcileTransition(supabase, {
          vmId: vm.id, labTemplateId: vm.lab_template_id, provider: "azure", region: vm.region,
          step: "reconcile", attempt: 1, outcome: "succeeded",
          fromState: "provisioning", toState: mapped, correlationId,
        });
        actions.push(`vm ${vm.id.slice(0, 8)}: reconciled -> ${mapped}`);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.error(`watchdog: reconcile ${vm.id} failed:`, message);
        await recordWatchdogFailure(supabase, {
          step: "reconcile", message, vmId: vm.id, provider: vm.provider ?? "azure", correlationId,
        });
        await recordReconcileTransition(supabase, {
          vmId: vm.id, labTemplateId: vm.lab_template_id, provider: vm.provider ?? "azure", region: vm.region,
          step: "reconcile", attempt: 1, outcome: "failed", fromState: vm.status,
          errorMessage: message, correlationId,
        });
      }
    }



    for (const vm of targets.values()) {
      // Deterministic key: one cleanup per VM per expiry window, ever.
      const key = `watchdog:${vm.id}:${vm.expires_at ?? "stuck"}`;
      const userId = vm.user_id ?? WATCHDOG_USER;
      const claim = await claimIdempotency(supabase, {
        key,
        userId,
        action: "watchdog-cleanup",
        correlationId,
      });
      if (claim.outcome !== "new") {
        skipped.push(`vm ${vm.id.slice(0, 8)}: ${claim.outcome}`);
        continue;
      }

      const timeline = new ProvisioningTimeline(supabase, {
        correlationId,
        userId: vm.user_id,
        vmId: vm.id,
        labTemplateId: vm.lab_template_id,
      });

      try {
        await timeline.start(SOURCE, "watchdog-cleanup", "Expired lab detected — releasing resources", {
          previous_status: vm.status,
          expires_at: vm.expires_at,
        });

        await supabase
          .from("sessions")
          .update({ status: "completed", ended_at: nowIso })
          .eq("vm_id", vm.id)
          .eq("status", "active");

        let azureDeleted = false;
        if (vm.azure_vm_id) {
          const provider = vm.provider ?? "azure";
          try {
            if (provider === "aws") {
              await withRetry(async () => {
                const runtime = await resolveAwsRuntime(supabase, vm.provider_account_id);
                await terminateInstance(runtime, vm.azure_vm_id!, normalizeAwsRegion(vm.region) || runtime.region);
              }, { attempts: 3, baseMs: 600, label: `aws-terminate:${vm.id.slice(0, 8)}` });
              azureDeleted = true;
            } else if (provider === "azure") {
              const az = await withRetry(() => azureFor(vm.provider_account_id), {
                attempts: 3, baseMs: 600, label: `azure-auth:${vm.id.slice(0, 8)}`,
              });
              azureDeleted = await deleteAzureVM(az.token, az.subscriptionId, az.resourceGroup, extractVmName(vm.azure_vm_id));
            } else {
              await timeline.skipped(SOURCE, "cloud-delete", `No cleanup adapter for provider ${provider}`);
            }
          } catch (e) {
            const message = e instanceof Error ? e.message : "Cloud delete failed";
            await timeline.failed(SOURCE, "cloud-delete", message);
            await recordWatchdogFailure(supabase, {
              step: "cloud-delete", message, vmId: vm.id, provider, correlationId,
            });
            await recordReconcileTransition(supabase, {
              vmId: vm.id, labTemplateId: vm.lab_template_id, provider, region: vm.region,
              step: "cloud-delete", attempt: 3, outcome: "failed", fromState: vm.status,
              errorMessage: message, correlationId,
            });
          }

        }

        await supabase.from("virtual_machines").update({ status: "terminated" }).eq("id", vm.id);
        const response = { success: true, vm_id: vm.id, azure_deleted: azureDeleted, correlation_id: correlationId };
        await completeIdempotency(supabase, { key, userId, action: "watchdog-cleanup", response });
        await timeline.success(SOURCE, "watchdog-cleanup", "Expired lab terminated by watchdog", {
          azure_deleted: azureDeleted,
        });
        await recordReconcileTransition(supabase, {
          vmId: vm.id, labTemplateId: vm.lab_template_id, provider: vm.provider ?? "azure", region: vm.region,
          step: "watchdog-cleanup", attempt: 1, outcome: "succeeded",
          fromState: vm.status, toState: "terminated",
          detail: { cloud_deleted: azureDeleted }, correlationId,
        });
        actions.push(`vm ${vm.id.slice(0, 8)}: terminated${azureDeleted ? " (azure deleted)" : ""}`);
      } catch (e) {
        const message = e instanceof Error ? e.message : "Watchdog cleanup failed";
        await releaseIdempotency(supabase, { key, userId, action: "watchdog-cleanup" });
        await timeline.failed(SOURCE, "watchdog-cleanup", message);
        await recordWatchdogFailure(supabase, {
          step: "cleanup", message, vmId: vm.id, provider: vm.provider ?? "azure", correlationId,
        });
        await recordReconcileTransition(supabase, {
          vmId: vm.id, labTemplateId: vm.lab_template_id, provider: vm.provider ?? "azure", region: vm.region,
          step: "watchdog-cleanup", attempt: 1, outcome: "failed", fromState: vm.status,
          errorMessage: message, correlationId,
        });
        actions.push(`vm ${vm.id.slice(0, 8)}: FAILED`);
      }
    }

    // Expire stale public-cloud access sessions too.
    const { data: expiredAccess } = await supabase
      .from("access_sessions")
      .select("id")
      .in("status", ["created", "active"])
      .lt("expires_at", nowIso)
      .limit(MAX_PER_RUN);
    for (const s of expiredAccess ?? []) {
      await supabase.from("access_sessions").update({ status: "expired", ended_at: nowIso }).eq("id", s.id);
      await supabase.from("access_session_events").insert({
        session_id: s.id,
        event_type: "session.expired",
        payload: { reason: "watchdog_expires_at" },
      });
      actions.push(`access session ${s.id.slice(0, 8)}: expired`);
    }

    // SLA guard: anything still queued past the threshold pages the admins.
    const sla = await checkReconcileSla(supabase, { correlationId });
    for (const b of sla.breaches) {
      skipped.push(`vm ${b.vmId.slice(0, 8)}: SLA breach — overdue ${b.overdueMinutes}m`);
    }

    return jsonResponse({
      success: true,
      correlation_id: correlationId,
      sla_breaches: sla.breaches.length,
      sla_alerts: sla.alerted,
      cleaned: actions.length,
      actions,
      skipped,
      checked_at: nowIso,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Watchdog run failed";
    console.error("labs-watchdog failed:", e);
    await recordWatchdogFailure(supabase, { step: "run", message, correlationId });
    return errorResponse(message, 500);
  }
});
