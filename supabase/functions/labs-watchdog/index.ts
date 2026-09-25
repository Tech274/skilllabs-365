// Orphan/expiry watchdog — STOP-ONLY (P2a-0).
//
// Scans for labs past expires_at (or stuck provisioning) and soft-stops them
// through _shared/vm-stop.ts (stopVmHonest). Never terminates or deletes.
// Protected VMs (env VM_PROTECTED_IDS) and persistent labs inside their wallet
// window are exempt; exemption is checked before any claim/session/notify/cloud call.
// Idempotent: every action is guarded by a deterministic idempotency key.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { corsHeadersFor, requireAdmin, jsonResponse, errorResponse } from "../_shared/auth.ts";
import { correlationIdFrom, ProvisioningTimeline } from "../_shared/provisioning-audit.ts";
import { claimIdempotency, completeIdempotency, releaseIdempotency } from "../_shared/idempotency.ts";
import { resolveAwsRuntime, describeAwsInstance } from "../_shared/cloud-providers/aws-runtime.ts";
import {
  reconcileProvisioningAgainstAzure,
  applyPromoteToRunning,
} from "../_shared/azure-reconcile.ts";
import {
  auditSweep,
  extractVmName,
  isSweepExempt,
  makeAzureResolver,
  newDryRunReport,
  parseOnlyVmIds,
  protectedVmIds,
  providerOf,
  stopVmHonest,
} from "../_shared/vm-stop.ts";

const SOURCE = "labs-watchdog";
const WATCHDOG_USER = "00000000-0000-0000-0000-000000000000";
const STUCK_PROVISIONING_MINUTES = 20;
const MAX_PER_RUN = 50;

async function notifyLearnerAndAdmins(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  opts: { userId?: string | null; type: string; title: string; message: string },
) {
  const { data: adminRoles } = await supabase.from("user_roles").select("user_id").eq("role", "admin");
  const adminIds: string[] = (adminRoles ?? []).map((r: { user_id: string }) => r.user_id);
  const recipients = new Set<string>(adminIds);
  if (opts.userId) recipients.add(opts.userId);
  if (recipients.size === 0) return;
  const rows = [...recipients].map((uid) => ({
    user_id: uid,
    type: opts.type,
    title: opts.title,
    message: opts.message,
  }));
  const { error } = await supabase.from("notifications").insert(rows);
  if (error) console.error("watchdog notify failed:", error.message);
}

interface WatchdogVm {
  id: string;
  user_id: string | null;
  lab_template_id: string | null;
  azure_vm_id: string | null;
  status: string;
  expires_at: string | null;
  provider_account_id: string | null;
  region?: string | null;
  created_at?: string | null;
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
  const warnHorizon = new Date(now.getTime() + 15 * 60_000).toISOString();
  const actions: string[] = [];
  const skipped: string[] = [];
  let onlyVmIds: string[] | null = null;
  try {
    onlyVmIds = parseOnlyVmIds(body.only_vm_ids);
  } catch (e) {
    return errorResponse(e instanceof Error ? e.message : "invalid only_vm_ids", 400);
  }
  // deno-lint-ignore no-explicit-any
  const scope = (q: any, col = "id") => (onlyVmIds ? q.in(col, onlyVmIds) : q);
  const protectedIds = protectedVmIds({ log: true });
  const isProtected = (id: string | null | undefined) => !!id && protectedIds.has(String(id).toLowerCase());
  const report = newDryRunReport();
  const azureFor = makeAzureResolver(supabase);
  const nowMs = now.getTime();

  // deno-lint-ignore no-explicit-any
  const skipAudit = async (vm: any, reason: string) => {
    report.would_skip.push({ vm_id: vm.id, reason });
    skipped.push(`vm ${String(vm.id).slice(0, 8)}: ${reason}`);
    await auditSweep(supabase, {
      actorType: "watchdog", source: SOURCE, vm, action: "vm.stop_skipped", result: "skipped",
      reason, priorStatus: vm.status, correlationId, dryRun,
    });
  };

