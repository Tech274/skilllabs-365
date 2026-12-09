// Pre-provisioning AWS network preflight for a lab template.
//
// Any signed-in user about to launch an AWS lab can call this: it resolves the
// VPC/subnet/security group the launch would use, validates that the Guacamole
// gateway can reach the lab protocol ports, and returns the least-privilege
// security group rule diff so the UI can show the change before provisioning.
import { corsHeadersFor, requireUser, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import {
  AwsConfigError, ensureAwsNetwork, normalizeAwsRegion, resolveAwsRuntime, resolveInstanceType,
  awsHourlyRate,
} from "../_shared/cloud-providers/aws-runtime.ts";
import {
  gatewaySourceCidrs, healLabNetwork, labPortRules, validateLabNetwork,
} from "../_shared/cloud-providers/aws-network-guard.ts";
import { runLabProbes } from "../_shared/cloud-providers/aws-probe.ts";
import { evaluateFailover } from "../_shared/cloud-providers/aws-failover.ts";

Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const auth = await requireUser(req);
    if (auth instanceof Response) return auth;

    const body = await req.json().catch(() => ({}));
    const templateId = body.lab_template_id ? String(body.lab_template_id) : null;
    if (!templateId) return errorResponse("lab_template_id is required", 400);

    const admin = serviceClient();
    const { data: template } = await admin
      .from("lab_templates")
      .select("*")
      .eq("id", templateId)
      .maybeSingle();
    if (!template) return errorResponse("Lab template not found", 404);

    if ((template.provider ?? "azure") !== "aws") {
      return jsonResponse({ provider: template.provider ?? "azure", supported: false });
    }

    const runtime = await resolveAwsRuntime(admin, template.provider_account_id);
    const region = normalizeAwsRegion(template.region) || runtime.region;
    const network = await ensureAwsNetwork(runtime, region, {
      instanceType: resolveInstanceType(template.vm_size, runtime),
    });
    const ports = labPortRules({ protocol: template.protocol, osImage: template.os_image });
    const sourceCidrs = gatewaySourceCidrs(runtime);

    let report = await validateLabNetwork({
      runtime, region, vpcId: network.vpcId, subnetId: network.subnetId,
      securityGroupId: network.securityGroupId, ports, sourceCidrs,
    });

    // Optional self-healing, only when the caller explicitly asks for it.
    let healed: { applied: string[]; errors: string[] } | null = null;
    if (body.heal === true && report.auto_fixes.length) {
      healed = await healLabNetwork({ runtime, region, report });
      report = await validateLabNetwork({
        runtime, region, vpcId: network.vpcId, subnetId: network.subnetId,
        securityGroupId: network.securityGroupId, ports, sourceCidrs,
      });
    }

    const instanceType = resolveInstanceType(template.vm_size, runtime);

    // Live TCP probes: the gateway itself, plus the lab ports on an existing
    // instance when the caller passes one (re-checking a running session).
    const probes = await runLabProbes({
      admin,
      ports,
      targetHost: body.target_host ? String(body.target_host) : null,
    });

    // Cross-region failover posture (skippable — it costs a few extra AWS calls).
    const failover = body.include_failover === false
      ? null
      : await evaluateFailover({
        runtime,
        primaryRegion: region,
        instanceType,
        candidateRegions: Array.isArray(body.failover_regions) ? body.failover_regions.map(String) : null,
      });

    return jsonResponse({
      provider: "aws",
      supported: true,
      region,
      provider_name: runtime.displayName,
      network,
      report,
      probes,
      failover,
      healed,
      pricing: {
        instance_type: instanceType,
        hourly_rate: awsHourlyRate(instanceType, region),
        currency: "USD",
        price_model: "on-demand",
      },
    });
  } catch (e) {
    if (e instanceof AwsConfigError) {
      return jsonResponse({ error: e.message, setting: e.setting, suggestion: e.suggestion, fields: e.fields }, 400);
    }
    console.error("aws-lab-preflight error:", e);
    return errorResponse(e instanceof Error ? e.message : "AWS preflight failed", 400);
  }
});
