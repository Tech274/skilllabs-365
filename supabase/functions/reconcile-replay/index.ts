// Admin incident replay.
//
// Re-runs the last recorded reconcile / resolve sequence for one lab (or access
// template) inside a strict read-only sandbox: every provider call is a
// describe/evaluate, nothing is written to the cloud or to the lab tables. The
// observed result is diffed against the recorded reconcile_audit_trail so an
// admin can see whether the incident still reproduces.
import { corsHeadersFor, requireAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import { resolveAzureRuntime } from "../_shared/cloud-providers/azure-runtime.ts";
import {
  awsStateToVmStatus,
  describeInstance,
  normalizeAwsRegion,
  resolveAwsRuntime,
} from "../_shared/cloud-providers/aws-runtime.ts";
import { azureStatusToVmStatus } from "../_shared/vm-state.ts";
import { evaluateTemplateReadiness } from "../_shared/template-readiness.ts";
import { classifyCause, readReconcileTrail } from "../_shared/reconcile-trail.ts";
import { recordAudit } from "../_shared/admin-audit.ts";
import { correlationIdFrom } from "../_shared/provisioning-audit.ts";

interface ReplayStep {
  step: string;
  recorded_outcome: string | null;
  recorded_state: string | null;
  recorded_error: string | null;
  observed_outcome: string;
  observed_state: string | null;
  observed_error: string | null;
  matches: boolean;
  note: string;
}

async function azureToken(tenantId: string, clientId: string, clientSecret: string): Promise<string> {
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

Deno.serve(async (req) => {
  const cors = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });

  try {
    const auth = await requireAdmin(req);
    if (auth instanceof Response) return auth;

    const body = await req.json().catch(() => ({}));
    const vmId = body.vm_id ? String(body.vm_id) : null;
    const templateId = body.template_id ? String(body.template_id) : null;
    if (!vmId && !templateId) return errorResponse("vm_id or template_id is required", 400);

    const admin = serviceClient();
    const correlationId = correlationIdFrom(req);
    const steps: ReplayStep[] = [];

    // Recorded sequence: the newest transitions for this lab, oldest-first.
    const recorded = (await readReconcileTrail(admin, { vmId, limit: 25 })).reverse() as Record<string, unknown>[];
    const lastFor = (step: string) =>
      [...recorded].reverse().find((r) => String(r.step) === step) ?? null;

    if (vmId) {
      const { data: vm } = await admin
        .from("virtual_machines")
        .select("id, provider, region, status, azure_vm_id, provider_account_id, expires_at, lab_templates(name)")
        .eq("id", vmId)
        .maybeSingle();
      if (!vm) return errorResponse("Lab not found", 404);

      const provider = (vm.provider ?? "azure") as string;
      const recordedStep = lastFor(provider === "aws" ? "reconcile-aws" : "reconcile");

      let observedState: string | null = null;
      let observedError: string | null = null;
      let observedOutcome = "succeeded";

      try {
        if (!vm.azure_vm_id) {
          observedOutcome = "skipped";
          observedError = "No cloud instance id recorded for this lab";
        } else if (provider === "aws") {
          const runtime = await resolveAwsRuntime(admin, vm.provider_account_id);
          const instance = await describeInstance(
            runtime,
            vm.azure_vm_id,
            normalizeAwsRegion(vm.region) || runtime.region,
          );
          observedState = instance ? awsStateToVmStatus(instance.state) : "terminated";
        } else if (provider === "azure") {
          const rt = await resolveAzureRuntime(admin, vm.provider_account_id);
          const token = await azureToken(rt.tenantId, rt.clientId, rt.clientSecret);
          const name = vm.azure_vm_id.includes("/") ? vm.azure_vm_id.split("/").pop() : vm.azure_vm_id;
          const res = await fetch(
            `https://management.azure.com/subscriptions/${rt.subscriptionId}/resourceGroups/${rt.resourceGroup}`
            + `/providers/Microsoft.Compute/virtualMachines/${name}/instanceView?api-version=2024-03-01`,
            { headers: { Authorization: `Bearer ${token}` } },
          );
          if (res.status === 404) observedState = "failed";
          else if (!res.ok) throw new Error(`Azure instanceView failed: ${res.status}`);
          else observedState = azureStatusToVmStatus((await res.json()).statuses || []) ?? null;
        } else {
          observedOutcome = "skipped";
          observedError = `No reconcile adapter for provider ${provider}`;
        }
      } catch (e) {
        observedOutcome = "failed";
        observedError = e instanceof Error ? e.message : String(e);
      }

      const recordedState = (recordedStep?.to_state as string) ?? null;
      const recordedOutcome = (recordedStep?.outcome as string) ?? null;
      steps.push({
        step: provider === "aws" ? "reconcile-aws" : "reconcile",
        recorded_outcome: recordedOutcome,
        recorded_state: recordedState,
        recorded_error: (recordedStep?.error_message as string) ?? null,
        observed_outcome: observedOutcome,
        observed_state: observedState,
        observed_error: observedError,
        matches: recordedOutcome === observedOutcome && recordedState === observedState,
        note: observedOutcome === "failed"
          ? `Incident still reproduces (${classifyCause(observedError)})`
          : recordedOutcome === "failed"
            ? "Incident no longer reproduces — the reconcile step now succeeds"
            : "Reconcile step behaves as recorded",
      });
    }

    // Resolve replay: re-evaluate template readiness without notifying learners.
    const replayTemplateId = templateId;
    if (replayTemplateId) {
      const readiness = await evaluateTemplateReadiness(admin, replayTemplateId);
      if (!readiness) return errorResponse("Template not found", 404);
      const { data: lastResolve } = await admin
        .from("admin_audit_logs")
        .select("outcome, message, changes, created_at")
        .in("action", ["template.readiness_resolved", "template.readiness_resolve_failed"])
        .eq("entity_id", replayTemplateId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      const recordedOutcome = lastResolve?.outcome === "success" ? "succeeded" : lastResolve ? "failed" : null;
      const observedOutcome = readiness.ready ? "succeeded" : "failed";
      steps.push({
        step: "resolve-revalidate",
        recorded_outcome: recordedOutcome,
        recorded_state: recordedOutcome === "succeeded" ? "ready" : recordedOutcome ? "blocked" : null,
        recorded_error: lastResolve?.message ?? null,
        observed_outcome: observedOutcome,
        observed_state: readiness.ready ? "ready" : "blocked",
        observed_error: readiness.blockers.map((b) => b.field).join(", ") || null,
        matches: recordedOutcome === observedOutcome,
        note: readiness.ready
          ? "Bindings now validate — learners can generate access"
          : `Still blocked on: ${readiness.blockers.map((b) => b.field).join(", ") || "unknown"}`,
      });
    }

    const drift = steps.filter((s) => !s.matches).length;

    await recordAudit(admin, {
      actorId: auth.userId,
      actorEmail: auth.email,
      action: "reconcile.replay",
      entityType: vmId ? "virtual_machine" : "access_template",
      entityId: vmId ?? replayTemplateId,
      outcome: drift > 0 ? "blocked" : "success",
      changes: { sandbox: true, steps: steps.length, drift },
      message: `Incident replay run in read-only sandbox (${drift} difference(s) vs recorded trail)`,
      correlationId,
    });

    return jsonResponse({
      sandbox: true,
      correlation_id: correlationId,
      recorded_events: recorded.length,
      steps,
      drift,
      verdict: drift === 0
        ? "Replay matches the recorded timeline"
        : `${drift} step(s) differ from the recorded timeline`,
    });
  } catch (e) {
    console.error("reconcile-replay error:", e);
    return errorResponse(e instanceof Error ? e.message : "Replay failed", 500);
  }
});
