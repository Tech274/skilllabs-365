import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { corsHeadersFor, corsHeaders, requireAdmin, requireUser, requireOwnerOrAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { correlationIdFrom, ProvisioningTimeline } from "../_shared/provisioning-audit.ts";
import { claimIdempotency, completeIdempotency, idempotencyKeyFrom, releaseIdempotency } from "../_shared/idempotency.ts";
import {
  reconcileProvisioningAgainstAzure,
  applyPromoteToRunning,
} from "../_shared/azure-reconcile.ts";
import { resolveAwsRuntime, describeAwsInstance } from "../_shared/cloud-providers/aws-runtime.ts";
import { startCloudVm, RESUMABLE_VM_STATUSES } from "../_shared/cloud-providers/vm-resume.ts";
import { buildWalletSnapshot, walletBlockMessage } from "../_shared/lab-wallet.ts";
import {
  auditSweep,
  describeCloudState,
  extractVmName,
  isSweepExempt,
  makeAzureResolver,
  markStopPending,
  markVmGone,
  newDryRunReport,
  newStopPollBudget,
  parseOnlyVmIds,
  protectedVmIds,
  providerOf,
  stopAuditResult,
  stopVmHonest,
  type SweepVm,
} from "../_shared/vm-stop.ts";

const SOURCE = "cleanup-idle-labs";

const IDLE_TIMEOUT_MINUTES = 15;
const STUCK_PROVISIONING_MINUTES = 10;
const CANCEL_PENDING_WAIT_MS = 90_000;
const CANCEL_PENDING_POLL_MS = 5_000;
const VM_SWEEP_COLS = "id, azure_vm_id, status, user_id, lab_template_id, provider_account_id, region";

const TERMINATE_DISABLED = { code: "TERMINATE_DISABLED", error: "VM delete is disabled (stop-only). Use Stop." };

/** Notify learner (if any) + all admins via notifications table. */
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
  if (error) console.error("notifyLearnerAndAdmins failed:", error.message);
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
    let actionReason: string | null = null;
    let rawBody: Record<string, unknown> = {};
    try {
      rawBody = await req.json();
      action = (rawBody.action as string) || action;
      targetVmId = (rawBody.vm_id as string) || null;
      actionReason = typeof rawBody.reason === "string" && rawBody.reason.trim()
        ? (rawBody.reason as string).trim()
        : null;
    } catch { /* no body = scheduled run */ }
    const correlationId = correlationIdFrom(req);
    const dryRun = rawBody.dry_run === true;
    let onlyVmIds: string[] | null = null;
    try {
      onlyVmIds = parseOnlyVmIds(rawBody.only_vm_ids);
    } catch (e) {
      return errorResponse(e instanceof Error ? e.message : "invalid only_vm_ids", 400);
    }

    // Student-callable actions (scoped to the caller's own VM):
    //   cancel-provisioning — stop while provisioning (stop-only, never delete)
    //   learner-leave       — Leave / soft-stop: end session (wallet deduct) + deallocate, never delete
    //   start-vm            — Start-from-deallocated: resume SAME allocation (owner + wallet gate)
    // Everything else stays admin / service-role only (auto-cleanup also accepts the cron secret).
    const cronSecret = Deno.env.get("CRON_SHARED_SECRET");
    const isCron = action === "auto-cleanup" && !!cronSecret && req.headers.get("x-cron-secret") === cronSecret;
    const auth = isCron
      ? { userId: "00000000-0000-0000-0000-000000000000", isServiceRole: true, email: null, supabase: null as unknown }
      : (action === "cancel-provisioning" || action === "learner-leave" || action === "start-vm")
      ? await requireUser(req)
      : await requireAdmin(req);
    if (auth instanceof Response) return auth;
    // deno-lint-ignore no-explicit-any
    const authCtx = auth as any;

    const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;

    const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const azureFor = makeAzureResolver(supabase);
    // G2: ONE shared stop-poll budget per invocation (90s total, 30s per VM).
    const stopBudget = newStopPollBudget();
    const protectedIds = protectedVmIds({ log: true });
    const isProtected = (id: string) => protectedIds.has(String(id).toLowerCase());
    const actorType = isCron || authCtx.isServiceRole ? "cron" : "user";

    // Student-owned cancellation of a provisioning / running VM
    if (action === "cancel-provisioning") {
      if (!targetVmId) return errorResponse("vm_id required", 400);

      const { data: vm } = await supabase
        .from("virtual_machines")
        .select("id, azure_vm_id, status, user_id, lab_template_id, provider_account_id, region")
        .eq("id", targetVmId)
        .maybeSingle();
      if (!vm) return errorResponse("VM not found", 404);

      const forbidden = await requireOwnerOrAdmin(authCtx, vm.user_id);
      if (forbidden) return forbidden;

      // Protected VMs: no cloud call, no DB write, no cancel_requested_at stamp.
      if (isProtected(vm.id)) {
        await auditSweep(supabase, {
          actorId: auth.userId, actorType: "user", source: SOURCE, vm: vm as SweepVm,
          action: "vm.stop_skipped", result: "skipped", reason: "protected", priorStatus: vm.status, correlationId,
        });
        return jsonResponse({ error: "VM_PROTECTED", vm_id: vm.id }, 423);
      }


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
        await timeline.start(SOURCE, "cancel", "Cancelling lab — stopping the machine (stop-only)");
        const priorStatus = String(vm.status ?? "");
        const cancelReason = "cancel_provisioning";

        // Describe first; while EC2 is still pending, wait (5s poll, 90s max) for running.
        let cloudState = "no_instance";
        try {
          cloudState = await describeCloudState(supabase, azureFor, vm as SweepVm);
          const deadline = Date.now() + CANCEL_PENDING_WAIT_MS;
          while ((cloudState === "pending" || cloudState === "creating") && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, CANCEL_PENDING_POLL_MS));
            cloudState = await describeCloudState(supabase, azureFor, vm as SweepVm);
          }
        } catch (e) {
          console.error("cancel-provisioning: describe failed", e);
        }

        const stillPending = cloudState === "no_instance" || cloudState === "pending" || cloudState === "creating";
        const result = stillPending
          ? { ok: false, cloudState, error: "pending" }
          : await stopVmHonest(supabase, azureFor, vm as SweepVm, {
            finalStatus: "failed",
            reason: cancelReason,
            endedBy: auth.userId,
          }, stopBudget);
        if ((result as { pending?: boolean }).pending) {
          await markStopPending(supabase, targetVmId, { reason: cancelReason, by: auth.userId });
        }

        await auditSweep(supabase, {
          actorId: auth.userId,
          actorType: "user",
          source: SOURCE,
          vm: vm as SweepVm,
          action: "vm.stop",
          result: stillPending ? "failed" : stopAuditResult(result),
          reason: cancelReason,
          priorStatus,
          cloudState: result.cloudState,
          error: result.error ?? null,
          correlationId,
        });

        if (!result.ok) {
          if (stillPending) {
            const { data: cur } = await supabase
              .from("virtual_machines").select("network_info").eq("id", targetVmId).maybeSingle();
            const ni = (cur?.network_info && typeof cur.network_info === "object") ? cur.network_info : {};
            await supabase.from("virtual_machines").update({
              network_info: { ...ni, cancel_requested_at: new Date().toISOString() },
            }).eq("id", targetVmId);
          }
          await releaseIdempotency(supabase, { key: cancelKey, userId: auth.userId, action: "cancel-provisioning" });
          await timeline.failed(SOURCE, "cancel", `Stop not confirmed (${result.cloudState ?? "unknown"})`);
          return new Response(JSON.stringify({
            error: "Could not stop the machine yet",
            code: "VM_STOP_FAILED",
            detail: stillPending ? "pending" : (result.error ?? "unknown"),
            vm_id: targetVmId,
            cancel_requested: stillPending,
            correlation_id: correlationId,
          }), { status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }

        await supabase
          .from("sessions")
          .update({ ended_at: new Date().toISOString(), status: "completed" })
          .eq("vm_id", targetVmId)
          .eq("status", "active");

        const response = { success: true, action: "cancelled", stopped: true, vm_id: targetVmId, correlation_id: correlationId };
        await completeIdempotency(supabase, {
          key: cancelKey,
          userId: auth.userId,
          action: "cancel-provisioning",
          response,
        });
        await timeline.success(SOURCE, "cancel", "Lab cancelled — machine stopped");
        return jsonResponse(response);
      } catch (e) {
        await releaseIdempotency(supabase, { key: cancelKey, userId: auth.userId, action: "cancel-provisioning" });
        throw e;
      }
    }

    // Learner Leave / soft-stop: end active sessions (billable minutes deduct) +
    // deallocate the SAME allocation. Never delete. Start later remints this VM.
    if (action === "learner-leave") {
      if (!targetVmId) return errorResponse("vm_id required", 400);

      const { data: vm } = await supabase
        .from("virtual_machines")
        .select("id, azure_vm_id, status, user_id, lab_template_id, provider_account_id, region, private_ip, expires_at")
        .eq("id", targetVmId)
        .maybeSingle();
      if (!vm) return errorResponse("VM not found", 404);

      const forbidden = await requireOwnerOrAdmin(authCtx, vm.user_id);
      if (forbidden) return forbidden;

      const nowIso = new Date().toISOString();
      const nowMs = Date.now();

      // Close Guac/session rows first so wallet usage includes this Leave interval.
      await supabase
        .from("sessions")
        .update({
          ended_at: nowIso,
          status: "completed",
          disconnect_reason: "learner_leave",
        })
        .eq("vm_id", targetVmId)
        .eq("status", "active");

      const priorStatus = String(vm.status || "running");
      const live = ["running", "provisioning", "starting", "idle"].includes(priorStatus.toLowerCase());
      const leaveProtected = isProtected(vm.id);
      let stopped = !live && !leaveProtected;
      let stopDetail: string | null = null;
      const reconciled = false;
      let leaveCode: string | null = null;
      if (leaveProtected) {
        // Protected VM: no cloud call, status unchanged.
        stopped = false;
        leaveCode = "VM_PROTECTED";
        stopDetail = "protected VM — stop blocked";
        await auditSweep(supabase, {
          actorId: auth.userId, actorType: "user", source: SOURCE, vm: vm as SweepVm,
          action: "vm.stop_skipped", result: "skipped", reason: "protected", priorStatus, correlationId,
        });
      } else if (live) {
        const res = await stopVmHonest(supabase, azureFor, vm as SweepVm, {
          finalStatus: "deallocated",
          reason: "learner_leave",
          endedBy: auth.userId,
        }, stopBudget);
        if (res.pending) await markStopPending(supabase, vm.id, { reason: "learner_leave", by: auth.userId });
        stopped = res.ok;
        stopDetail = res.ok ? `cloud state=${res.cloudState}` : (res.error ?? `cloud state=${res.cloudState}`);
        if (!res.ok) {
          console.error(JSON.stringify({
            event: "learner_leave_stop_failed",
            vm_id: targetVmId,
            instance_id: vm.azure_vm_id,
            region: vm.region ?? null,
            detail: stopDetail,
          }));
        }
        await auditSweep(supabase, {
          actorId: auth.userId, actorType: "user", source: SOURCE, vm: vm as SweepVm,
          action: "vm.stop", result: stopAuditResult(res), reason: "learner_leave",
          priorStatus, cloudState: res.cloudState, error: res.error ?? null, correlationId,
        });
      }

      // Honesty gate: status is written by stopVmHonest only when the cloud confirmed.
      const hubStatus = live && stopped ? "deallocated" : priorStatus;

      let wallet = {
        allocated_minutes: 0,
        used_minutes: 0,
        remaining_minutes: 0,
        exhausted: false,
        window_ended: false,
      };
      if (vm.lab_template_id && vm.user_id) {
        const { data: tpl } = await supabase
          .from("lab_templates")
          .select("id, duration, is_persistent, end_date")
          .eq("id", vm.lab_template_id)
          .maybeSingle();
        const { data: usage } = await supabase
          .from("sessions")
          .select("started_at, ended_at")
          .eq("user_id", vm.user_id)
          .eq("lab_template_id", vm.lab_template_id)
          .limit(500);
        if (tpl) {
          const snap = buildWalletSnapshot({
            duration: tpl.duration,
            endDate: tpl.end_date,
            isPersistent: tpl.is_persistent,
            sessions: usage ?? [],
            nowMs,
          });
          wallet = {
            allocated_minutes: snap.allocatedMinutes,
            used_minutes: snap.usedMinutes,
            remaining_minutes: snap.remainingMinutes,
            exhausted: snap.exhausted,
            window_ended: snap.windowEnded,
          };
        }
      }

      console.log(JSON.stringify({
        event: "learner_leave",
        vm_id: targetVmId,
        actor: auth.userId,
        stopped,
        cloud_stop_ok: stopped,
        reconciled,
        stop_detail: stopDetail,
        hub_status: hubStatus,
        prior_status: priorStatus,
        region: vm.region ?? null,
        instance_id: vm.azure_vm_id ?? null,
        wallet,
      }));

      return jsonResponse({
        success: true,
        action: "learner-leave",
        vm_id: targetVmId,
        status: hubStatus,
        soft_stop: true,
        deleted: false,
        cloud_stop_ok: stopped,
        stop_detail: stopDetail,
        ...(leaveCode ? { code: leaveCode } : {}),
        wallet,
        correlation_id: correlationId,
      });
    }

    // Handle targeted stop/delete actions
    if ((action === "stop-vm" || action === "delete-vm" || action === "start-vm") && targetVmId) {
      const { data: vm } = await supabase
        .from("virtual_machines")
        .select("id, azure_vm_id, status, provider_account_id, region, private_ip, expires_at, user_id, lab_template_id")
        .eq("id", targetVmId)
        .maybeSingle();

      if (!vm) {
        return new Response(JSON.stringify({ error: "VM not found" }), {
          status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // Start-from-deallocated: power the SAME allocation back on (never provision a new VM).
      // Learner (owner) may resume when wallet allows; admin may start any VM.
      if (action === "start-vm") {
        const forbidden = await requireOwnerOrAdmin(authCtx, (vm as { user_id?: string | null }).user_id);
        if (forbidden) return forbidden;

        const status = String(vm.status || "").toLowerCase();
        if (!(RESUMABLE_VM_STATUSES as readonly string[]).includes(status)) {
          return new Response(JSON.stringify({
            error: `VM status "${vm.status}" is not startable (need stopped/deallocated)`,
            vm_id: targetVmId,
            status: vm.status,
          }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        if (!vm.azure_vm_id) {
          return new Response(JSON.stringify({ error: "VM has no cloud instance id", vm_id: targetVmId }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }

        // Admin / service-role override skips the wallet gate. Learners must pass
        // the same LAB_MINUTES_EXHAUSTED / LAB_WINDOW_ENDED checks as provision-lab.
        // Eligibility: own deallocated/stopped VM when template is_persistent OR
        // wallet remaining + window open (walletBlockMessage covers both).
        let isPlatformAdmin = auth.isServiceRole;
        if (!isPlatformAdmin) {
          const { data: adminFlag } = await supabase.rpc("is_platform_admin", { _user_id: auth.userId });
          isPlatformAdmin = adminFlag === true;
        }
        if (!isPlatformAdmin) {
          const labTemplateId = (vm as { lab_template_id?: string | null }).lab_template_id;
          const ownerUserId = (vm as { user_id?: string | null }).user_id;
          if (!labTemplateId || !ownerUserId) {
            return new Response(JSON.stringify({
              error: "VM is missing lab template or owner — cannot evaluate Start wallet gate",
              vm_id: targetVmId,
              code: "START_WALLET_CONTEXT_MISSING",
            }), {
              status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          const { data: tpl } = await supabase
            .from("lab_templates")
            .select("id, duration, is_persistent, end_date")
            .eq("id", labTemplateId)
            .maybeSingle();
          if (!tpl) {
            return new Response(JSON.stringify({
              error: "Lab template not found for this VM",
              vm_id: targetVmId,
            }), {
              status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          const { data: usage } = await supabase
            .from("sessions")
            .select("started_at, ended_at")
            .eq("user_id", ownerUserId)
            .eq("lab_template_id", labTemplateId)
            .limit(500);
          const snap = buildWalletSnapshot({
            duration: tpl.duration,
            endDate: tpl.end_date,
            isPersistent: tpl.is_persistent,
            sessions: usage ?? [],
          });
          const blocked = walletBlockMessage(snap);
          // Same gate as provision-lab: LAB_WINDOW_ENDED / LAB_MINUTES_EXHAUSTED.
          // Soft-stop never purged the VM — Start is simply refused until Ops extends.
          if (blocked) {
            return new Response(JSON.stringify({
              error: blocked.error,
              code: blocked.code,
              vm_id: targetVmId,
              wallet: {
                allocated_minutes: snap.allocatedMinutes,
                used_minutes: snap.usedMinutes,
                remaining_minutes: snap.remainingMinutes,
                exhausted: snap.exhausted,
                window_ended: snap.windowEnded,
              },
            }), {
              status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          // Eligibility for learners: is_persistent OR wallet remaining (window open).
          // walletBlockMessage already enforced window/exhausted; remaining>0 (or
          // unmetered duration=0) covers the non-persistent same-VM resume case.
          const remainingOk = snap.remainingMinutes > 0 || snap.allocatedMinutes === 0;
          if (!Boolean(tpl.is_persistent) && !remainingOk) {
            return new Response(JSON.stringify({
              error:
                `Lab minutes used up (${snap.allocatedMinutes} allocated, ${snap.usedMinutes} used, 0 remaining). Start is blocked until more minutes are granted. Your lab machine is held (not deleted).`,
              code: "LAB_MINUTES_EXHAUSTED",
              vm_id: targetVmId,
            }), {
              status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
        }

        const provider = await providerOf(supabase, vm.provider_account_id);
        const started = await startCloudVm(supabase, provider, {
          id: vm.id,
          status: vm.status,
          azure_vm_id: vm.azure_vm_id,
          private_ip: vm.private_ip ?? null,
          provider_account_id: vm.provider_account_id ?? null,
          expires_at: vm.expires_at ?? null,
          region: vm.region ?? null,
        });
        if (!started.ok) {
          console.error(JSON.stringify({
            event: "vm_start_rejected",
            vm_id: targetVmId,
            provider,
            region: vm.region ?? null,
            instance_id: vm.azure_vm_id,
            detail: started.detail ?? null,
            aws_state: started.awsState ?? null,
            ghost: started.ghost === true,
          }));
          // P0a: Ghost Hub reconcile — DescribeInstances NotFound → mark failed,
          // never leave Admin Start retrying StartInstances on a missing EC2.
          // Does NOT call TerminateInstances (Guacs / live fleet untouched).
          if (started.ghost || started.awsState === "not-found") {
            // G1: routed through the shared vm-stop helper (no direct status write).
            await markVmGone(supabase, vm as SweepVm, {
              cloudState: "not-found", reason: "ghost_instance_not_found", endedBy: auth.userId,
            });
            console.log(JSON.stringify({
              event: "vm_ghost_reconciled",
              vm_id: targetVmId,
              instance_id: vm.azure_vm_id,
              actor: auth.userId,
              hub_status: "failed",
            }));
            return new Response(JSON.stringify({
              error: "Cloud instance no longer exists (ghost Hub row reconciled to failed)",
              code: "GHOST_INSTANCE",
              vm_id: targetVmId,
              detail: started.detail ?? "InvalidInstanceID.NotFound",
              aws_state: started.awsState ?? "not-found",
              provider,
              region: vm.region ?? null,
              reconciled_status: "failed",
            }), {
              status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({
            error: "Cloud start rejected",
            code: "CLOUD_START_REJECTED",
            vm_id: targetVmId,
            detail: started.detail ?? "unknown cloud start failure",
            aws_state: started.awsState ?? null,
            provider,
            region: vm.region ?? null,
          }), {
            status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        // Refresh AWS public_ip after Start (ephemeral public IP changes on
        // Stop→Start). Describe may still be pending; check-vm-status promote
        // re-writes when Running.
        const ipPatch: Record<string, unknown> = {};
        if (provider === "aws" && vm.azure_vm_id) {
          try {
            const awsRt = await resolveAwsRuntime(supabase, vm.provider_account_id);
            if (vm.region) awsRt.defaultRegion = String(vm.region);
            const desc = await describeAwsInstance(awsRt, vm.azure_vm_id);
            // If describe races into NotFound after Start accepted, reconcile ghost —
            // never leave Hub as "starting" on a missing EC2.
            if (desc.state === "not-found") {
              await markVmGone(supabase, vm as SweepVm, {
                cloudState: "not-found", reason: "ghost_instance_not_found", endedBy: auth.userId,
              });
              return new Response(JSON.stringify({
                error: "Cloud instance no longer exists (ghost Hub row reconciled to failed)",
                code: "GHOST_INSTANCE",
                vm_id: targetVmId,
                detail: `InvalidInstanceID.NotFound after Start: ${vm.azure_vm_id}`,
                aws_state: "not-found",
                provider,
                region: vm.region ?? null,
                reconciled_status: "failed",
              }), {
                status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" },
              });
            }
            if (desc.privateIp) ipPatch.private_ip = desc.privateIp;
            if (desc.publicIp) ipPatch.public_ip = desc.publicIp;
          } catch (e) {
            console.error("start-vm AWS IP refresh failed:", e);
          }
        }
        // P0c: reset expires_at on remint from template.duration (non-persistent).
        const expiresPatch: Record<string, unknown> = {};
        const remintTplId = (vm as { lab_template_id?: string | null }).lab_template_id;
        if (remintTplId) {
          const { data: remintTpl } = await supabase
            .from("lab_templates")
            .select("duration, is_persistent")
            .eq("id", remintTplId)
            .maybeSingle();
          if (remintTpl && !remintTpl.is_persistent && Number(remintTpl.duration) > 0) {
            expiresPatch.expires_at = new Date(
              Date.now() + Number(remintTpl.duration) * 60 * 1000,
            ).toISOString();
          }
        }
        await supabase.from("virtual_machines").update({
          status: "starting",
          ended_by: null,
          ended_reason: null,
          ended_at: null,
          ...ipPatch,
          ...expiresPatch,
        }).eq("id", targetVmId);
        const startReason = actionReason || (isPlatformAdmin ? "admin_start" : "learner_start");
        console.log(JSON.stringify({
          event: "vm_start",
          vm_id: targetVmId,
          actor: auth.userId,
          region: vm.region ?? null,
          provider,
          reason: startReason,
          admin_override: isPlatformAdmin,
        }));
        return new Response(JSON.stringify({
          success: true,
          action: "started",
          vm_id: targetVmId,
          status: "starting",
          reminted: true,
          reason: startReason,
        }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      if (action === "delete-vm") {
        await auditSweep(supabase, {
          actorId: auth.userId, actorType: "user", source: SOURCE, vm: vm as SweepVm,
          action: "vm.terminate_blocked", result: "blocked", reason: actionReason || "admin_delete",
          priorStatus: vm.status, correlationId,
        });
        return new Response(JSON.stringify({ ...TERMINATE_DISABLED, vm_id: targetVmId }), {
          status: 410, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      if (action === "stop-vm") {
        const stopReason = actionReason || "admin_stop";
        if (isProtected(vm.id)) {
          await auditSweep(supabase, {
            actorId: auth.userId, actorType: "user", source: SOURCE, vm: vm as SweepVm,
            action: "vm.stop_skipped", result: "skipped", reason: "protected", priorStatus: vm.status, correlationId,
          });
          return new Response(JSON.stringify({
            error: "Protected VM — stop blocked", code: "VM_PROTECTED", vm_id: targetVmId,
          }), { status: 423, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        const res = await stopVmHonest(supabase, azureFor, vm as SweepVm, {
          finalStatus: "deallocated",
          reason: stopReason,
          endedBy: auth.userId,
        }, stopBudget);
        if (res.pending) await markStopPending(supabase, vm.id, { reason: stopReason, by: auth.userId });
        await auditSweep(supabase, {
          actorId: auth.userId, actorType: "user", source: SOURCE, vm: vm as SweepVm,
          action: "vm.stop", result: stopAuditResult(res), reason: stopReason,
          priorStatus: vm.status, cloudState: res.cloudState, error: res.error ?? null, correlationId,
        });
        console.log(JSON.stringify({ event: "vm_stop", vm_id: targetVmId, actor: auth.userId, reason: stopReason, ok: res.ok, cloud_state: res.cloudState }));
        if (!res.ok) {
          return new Response(JSON.stringify({
            error: "Cloud stop not confirmed", code: "VM_STOP_FAILED", vm_id: targetVmId,
            detail: res.error ?? `cloud state=${res.cloudState}`, cloud_state: res.cloudState,
          }), { status: 502, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        await supabase
          .from("sessions")
          .update({ ended_at: new Date().toISOString(), status: "completed" })
          .eq("vm_id", targetVmId)
          .eq("status", "active");
        return new Response(JSON.stringify({ success: true, action: "stopped", vm_id: targetVmId, cloud_state: res.cloudState }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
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
    // purge-failed: stop-only platform — no cloud call, no row delete.
    if (action === "purge-failed") {
      await auditSweep(supabase, {
        actorId: auth.userId, actorType: "user", source: SOURCE,
        vm: { id: "00000000-0000-0000-0000-000000000000", azure_vm_id: null },
        action: "vm.terminate_blocked", result: "blocked", reason: "purge_failed", correlationId,
      });
      return new Response(JSON.stringify(TERMINATE_DISABLED), {
        status: 410, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const now = new Date();
    const nowMs = now.getTime();
    const idleCutoff = new Date(nowMs - IDLE_TIMEOUT_MINUTES * 60 * 1000).toISOString();
    const stuckCutoff = new Date(nowMs - STUCK_PROVISIONING_MINUTES * 60 * 1000).toISOString();
    const results: string[] = [];
    const report = newDryRunReport();
    const handled = new Set<string>();
    // deno-lint-ignore no-explicit-any
    const scope = (q: any, col = "id") => (onlyVmIds ? q.in(col, onlyVmIds) : q);
    const selectFailed = (path: string, error: { message?: string } | null) => {
      if (error) {
        report.would_fail_select.push({ path, error: error.message ?? String(error) });
        results.push(`${path}: select failed — ${error.message ?? error}`);
        return true;
      }
      return false;
    };
    const skipAudit = async (vm: SweepVm, reason: string) => {
      report.would_skip.push({ vm_id: vm.id, reason });
      await auditSweep(supabase, {
        actorType: actorType as "cron" | "user", actorId: isCron ? null : auth.userId, source: SOURCE, vm,
        action: "vm.stop_skipped", result: "skipped", reason, priorStatus: vm.status, correlationId, dryRun,
      });
    };
    /** Honest stop + audit. Returns ok. dry_run → records would_stop, zero writes. */
    const sweepStop = async (
      vm: SweepVm,
      reason: string,
      finalStatus: "deallocated" | "failed" = "deallocated",
    ): Promise<boolean> => {
      if (dryRun) {
        report.would_stop.push({ vm_id: vm.id, reason });
        return false;
      }
      const res = await stopVmHonest(supabase, azureFor, vm, { finalStatus, reason, endedBy: SOURCE }, stopBudget);
      if (res.pending) await markStopPending(supabase, vm.id, { reason, by: SOURCE });
      await auditSweep(supabase, {
        actorType: actorType as "cron" | "user", actorId: isCron ? null : auth.userId, source: SOURCE, vm,
        action: "vm.stop", result: stopAuditResult(res), reason,
        priorStatus: vm.status, cloudState: res.cloudState, error: res.error ?? null, correlationId,
      });
      if (!res.ok) {
        results.push(`VM ${vm.id.slice(0, 8)} (${reason}): stop FAILED — status left as ${vm.status} [${(res.error ?? res.cloudState ?? "").slice(0, 120)}]`);
      }
      return res.ok;
    };

    // 1. Idle sessions (15+ min since last activity).
    const { data: idleSessions, error: idleErr } = await scope(
      supabase
        .from("sessions")
        .select("id, vm_id, started_at, idle_minutes, last_activity_at")
        .eq("status", "active")
        .is("ended_at", null)
        .lt("last_activity_at", idleCutoff),
      "vm_id",
    );
    selectFailed("idle_sessions", idleErr);

    for (const session of idleSessions ?? []) {
      let vm: SweepVm | null = null;
      if (session.vm_id) {
        const { data, error } = await supabase
          .from("virtual_machines").select(VM_SWEEP_COLS).eq("id", session.vm_id).maybeSingle();
        if (selectFailed(`idle_vm:${session.vm_id}`, error)) continue;
        vm = data as SweepVm | null;
      }
      // Exemption FIRST — protected VMs are fully hands-off (no session end).
      const ex = vm ? await isSweepExempt(supabase, vm, nowMs) : { exempt: false };
      if (vm && ex.reason === "protected") {
        await skipAudit(vm, "protected");
        continue;
      }
      if (!dryRun) {
        await supabase
          .from("sessions")
          .update({ ended_at: now.toISOString(), status: "completed", disconnect_reason: "idle_timeout" })
          .eq("id", session.id);
        await supabase.from("session_events").insert({
          session_id: session.id,
          event_type: "idle_timeout",
          event_data: { reason: "idle_timeout", ended_by: "cleanup-idle-labs" },
        });
      }
      if (!vm) continue;
      handled.add(vm.id);
      if (ex.reason === "persistent_in_window") {
        await skipAudit(vm, "persistent_in_window");
        results.push(`Idle session ${session.id}: ended (persistent in window — VM kept running)`);
        continue;
      }
      if (!vm.azure_vm_id) continue;
      if (await sweepStop(vm, "idle_timeout")) {
        results.push(`Idle session ${session.id}: deallocated VM ${vm.azure_vm_id}`);
      }
    }

    // 2. Orphan VMs: running with no active session.
    const { data: orphanVMs, error: orphanErr } = await scope(
      supabase.from("virtual_machines").select(VM_SWEEP_COLS).eq("status", "running").not("azure_vm_id", "is", null),
    );
    selectFailed("orphan_vms", orphanErr);
    const activeSessionVmIds = new Set<string>();
    const { data: activeSessions } = await supabase
      .from("sessions").select("vm_id").eq("status", "active").is("ended_at", null);
    (activeSessions ?? []).forEach((s: { vm_id: string | null }) => { if (s.vm_id) activeSessionVmIds.add(s.vm_id); });

    for (const vm of (orphanVMs ?? []) as SweepVm[]) {
      if (activeSessionVmIds.has(vm.id) || handled.has(vm.id) || !vm.azure_vm_id) continue;
      const ex = await isSweepExempt(supabase, vm, nowMs);
      if (ex.exempt) {
        await skipAudit(vm, ex.reason!);
        continue;
      }
      handled.add(vm.id);
      if (await sweepStop(vm, "orphan_no_session")) results.push(`Orphan VM ${vm.azure_vm_id}: deallocated`);
    }

    // 3. expires_at passed — soft path only (deallocate + notify). Never delete.
    const { data: expiredVMs, error: expErr } = await scope(
      supabase
        .from("virtual_machines")
        .select(`${VM_SWEEP_COLS}, expires_at`)
        .in("status", ["running", "provisioning", "starting"])
        .lt("expires_at", now.toISOString()),
    );
    selectFailed("expired_vms", expErr);

    for (const vm of (expiredVMs ?? []) as SweepVm[]) {
      if (handled.has(vm.id)) continue;
      const ex = await isSweepExempt(supabase, vm, nowMs);
      if (ex.exempt) {
        await skipAudit(vm, ex.reason!);
        continue;
      }
      handled.add(vm.id);
      const label = vm.azure_vm_id ? extractVmName(vm.azure_vm_id) : vm.id.slice(0, 8);
      if (!(await sweepStop(vm, "lab_window_expired"))) continue;
      await supabase
        .from("sessions")
        .update({ ended_at: now.toISOString(), status: "completed", disconnect_reason: "lab_window_expired" })
        .eq("vm_id", vm.id)
        .eq("status", "active");
      await notifyLearnerAndAdmins(supabase, {
        userId: vm.user_id,
        type: "lab_expired",
        title: "Lab window expired — VM deallocated",
        message: `Lab VM ${label} reached expires_at and was soft-stopped (deallocated). Resources are held, not deleted. Contact an admin to resume or purge.`,
      });
      results.push(`Expired VM ${label}: deallocated (soft)`);
    }

    // 3a-wallet. Wallet soft-expiry: end_date EOD IST passed OR minutes exhausted.
    try {
      const { data: liveVMs, error: liveErr } = await scope(
        supabase
          .from("virtual_machines")
          .select(VM_SWEEP_COLS)
          .in("status", ["running", "provisioning", "starting", "idle"])
          .not("lab_template_id", "is", null)
          .limit(200),
      );
      selectFailed("wallet_vms", liveErr);

      for (const vm of (liveVMs ?? []) as SweepVm[]) {
        if (handled.has(vm.id)) continue;
        // Exemption FIRST — before any session end, notify or cloud call.
        const ex = await isSweepExempt(supabase, vm, nowMs);
        if (ex.reason === "protected") {
          await skipAudit(vm, "protected");
          continue;
        }
        if (ex.reason === "persistent_in_window") continue; // wallet OK → nothing to do

        const { data: tpl } = await supabase
          .from("lab_templates")
          .select("id, name, duration, is_persistent, end_date")
          .eq("id", vm.lab_template_id)
          .maybeSingle();
        if (!tpl) continue;
        const { data: usage } = vm.user_id
          ? await supabase.from("sessions").select("started_at, ended_at")
            .eq("user_id", vm.user_id).eq("lab_template_id", tpl.id).limit(500)
          : { data: [] };
        // Wallet soft-expiry applies to any template with an end date / allocation.
        const snap = buildWalletSnapshot({
          duration: tpl.duration,
          endDate: tpl.end_date,
          isPersistent: true,
          sessions: usage ?? [],
          nowMs,
        });
        const windowEnded = snap.windowEnded;
        const exhausted = snap.exhausted;
        const allocated = snap.allocatedMinutes;
        if (!windowEnded && !exhausted) continue;

        handled.add(vm.id);
        const reason = windowEnded ? "lab_window_expired" : "lab_minutes_exhausted";
        const label = vm.azure_vm_id ? extractVmName(vm.azure_vm_id) : vm.id.slice(0, 8);
        if (!(await sweepStop(vm, reason))) continue;
        await supabase
          .from("sessions")
          .update({ ended_at: now.toISOString(), status: "completed", disconnect_reason: reason })
          .eq("vm_id", vm.id)
          .eq("status", "active");
        await notifyLearnerAndAdmins(supabase, {
          userId: vm.user_id,
          type: windowEnded ? "lab_expired" : "lab_minutes_exhausted",
          title: windowEnded ? "Lab window ended — VM deallocated" : "Lab minutes used up — VM deallocated",
          message: windowEnded
            ? `Lab ${tpl.name} reached its end date (EOD IST). VM ${label} was deallocated. Resources are held, not deleted.`
            : `Lab ${tpl.name} used all ${allocated} allocated minutes. VM ${label} was deallocated. Resources are held, not deleted.`,
        });
        results.push(`Wallet soft-expiry ${label}: ${windowEnded ? "window ended" : "minutes exhausted"} → deallocated`);
      }
    } catch (e) {
      console.error("Wallet soft-expiry sweep failed:", e);
    }

    // 3b. Pre-expiry warning (T-15m): notify learner+admins once per lab window.
    if (!dryRun) {
      try {
        const warnHorizon = new Date(nowMs + 15 * 60 * 1000).toISOString();
        const { data: soonExpiring } = await scope(
          supabase
            .from("virtual_machines")
            .select("id, user_id, azure_vm_id, expires_at")
            .in("status", ["running", "provisioning", "starting"])
            .not("expires_at", "is", null)
            .gt("expires_at", now.toISOString())
            .lte("expires_at", warnHorizon)
            .is("expiry_warned_at", null)
            .limit(100),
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
          await supabase.from("virtual_machines").update({ expiry_warned_at: now.toISOString() }).eq("id", vm.id);
          results.push(`Pre-expiry warn: ${label}`);
        }
      } catch (e) {
        console.error("Pre-expiry T-15m warn failed:", e);
      }
    }

    // 4a. Pending cancels: network_info.cancel_requested_at set → stop once the
    // instance is running/stopping. Stuck honors protected only.
    const { data: cancelVMs, error: cancelErr } = await scope(
      supabase
        .from("virtual_machines")
        .select(`${VM_SWEEP_COLS}, network_info`)
        .in("status", ["provisioning", "starting", "running"])
        .not("network_info->>cancel_requested_at", "is", null)
        .limit(50),
    );
    selectFailed("cancel_requested_vms", cancelErr);
    for (const vm of (cancelVMs ?? []) as SweepVm[]) {
      handled.add(vm.id);
      if (isProtected(vm.id)) {
        await skipAudit(vm, "protected");
        continue;
      }
      let state = "unknown";
      try {
        state = await describeCloudState(supabase, azureFor, vm);
      } catch (e) {
        console.error("cancel-requested describe failed", e);
      }
      if (!["running", "stopping", "stopped", "deallocating", "deallocated"].includes(state)) {
        results.push(`Cancel-requested VM ${vm.id.slice(0, 8)}: cloud ${state} — waiting`);
        continue;
      }
      if (await sweepStop(vm, "cancel_provisioning", "failed")) {
        results.push(`Cancel-requested VM ${vm.id.slice(0, 8)}: stopped → failed`);
      }
    }

    // 4. Stuck 'provisioning' (10+ min): cloud-check FIRST. Running → promote.
    const { data: stuckVMs, error: stuckErr } = await scope(
      supabase
        .from("virtual_machines")
        .select(`${VM_SWEEP_COLS}, created_at, private_ip`)
        .eq("status", "provisioning")
        .lt("created_at", stuckCutoff),
    );
    selectFailed("stuck_vms", stuckErr);

    for (const vm of (stuckVMs ?? []) as Array<SweepVm & { created_at: string; private_ip: string | null }>) {
      if (handled.has(vm.id)) continue;
      if (isProtected(vm.id)) {
        await skipAudit(vm, "protected");
        continue;
      }
      let promoted = false;
      if (vm.azure_vm_id && dryRun) {
        // G7: Describe first (read-only) so would_stop matches the real run.
        try {
          const st = await describeCloudState(supabase, azureFor, vm);
          if (st === "running") { report.would_skip.push({ vm_id: vm.id, reason: "cloud_running_would_promote" }); continue; }
          if (["terminated", "shutting-down", "not-found", "failed"].includes(st)) {
            report.would_skip.push({ vm_id: vm.id, reason: `cloud_${st}_would_mark_failed` }); continue;
          }
        } catch (e) {
          report.would_skip.push({ vm_id: vm.id, reason: `describe_failed: ${e instanceof Error ? e.message : e}` }); continue;
        }
      }
      if (vm.azure_vm_id && !dryRun) {
        try {
          const provider = await providerOf(supabase, vm.provider_account_id, vm.azure_vm_id);
          if (provider === "aws") {
            const aws = await resolveAwsRuntime(supabase, vm.provider_account_id);
            if (vm.region) aws.defaultRegion = String(vm.region);
            const desc = await describeAwsInstance(aws, vm.azure_vm_id);
            if (desc.state === "running") {
              await applyPromoteToRunning(supabase, vm.id, desc.privateIp, desc.publicIp);
              promoted = true;
              results.push(`Stuck provisioning VM ${vm.id.substring(0, 8)}: AWS running → promoted to running (no stop)`);
            } else if (await markVmGone(supabase, vm, {
              cloudState: desc.state,
              reason: desc.state === "not-found" ? "ghost_instance_not_found" : "stuck_provisioning",
              endedBy: SOURCE,
            })) {
              results.push(`Stuck provisioning VM ${vm.id.substring(0, 8)}: AWS ${desc.state} → marked failed`);
              continue;
            }
          } else {
            const az = await azureFor(vm.provider_account_id);
            const outcome = await reconcileProvisioningAgainstAzure(az, {
              azureVmId: vm.azure_vm_id,
              currentPrivateIp: vm.private_ip ?? null,
            });
            if (outcome.kind === "promoted") {
              await applyPromoteToRunning(supabase, vm.id, outcome.private_ip, outcome.public_ip);
              promoted = true;
              results.push(`Stuck provisioning VM ${vm.id.substring(0, 8)}: Azure Running → promoted to running (no dealloc)`);
            } else if (outcome.kind === "mapped" && outcome.status === "failed" &&
              await markVmGone(supabase, vm, { cloudState: "failed", reason: "stuck_provisioning", endedBy: SOURCE })) {
              results.push(`Stuck provisioning VM ${vm.id.substring(0, 8)}: Azure failed → marked failed`);
              continue;
            }
          }
        } catch (e) {
          console.error("stuck provisioning cloud reconcile failed", e);
        }
      }
      if (promoted) continue;

      if (await sweepStop(vm, "stuck_provisioning", "failed")) {
        await supabase
          .from("sessions")
          .update({ ended_at: now.toISOString(), status: "completed" })
          .eq("vm_id", vm.id)
          .eq("status", "active");
        results.push(`Stuck provisioning VM ${vm.id.substring(0, 8)}: stopped → failed (created ${vm.created_at})`);
      }
    }

    if (dryRun) {
      return jsonResponse({
        success: true,
        dry_run: true,
        protected_ids_count: protectedIds.size,
        only_vm_ids: onlyVmIds,
        ...report,
      });
    }
    // G4: scoped runs (only_vm_ids) skip fleet sections 5–7.
    if (onlyVmIds) {
      return jsonResponse({
        success: true, scoped: true, only_vm_ids: onlyVmIds, actions_taken: results.length,
        details: results, protected_ids_count: protectedIds.size, skipped_sections: ["quota_notify", "guac_orphan_cleanup", "access_sessions_expiry"],
      });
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
        .select("id, vm_id, guac_connection_id, guac_username")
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

            // G5: never remove Guac state for protected VMs or VMs with an active Hub session.
            const orphanVmIds = [...new Set(orphanGuacSessions.map((s: { vm_id: string | null }) => s.vm_id).filter(Boolean))];
            const activeVmIds = new Set<string>();
            if (orphanVmIds.length) {
              const { data: act } = await supabase.from("sessions").select("vm_id").eq("status", "active").in("vm_id", orphanVmIds);
              for (const a of act ?? []) if (a.vm_id) activeVmIds.add(a.vm_id);
            }
            let cleaned = 0;
            let keptProtected = 0;
            let keptActive = 0;
            for (const s of orphanGuacSessions) {
              if (s.vm_id && isProtected(s.vm_id)) { keptProtected++; continue; }
              if (s.vm_id && activeVmIds.has(s.vm_id)) { keptActive++; continue; }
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
            console.log(JSON.stringify({ event: "guac_orphan_cleanup", removed: cleaned, kept_protected: keptProtected, kept_active: keptActive }));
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
        protected_ids_count: protectedIds.size,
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