  try {
    // 0. Pre-expiry warning (T-15m) — cheap, before soft-expiry cleanup.
    if (!dryRun) {
      const { data: soonExpiring } = await scope(
        supabase
          .from("virtual_machines")
          .select("id, user_id, azure_vm_id, expires_at")
          .in("status", ["provisioning", "starting", "running"])
          .not("expires_at", "is", null)
          .gt("expires_at", nowIso)
          .lte("expires_at", warnHorizon)
          .is("expiry_warned_at", null)
          .limit(MAX_PER_RUN),
      );

      for (const vm of soonExpiring ?? []) {
        if (isProtected(vm.id)) continue;
        const label = vm.azure_vm_id ? extractVmName(vm.azure_vm_id) : vm.id.slice(0, 8);
        await notifyLearnerAndAdmins(supabase, {
          userId: vm.user_id,
          type: "lab_expiry_warning",
          title: "Lab expires in ~15 minutes",
          message: `Lab VM ${label} expires at ${vm.expires_at}. Save work now — at expiry the VM will be deallocated (not deleted).`,
        });
        await supabase.from("virtual_machines").update({ expiry_warned_at: nowIso }).eq("id", vm.id);
        actions.push(`vm ${vm.id.slice(0, 8)}: pre-expiry warn`);
      }
    }

    // 0b. Reconcile DB status=provisioning|starting → running when the cloud instance is Running.
    // Rows with network_info.cancel_requested_at are NEVER promoted (cleanup-idle-labs stops them).
    if (!dryRun) {
      const { data: provisioningVms } = await scope(
        supabase
          .from("virtual_machines")
          .select("id, user_id, lab_template_id, azure_vm_id, status, expires_at, provider_account_id, private_ip, region, created_at, network_info")
          .in("status", ["provisioning", "starting"])
          .not("azure_vm_id", "is", null)
          .limit(MAX_PER_RUN),
      );

      for (const vm of provisioningVms ?? []) {
        if (isProtected(vm.id)) continue;
        if (vm.network_info && typeof vm.network_info === "object" && vm.network_info.cancel_requested_at) {
          skipped.push(`vm ${vm.id.slice(0, 8)}: cancel requested — no promote`);
          continue;
        }
        try {
          const provider = await providerOf(supabase, vm.provider_account_id, vm.azure_vm_id);
          if (provider === "aws") {
            const aws = await resolveAwsRuntime(supabase, vm.provider_account_id);
            if (vm.region) aws.defaultRegion = String(vm.region);
            const desc = await describeAwsInstance(aws, vm.azure_vm_id);
            if (desc.state === "running") {
              await applyPromoteToRunning(supabase, vm.id, desc.privateIp, desc.publicIp);
              actions.push(`vm ${vm.id.slice(0, 8)}: reconciled aws ${vm.status}→running`);
            } else if (
              desc.state === "terminated" ||
              desc.state === "shutting-down" ||
              desc.state === "not-found"
            ) {
              await supabase.from("virtual_machines").update({
                status: "failed",
                ended_reason: desc.state === "not-found"
                  ? "ghost_instance_not_found"
                  : "watchdog_aws_terminated",
                ended_at: new Date().toISOString(),
              }).eq("id", vm.id);
              actions.push(`vm ${vm.id.slice(0, 8)}: reconciled aws ${vm.status}→failed (${desc.state})`);
            } else if (desc.state === "stopped" || desc.state === "stopping") {
              if (vm.status === "starting") {
                actions.push(`vm ${vm.id.slice(0, 8)}: aws still stopped during starting — hold`);
              } else {
                await supabase.from("virtual_machines").update({ status: "stopped" }).eq("id", vm.id);
                actions.push(`vm ${vm.id.slice(0, 8)}: reconciled aws ${vm.status}→stopped`);
              }
            }
            continue;
          }

          const az = await azureFor(vm.provider_account_id);
          const outcome = await reconcileProvisioningAgainstAzure(az, {
            azureVmId: vm.azure_vm_id,
            currentPrivateIp: vm.private_ip ?? null,
          });
          if (outcome.kind === "promoted") {
            await applyPromoteToRunning(supabase, vm.id, outcome.private_ip, outcome.public_ip);
            actions.push(`vm ${vm.id.slice(0, 8)}: reconciled ${vm.status}→running`);
          } else if (outcome.kind === "mapped" && (outcome.status === "failed" || outcome.status === "deallocated" || outcome.status === "stopped")) {
            if (
              vm.status === "starting" &&
              (outcome.status === "stopped" || outcome.status === "deallocated")
            ) {
              actions.push(`vm ${vm.id.slice(0, 8)}: azure ${outcome.status} during starting — hold`);
            } else {
              await supabase.from("virtual_machines").update({ status: outcome.status }).eq("id", vm.id);
              actions.push(`vm ${vm.id.slice(0, 8)}: reconciled ${vm.status}→${outcome.status}`);
            }
          }
        } catch (e) {
          console.error(`watchdog reconcile ${vm.id}:`, e);
          skipped.push(`vm ${vm.id.slice(0, 8)}: reconcile-error`);
        }
      }
    }

    // 1. Labs past expires_at, plus labs wedged in provisioning far too long.
    const cols = "id, user_id, lab_template_id, azure_vm_id, status, expires_at, provider_account_id, region, created_at";
    const { data: expiredVms, error: expErr } = await scope(
      supabase
        .from("virtual_machines")
        .select(cols)
        .in("status", ["provisioning", "starting", "running", "deallocated"])
        .not("expires_at", "is", null)
        .lt("expires_at", nowIso)
        .limit(MAX_PER_RUN),
    );
    if (expErr) report.would_fail_select.push({ path: "expired_vms", error: expErr.message });

    const { data: stuckVms, error: stuckErr } = await scope(
      supabase
        .from("virtual_machines")
        .select(cols)
        .eq("status", "provisioning")
        .lt("created_at", stuckCutoff)
        .limit(MAX_PER_RUN),
    );
    if (stuckErr) report.would_fail_select.push({ path: "stuck_vms", error: stuckErr.message });

    const reasons = new Map<string, string>();
    const targets = new Map<string, WatchdogVm>();
    for (const vm of (expiredVms ?? []) as WatchdogVm[]) {
      if (vm.status === "deallocated") {
        skipped.push(`vm ${vm.id.slice(0, 8)}: already deallocated (soft-hold)`);
        continue;
      }
      targets.set(vm.id, vm);
      reasons.set(vm.id, "lab_window_expired");
    }
    for (const vm of (stuckVms ?? []) as WatchdogVm[]) {
      if (!targets.has(vm.id)) {
        targets.set(vm.id, vm);
        reasons.set(vm.id, "stuck_provisioning");
      }
    }

    // 2. Active sessions whose expiry passed. Protected VMs: sessions untouched.
    const { data: expiredSessions, error: sessErr } = await scope(
      supabase
        .from("sessions")
        .select("id, vm_id, user_id, expires_at")
        .eq("status", "active")
        .not("expires_at", "is", null)
        .lt("expires_at", nowIso)
        .limit(MAX_PER_RUN),
      "vm_id",
    );
    if (sessErr) report.would_fail_select.push({ path: "expired_sessions", error: sessErr.message });

    for (const s of expiredSessions ?? []) {
      if (isProtected(s.vm_id)) continue;
      if (!dryRun) {
        await supabase
          .from("sessions")
          .update({ status: "completed", ended_at: nowIso })
          .eq("id", s.id)
          .eq("status", "active");
        actions.push(`session ${s.id.slice(0, 8)}: closed (expired)`);
      }
      if (s.vm_id && !targets.has(s.vm_id)) {
        const { data: vm } = await supabase
          .from("virtual_machines")
          .select(cols)
          .eq("id", s.vm_id)
          .not("status", "in", "(terminated,failed,deallocated)")
          .maybeSingle();
        if (vm) {
          targets.set(vm.id, vm as WatchdogVm);
          reasons.set(vm.id, "lab_window_expired");
        }
      }
    }

    for (const vm of targets.values()) {
      const endedReason = reasons.get(vm.id) || "lab_window_expired";

      // Exemption FIRST — before idempotency claim, session end, notify and cloud call.
      const ex = await isSweepExempt(supabase, vm, nowMs);
      if (ex.reason === "protected") {
        await skipAudit(vm, "protected");
        continue;
      }
      if (ex.reason === "persistent_in_window" && endedReason === "lab_window_expired") {
        await skipAudit(vm, "persistent_in_window");
        continue;
      }
      if (dryRun) {
        report.would_stop.push({ vm_id: vm.id, reason: endedReason });
        continue;
      }

      const key = `watchdog:${vm.id}:${vm.expires_at ?? "stuck"}:soft`;
      const userId = vm.user_id ?? WATCHDOG_USER;
      const claim = await claimIdempotency(supabase, { key, userId, action: "watchdog-cleanup", correlationId });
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
        await timeline.start(SOURCE, "watchdog-cleanup", "Expired/stuck lab detected — soft stopping", {
          previous_status: vm.status,
          expires_at: vm.expires_at,
          ended_reason: endedReason,
        });

        // stuck_provisioning: cloud-check FIRST. Running → promote, never stop.
        if (endedReason === "stuck_provisioning" && vm.azure_vm_id) {
          try {
            const provider = await providerOf(supabase, vm.provider_account_id, vm.azure_vm_id);
            let promoted: { private_ip: string | null } | null = null;
            if (provider === "aws") {
              const aws = await resolveAwsRuntime(supabase, vm.provider_account_id);
              if (vm.region) aws.defaultRegion = String(vm.region);
              const desc = await describeAwsInstance(aws, vm.azure_vm_id);
              if (desc.state === "running") {
                await applyPromoteToRunning(supabase, vm.id, desc.privateIp, desc.publicIp);
                promoted = { private_ip: desc.privateIp };
              }
            } else {
              const az = await azureFor(vm.provider_account_id);
              const outcome = await reconcileProvisioningAgainstAzure(az, { azureVmId: vm.azure_vm_id, currentPrivateIp: null });
              if (outcome.kind === "promoted") {
                await applyPromoteToRunning(supabase, vm.id, outcome.private_ip, outcome.public_ip);
                promoted = { private_ip: outcome.private_ip };
              }
            }
            if (promoted) {
              await timeline.success(SOURCE, "watchdog-reconcile", "Stuck provisioning was actually running — promoted", promoted);
              const response = {
                success: true, vm_id: vm.id, cloud_stopped: false, status: "running",
                ended_reason: "reconciled_running", correlation_id: correlationId, private_ip: promoted.private_ip,
              };
              await completeIdempotency(supabase, { key, userId, action: "watchdog-cleanup", response });
              actions.push(`vm ${vm.id.slice(0, 8)}: stuck→running (instance running; no stop)`);
              continue;
            }
          } catch (e) {
            await timeline.failed(SOURCE, "cloud-reconcile", e instanceof Error ? e.message : "Cloud reconcile failed");
          }
        }

        const res = await stopVmHonest(supabase, azureFor, vm, {
          finalStatus: "deallocated",
          reason: endedReason,
          endedBy: SOURCE,
        });
        await auditSweep(supabase, {
          actorType: "watchdog", source: SOURCE, vm, action: "vm.stop",
          result: res.ok ? "stopped" : "failed", reason: endedReason,
          priorStatus: vm.status, cloudState: res.cloudState, error: res.error ?? null, correlationId,
        });

        if (!res.ok) {
          // Honest: status untouched; release the claim so the next run retries.
          await releaseIdempotency(supabase, { key, userId, action: "watchdog-cleanup" });
          await timeline.failed(SOURCE, "watchdog-cleanup", `Stop not confirmed (${res.cloudState ?? "unknown"}): ${res.error ?? ""}`);
          actions.push(`vm ${vm.id.slice(0, 8)}: stop FAILED — status left as ${vm.status}`);
          continue;
        }

        await supabase
          .from("sessions")
          .update({ status: "completed", ended_at: nowIso })
          .eq("vm_id", vm.id)
          .eq("status", "active");

        const label = vm.azure_vm_id ? extractVmName(vm.azure_vm_id) : vm.id.slice(0, 8);
        await notifyLearnerAndAdmins(supabase, {
          userId: vm.user_id,
          type: endedReason === "stuck_provisioning" ? "lab_stuck" : "lab_expired",
          title: "Lab window expired — VM deallocated",
          message: `Lab VM ${label} was soft-stopped (deallocated). Reason: ${endedReason}. Resources are held, not deleted.`,
        });

        const response = {
          success: true,
          vm_id: vm.id,
          cloud_stopped: true,
          cloud_state: res.cloudState,
          status: "deallocated",
          ended_reason: endedReason,
          correlation_id: correlationId,
        };
        await completeIdempotency(supabase, { key, userId, action: "watchdog-cleanup", response });
        await timeline.success(SOURCE, "watchdog-cleanup", "Expired lab soft-deallocated by watchdog", {
          cloud_state: res.cloudState,
          status: "deallocated",
        });
        actions.push(`vm ${vm.id.slice(0, 8)}: deallocated (cloud ${res.cloudState})`);
      } catch (e) {
        await releaseIdempotency(supabase, { key, userId, action: "watchdog-cleanup" });
        await timeline.failed(SOURCE, "watchdog-cleanup", e instanceof Error ? e.message : "Watchdog cleanup failed");
        actions.push(`vm ${vm.id.slice(0, 8)}: FAILED`);
      }
    }

    if (dryRun) {
      return jsonResponse({
        dry_run: true,
        correlation_id: correlationId,
        protected_ids_count: protectedIds.size,
        only_vm_ids: onlyVmIds,
        policy: "stop_only",
        ...report,
      });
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

    return jsonResponse({
      success: true,
      correlation_id: correlationId,
      cleaned: actions.length,
      actions,
      skipped,
      checked_at: nowIso,
      protected_ids_count: protectedIds.size,
      policy: "stop_only",
    });
  } catch (e) {
    console.error("labs-watchdog failed:", e);
    return errorResponse(e instanceof Error ? e.message : "Watchdog run failed", 500);
  }
});
