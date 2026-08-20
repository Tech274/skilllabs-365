// Admin-only AWS network discovery for the Resource Providers screen.
// Lists VPCs / subnets / security groups per region and can run the same
// automatic selection that provisioning uses, so admins see exactly what a
// launch would pick (or what is missing) before any lab is started.
import { corsHeadersFor, requireAdmin, errorResponse, jsonResponse } from "../_shared/auth.ts";
import { serviceClient } from "../_shared/cloud-providers/accounts.ts";
import {
  AwsConfigError, awsCredentials, ensureAwsNetwork, listSecurityGroups, listSubnets, listVpcs,
  normalizeAwsRegion, resolveAwsRuntime,
} from "../_shared/cloud-providers/aws-runtime.ts";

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
