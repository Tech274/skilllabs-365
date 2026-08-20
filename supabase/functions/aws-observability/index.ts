// AWS-side observability for a lab instance.
//
// Pulls EC2 status checks, console (system log) output, CloudWatch metrics and
// optional CloudWatch Logs for a VM, writes them into provisioning_events so
// the session timeline shows AWS-side provisioning and connectivity events, and
// returns a per-session cost snapshot based on the instance's uptime.
import { corsHeadersFor, requireUser, requireOwnerOrAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import { ProvisioningTimeline, correlationIdFrom } from "../_shared/provisioning-audit.ts";
import {
  awsCredentials, awsHourlyRate, cloudWatchLogTail, cloudWatchSnapshot, consoleOutputTail,
  describeInstance, instanceStatusEvents, normalizeAwsRegion, resolveAwsRuntime,
} from "../_shared/cloud-providers/aws-runtime.ts";
import { evaluateCostAnomaly, recordCostAnomaly } from "../_shared/cost-anomaly.ts";

const SOURCE = "aws-observability";
const BILLABLE_STATES = new Set(["running", "provisioning"]);

Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const auth = await requireUser(req);
    if (auth instanceof Response) return auth;

    const body = await req.json().catch(() => ({}));
    const vmId = body.vm_id ? String(body.vm_id) : null;
    if (!vmId) return errorResponse("vm_id is required", 400);
    const includeConsole = body.include_console !== false;

    const admin = serviceClient();
    const { data: vm } = await admin.from("virtual_machines").select("*").eq("id", vmId).maybeSingle();
    if (!vm) return errorResponse("VM not found", 404);

    const forbidden = await requireOwnerOrAdmin(auth, vm.user_id);
    if (forbidden) return forbidden;

    if (vm.provider !== "aws") {
      return jsonResponse({ provider: vm.provider ?? "azure", supported: false, events: [], cost: null });
    }
    if (!vm.azure_vm_id) {
      return jsonResponse({ provider: "aws", supported: true, events: [], cost: null, message: "No EC2 instance yet." });
    }

    const runtime = await resolveAwsRuntime(admin, vm.provider_account_id);
    const region = normalizeAwsRegion(vm.region) || runtime.region;
    const instanceId = String(vm.azure_vm_id);

    // Credentials refresh automatically here too — a long-lived lab session
    // polling this endpoint never hits an expired AssumeRole token.
    const creds = await awsCredentials(runtime);

    const [instance, statusEvents, metrics, logs, consoleOut] = await Promise.all([
      describeInstance(runtime, instanceId, region),
      instanceStatusEvents(runtime, instanceId, region),
      cloudWatchSnapshot(runtime, instanceId, region),
      cloudWatchLogTail(runtime, instanceId, region),
      includeConsole ? consoleOutputTail(runtime, instanceId, region) : Promise.resolve(null),
    ]);

    // Mirror the AWS-side signals into the shared provisioning timeline.
    const correlationId = correlationIdFrom(req);
    const timeline = new ProvisioningTimeline(admin, { correlationId, userId: vm.user_id, vmId: vm.id });
    for (const ev of statusEvents) {
      if (ev.status === "failed") await timeline.failed(SOURCE, ev.step, ev.message, ev.detail);
      else if (ev.status === "success") await timeline.success(SOURCE, ev.step, ev.message, ev.detail);
      else await timeline.skipped(SOURCE, ev.step, ev.message, ev.detail);
    }
    for (const line of logs.slice(-10)) {
      await timeline.skipped(SOURCE, "aws-cloudwatch-log", line.message, { at: line.at });
    }

    // Keep the record's live fields in sync while we are here.
    if (instance) {
      await admin.from("virtual_machines").update({
        private_ip: instance.privateIp ?? vm.private_ip,
        public_ip: instance.publicIp ?? vm.public_ip,
        resource_tags: Object.keys(instance.tags).length ? instance.tags : vm.resource_tags,
      }).eq("id", vm.id);
    }

    // --- Per-session cost snapshot ------------------------------------------
    const rate = Number(vm.hourly_rate ?? 0) || awsHourlyRate(instance?.instanceType || vm.vm_size, region);
    const startedAt = instance?.launchTime ? new Date(instance.launchTime) : new Date(vm.created_at);
    const stillBilling = BILLABLE_STATES.has(vm.status) && instance?.state === "running";
    const endRef = stillBilling ? new Date() : new Date(vm.updated_at ?? Date.now());
    const hours = Math.max(0, (endRef.getTime() - startedAt.getTime()) / 3_600_000);

    // --- Cost anomaly detection ---------------------------------------------
    // Expected spend = the lab template's allowed duration at this instance
    // type's rate. Anything materially above that is flagged and (once per
    // severity, per session) recorded as a capacity/cost alert.
    let allowedMinutes = 60;
    if (vm.lab_template_id) {
      const { data: tpl } = await admin
        .from("lab_templates")
        .select("duration")
        .eq("id", vm.lab_template_id)
        .maybeSingle();
      if (tpl?.duration) allowedMinutes = Number(tpl.duration);
    }
    const anomaly = evaluateCostAnomaly({
      instanceType: instance?.instanceType || vm.vm_size,
      region,
      hourlyRate: rate,
      actualHours: hours,
      allowedMinutes,
      quotedHourlyRate: Number(vm.hourly_rate ?? 0) || null,
      tags: (instance?.tags ?? vm.resource_tags ?? {}) as Record<string, string>,
      stillRunning: stillBilling,
    });
    if (anomaly.anomalous) {
      await recordCostAnomaly({ admin, vmId: vm.id, region, verdict: anomaly });
      await timeline.skipped(
        SOURCE,
        "aws-cost-anomaly",
        `Cost anomaly (${anomaly.severity}): ${anomaly.reasons.join(" ")}`,
        anomaly,
      );
    }

    return jsonResponse({
      provider: "aws",
      supported: true,
      region,
      instance_id: instanceId,
      instance: instance
        ? {
          state: instance.state,
          instance_type: instance.instanceType,
          private_ip: instance.privateIp,
          public_ip: instance.publicIp,
          availability_zone: instance.availabilityZone,
          launch_time: instance.launchTime,
        }
        : null,
      tags: instance?.tags ?? vm.resource_tags ?? {},
      network: vm.network_info ?? {},
      credentials: { source: creds.source, expires_at: creds.expiresAt },
      events: statusEvents,
      metrics,
      logs,
      console_output: consoleOut,
      cost: {
        currency: vm.cost_currency ?? "USD",
        hourly_rate: rate,
        billable_hours: Number(hours.toFixed(3)),
        estimated_cost: Number((rate * hours).toFixed(4)),
        accruing: stillBilling,
        since: startedAt.toISOString(),
        allowed_minutes: allowedMinutes,
        anomaly,
      },
      correlation_id: correlationId,
    });
  } catch (e) {
    console.error("aws-observability error:", e);
    return errorResponse(e instanceof Error ? e.message : "AWS observability lookup failed", 400);
  }
});
