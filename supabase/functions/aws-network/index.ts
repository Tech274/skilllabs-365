// Admin-only AWS network discovery for the Resource Providers screen.
// Lists VPCs / subnets / security groups per region, runs the same automatic
// selection provisioning uses, validates gateway reachability and can generate
// (and apply) least-privilege per-session security group rules.
import { corsHeadersFor, requireAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import {
  AwsConfigError, awsCredentials, ensureAwsNetwork, listSecurityGroups, listSubnets, listVpcs,
  normalizeAwsRegion, resolveAwsRuntime,
} from "../_shared/cloud-providers/aws-runtime.ts";
import {
  gatewaySourceCidrs, healLabNetwork, labPortRules, planSecurityGroupRules, applySecurityGroupRules,
  validateLabNetwork,
} from "../_shared/cloud-providers/aws-network-guard.ts";
import { runLabProbes } from "../_shared/cloud-providers/aws-probe.ts";
import { evaluateFailover } from "../_shared/cloud-providers/aws-failover.ts";
import {
  applySecurityGroupRules, gatewaySourceCidrs, healLabNetwork, labPortRules, planSecurityGroupRules,
  validateLabNetwork,
} from "../_shared/cloud-providers/aws-network-guard.ts";

Deno.serve(async (req) => {
  const corsHeaders = corsHeadersFor(req);
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    const auth = await requireAdmin(req);
    if (auth instanceof Response) return auth;

    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? "overview");
    const accountId = body.account_id ? String(body.account_id) : null;

    const admin = serviceClient();
    const runtime = await resolveAwsRuntime(admin, accountId);
    const region = normalizeAwsRegion(body.region) || runtime.region;
    const vpcId = body.vpc_id ? String(body.vpc_id) : undefined;

    const ports = () => labPortRules({
      protocol: body.protocol ? String(body.protocol) : null,
      osImage: body.os_image ? String(body.os_image) : null,
      extraPorts: Array.isArray(body.extra_ports) ? body.extra_ports.map(Number) : null,
    });
    const cidrs = () => gatewaySourceCidrs(runtime, Array.isArray(body.source_cidrs) ? body.source_cidrs.map(String) : null);

    switch (action) {
      case "vpcs":
        return jsonResponse({ region, vpcs: await listVpcs(runtime, region) });

      case "subnets":
        return jsonResponse({ region, subnets: await listSubnets(runtime, vpcId, region) });

      case "security_groups":
        return jsonResponse({ region, security_groups: await listSecurityGroups(runtime, vpcId, region) });

      case "ensure": {
        const network = await ensureAwsNetwork(runtime, region, {
          vpcId,
          subnetId: body.subnet_id ? String(body.subnet_id) : undefined,
          securityGroupId: body.security_group_id ? String(body.security_group_id) : undefined,
        });
        return jsonResponse({ region, network });
      }

      case "plan_rules": {
        const network = await ensureAwsNetwork(runtime, region, {
          vpcId,
          subnetId: body.subnet_id ? String(body.subnet_id) : undefined,
          securityGroupId: body.security_group_id ? String(body.security_group_id) : undefined,
        });
        const plan = await planSecurityGroupRules({
          runtime, region, groupId: network.securityGroupId, ports: ports(), sourceCidrs: cidrs(),
        });
        return jsonResponse({ region, network, rule_plan: plan });
      }

      case "apply_rules": {
        const network = await ensureAwsNetwork(runtime, region, {
          vpcId,
          subnetId: body.subnet_id ? String(body.subnet_id) : undefined,
          securityGroupId: body.security_group_id ? String(body.security_group_id) : undefined,
        });
        const plan = await planSecurityGroupRules({
          runtime, region, groupId: network.securityGroupId, ports: ports(), sourceCidrs: cidrs(),
        });
        const result = await applySecurityGroupRules({ runtime, region, plan, revoke: body.revoke !== false });
        return jsonResponse({ region, network, rule_plan: plan, result });
      }

      case "validate":
      case "heal": {
        const network = await ensureAwsNetwork(runtime, region, {
          vpcId,
          subnetId: body.subnet_id ? String(body.subnet_id) : undefined,
          securityGroupId: body.security_group_id ? String(body.security_group_id) : undefined,
        });
        let report = await validateLabNetwork({
          runtime, region, vpcId: network.vpcId, subnetId: network.subnetId,
          securityGroupId: network.securityGroupId, ports: ports(), sourceCidrs: cidrs(),
        });
        if (action === "validate") return jsonResponse({ region, network, report });

        const healed = await healLabNetwork({ runtime, region, report });
        report = await validateLabNetwork({
          runtime, region, vpcId: network.vpcId, subnetId: network.subnetId,
          securityGroupId: network.securityGroupId, ports: ports(), sourceCidrs: cidrs(),
        });
        return jsonResponse({ region, network, report, healed });
      }


      case "probe": {
        const ports = labPortRules({ protocol: body.protocol, osImage: body.os_image });
        return jsonResponse({
          region,
          probes: await runLabProbes({
            admin,
            ports,
            targetHost: body.target_host ? String(body.target_host) : null,
          }),
        });
      }

      case "failover":
        return jsonResponse({
          region,
          failover: await evaluateFailover({
            runtime,
            primaryRegion: region,
            instanceType: resolveInstanceType(body.instance_type ?? body.vm_size, runtime),
            candidateRegions: Array.isArray(body.failover_regions) ? body.failover_regions.map(String) : null,
          }),
        });

      case "overview":
      default: {
        const creds = await awsCredentials(runtime);
        const vpcs = await listVpcs(runtime, region);
        const chosenVpc = vpcId ?? (vpcs.find((v) => v.is_default) ?? vpcs[0])?.vpc_id;
        const [subnets, groups] = chosenVpc
          ? await Promise.all([
            listSubnets(runtime, chosenVpc, region),
            listSecurityGroups(runtime, chosenVpc, region),
          ])
          : [[], []];
        return jsonResponse({
          region,
          credential_source: creds.source,
          credentials_expire_at: creds.expiresAt,
          configured: {
            vpc_id: runtime.vpcId || null,
            subnet_id: runtime.subnetId || null,
            security_group_id: runtime.securityGroupId || null,
            gateway_cidr: runtime.gatewayCidr,
          },
          vpcs,
          selected_vpc: chosenVpc ?? null,
          subnets,
          security_groups: groups,
          guidance: [
            subnets.some((s) => s.map_public_ip)
              ? null
              : "No subnet in this VPC auto-assigns public IPs — Guacamole needs a routable address.",
            groups.some((g) => g.allows_rdp || g.allows_ssh)
              ? null
              : "No security group opens RDP (3389) or SSH (22); provisioning will create one automatically.",
            runtime.gatewayCidr === "0.0.0.0/0"
              ? "Gateway CIDR is 0.0.0.0/0 — set it to the Guacamole gateway IP/32 to lock down lab access."
              : null,
          ].filter(Boolean),
        });
      }
    }
  } catch (e) {
    if (e instanceof AwsConfigError) {
      return jsonResponse({ error: e.message, setting: e.setting, suggestion: e.suggestion, fields: e.fields }, 400);
    }
    console.error("aws-network error:", e);
    return errorResponse(e instanceof Error ? e.message : "AWS network lookup failed", 400);
  }
});
