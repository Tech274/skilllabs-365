// AWS lab-network reachability validation + least-privilege security group rules.
//
// Two responsibilities:
//  1. validateLabNetwork(): does the chosen VPC / subnet / SG actually let the
//     Guacamole gateway reach the lab instance's protocol ports? Every failing
//     check carries a remediation string and, when we can fix it safely, an
//     auto-fix id so the UI can offer self-healing.
//  2. planSecurityGroupRules(): compute the minimal ingress rule set for a lab
//     session (protocol ports x gateway source CIDRs) and diff it against the
//     live security group so the UI can show the change before provisioning.
import { AwsApiError, ec2, items, listSecurityGroups, listSubnets, type AwsRuntime } from "./aws-runtime.ts";

/* ------------------------------------------------------------- lab ports */

export interface LabPortRule {
  protocol: "tcp" | "udp";
  port: number;
  label: string;
}

/** Ports a lab session needs, derived from the template protocol / OS image. */
export function labPortRules(opts: {
  protocol?: string | null;
  osImage?: string | null;
  extraPorts?: number[] | null;
}): LabPortRule[] {
  const hint = `${opts.protocol ?? ""} ${opts.osImage ?? ""}`.toLowerCase();
  const rules: LabPortRule[] = [];

  if (/rdp|windows|win/.test(hint)) rules.push({ protocol: "tcp", port: 3389, label: "RDP" });
  if (/vnc/.test(hint)) rules.push({ protocol: "tcp", port: 5901, label: "VNC" });
  if (/ssh|linux|ubuntu|amazon|debian|centos|rhel|rocky/.test(hint)) rules.push({ protocol: "tcp", port: 22, label: "SSH" });
  if (!rules.length) rules.push({ protocol: "tcp", port: 22, label: "SSH" });

  for (const p of opts.extraPorts ?? []) {
    const port = Number(p);
    if (Number.isInteger(port) && port > 0 && port < 65536 && !rules.some((r) => r.port === port)) {
      rules.push({ protocol: "tcp", port, label: `Custom ${port}` });
    }
  }
  return rules;
}

/** Source CIDRs allowed to reach the lab: the Guacamole gateway, nothing else. */
export function gatewaySourceCidrs(runtime: AwsRuntime, extra?: string[] | null): string[] {
  const raw = [runtime.gatewayCidr, ...(extra ?? [])]
    .map((c) => String(c ?? "").trim())
    .filter((c) => /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(c));
  return Array.from(new Set(raw.length ? raw : ["0.0.0.0/0"]));
}

/* ------------------------------------------------------- security groups */

export interface SgPermission {
  protocol: string;
  fromPort: number | null;
  toPort: number | null;
  cidrs: { cidr: string; description: string | null }[];
}

export async function describeSecurityGroupRules(
  runtime: AwsRuntime,
  groupId: string,
  region?: string,
): Promise<SgPermission[]> {
  const res = await ec2(runtime, "DescribeSecurityGroups", { "GroupId.1": groupId }, region);
  const group = items(res?.DescribeSecurityGroupsResponse?.securityGroupInfo)[0];
  if (!group) return [];
  // deno-lint-ignore no-explicit-any -- AWS XML permission shape
  return items(group.ipPermissions).map((p: any) => ({
    protocol: String(p.ipProtocol ?? "-1"),
    fromPort: p.fromPort === undefined ? null : Number(p.fromPort),
    toPort: p.toPort === undefined ? null : Number(p.toPort),
    // deno-lint-ignore no-explicit-any -- AWS XML range shape
    cidrs: items(p.ipRanges).map((r: any) => ({
      cidr: String(r.cidrIp),
      description: r.description ? String(r.description) : null,
    })),
  }));
}

export interface RuleChange {
  action: "add" | "remove" | "keep";
  protocol: "tcp" | "udp";
  port: number;
  cidr: string;
  label: string;
  reason: string;
}

export interface RulePlan {
  group_id: string;
  region: string;
  ports: LabPortRule[];
  source_cidrs: string[];
  changes: RuleChange[];
  /** True when nothing has to change before provisioning. */
  compliant: boolean;
  warnings: string[];
}

/**
 * Least-privilege plan: exactly one ingress rule per (lab port x gateway CIDR).
 * Anything already open on a lab port from a *different* source — most notably
 * 0.0.0.0/0 — is proposed for removal so labs are never world-reachable.
 */
export async function planSecurityGroupRules(opts: {
  runtime: AwsRuntime;
  region: string;
  groupId: string;
  ports: LabPortRule[];
  sourceCidrs: string[];
}): Promise<RulePlan> {
  const { runtime, region, groupId, ports, sourceCidrs } = opts;
  const live = await describeSecurityGroupRules(runtime, groupId, region);
  const changes: RuleChange[] = [];
  const warnings: string[] = [];

  const covers = (p: SgPermission, port: number, proto: string) =>
    (p.protocol === "-1" || p.protocol === proto) &&
    (p.fromPort === null || p.toPort === null || (p.fromPort <= port && port <= p.toPort));

  for (const rule of ports) {
    for (const cidr of sourceCidrs) {
      const present = live.some((p) => covers(p, rule.port, rule.protocol) && p.cidrs.some((c) => c.cidr === cidr));
      changes.push({
        action: present ? "keep" : "add",
        protocol: rule.protocol,
        port: rule.port,
        cidr,
        label: rule.label,
        reason: present
          ? `${rule.label} already reachable from ${cidr}`
          : `${rule.label} (${rule.protocol}/${rule.port}) must be reachable from the Guacamole gateway ${cidr}`,
      });
    }
  }

  for (const perm of live) {
    for (const range of perm.cidrs) {
      const matchedPort = ports.find((r) => covers(perm, r.port, r.protocol));
      if (!matchedPort) continue;
      if (sourceCidrs.includes(range.cidr)) continue;
      const wideOpen = range.cidr === "0.0.0.0/0";
      changes.push({
        action: "remove",
        protocol: matchedPort.protocol,
        port: matchedPort.port,
        cidr: range.cidr,
        label: matchedPort.label,
        reason: wideOpen
          ? `${matchedPort.label} is open to the whole internet (0.0.0.0/0) — revoked in favour of the gateway CIDR`
          : `${matchedPort.label} is reachable from ${range.cidr}, which is not a configured gateway source`,
      });
      if (wideOpen) warnings.push(`Port ${matchedPort.port} was open to 0.0.0.0/0 on ${groupId}.`);
    }
  }

  if (sourceCidrs.includes("0.0.0.0/0")) {
    warnings.push(
      "Gateway CIDR is 0.0.0.0/0 — set the provider's Gateway CIDR to the Guacamole gateway IP/32 for true least privilege.",
    );
  }

  return {
    group_id: groupId,
    region,
    ports,
    source_cidrs: sourceCidrs,
    changes,
    compliant: !changes.some((c) => c.action !== "keep"),
    warnings,
  };
}

function ingressParams(changes: RuleChange[], groupId: string) {
  const params: Record<string, string> = { GroupId: groupId };
  changes.forEach((c, i) => {
    const n = i + 1;
    params[`IpPermissions.${n}.IpProtocol`] = c.protocol;
    params[`IpPermissions.${n}.FromPort`] = String(c.port);
    params[`IpPermissions.${n}.ToPort`] = String(c.port);
    params[`IpPermissions.${n}.IpRanges.1.CidrIp`] = c.cidr;
    params[`IpPermissions.${n}.IpRanges.1.Description`] = `SkillLabs ${c.label} via Guacamole gateway`.slice(0, 255);
  });
  return params;
}

/** Apply a plan: authorize the additions, revoke the over-broad rules. */
export async function applySecurityGroupRules(opts: {
  runtime: AwsRuntime;
  region: string;
  plan: RulePlan;
  revoke?: boolean;
}): Promise<{ added: RuleChange[]; removed: RuleChange[]; errors: string[] }> {
  const { runtime, region, plan } = opts;
  const revoke = opts.revoke !== false;
  const added = plan.changes.filter((c) => c.action === "add");
  const removed = revoke ? plan.changes.filter((c) => c.action === "remove") : [];
  const errors: string[] = [];

  if (added.length) {
    try {
      await ec2(runtime, "AuthorizeSecurityGroupIngress", ingressParams(added, plan.group_id), region);
    } catch (e) {
      if (!(e instanceof AwsApiError && /Duplicate/i.test(e.code))) {
        errors.push(e instanceof Error ? e.message : String(e));
      }
    }
  }
  if (removed.length) {
    try {
      await ec2(runtime, "RevokeSecurityGroupIngress", ingressParams(removed, plan.group_id), region);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  return { added, removed, errors };
}

/**
 * Revoke a specific set of ingress rules — used by the provisioning rollback to
 * undo exactly the rules a failed launch authorized, and nothing else.
 */
export async function revokeSecurityGroupRules(opts: {
  runtime: AwsRuntime;
  region: string;
  groupId: string;
  changes: RuleChange[];
}): Promise<{ revoked: RuleChange[]; errors: string[] }> {
  const { runtime, region, groupId, changes } = opts;
  if (!changes.length) return { revoked: [], errors: [] };
  try {
    await ec2(runtime, "RevokeSecurityGroupIngress", ingressParams(changes, groupId), region);
    return { revoked: changes, errors: [] };
  } catch (e) {
    if (e instanceof AwsApiError && /NotFound|Invalid.*NotFound/i.test(e.code)) {
      return { revoked: changes, errors: [] };
    }
    return { revoked: [], errors: [e instanceof Error ? e.message : String(e)] };
  }
}

/* ------------------------------------------------------ reachability check */

export interface ReachabilityCheck {
  id: string;
  label: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  remediation?: string;
  /** Fix this automatically with the `heal` action when set. */
  auto_fix?: "enable-public-ip" | "apply-sg-rules";
}

export interface ReachabilityReport {
  region: string;
  vpc_id: string;
  subnet_id: string;
  security_group_id: string;
  ports: LabPortRule[];
  source_cidrs: string[];
  checks: ReachabilityCheck[];
  reachable: boolean;
  /** Fixes this platform can apply for you. */
  auto_fixes: string[];
  rule_plan: RulePlan;
}

async function routeTableForSubnet(runtime: AwsRuntime, subnetId: string, vpcId: string, region: string) {
  const bySubnet = await ec2(runtime, "DescribeRouteTables", {
    "Filter.1.Name": "association.subnet-id",
    "Filter.1.Value.1": subnetId,
  }, region);
  let table = items(bySubnet?.DescribeRouteTablesResponse?.routeTableSet)[0];
  if (!table) {
    const byVpc = await ec2(runtime, "DescribeRouteTables", {
      "Filter.1.Name": "vpc-id",
      "Filter.1.Value.1": vpcId,
    }, region);
    // deno-lint-ignore no-explicit-any -- AWS XML route table shape
    table = items(byVpc?.DescribeRouteTablesResponse?.routeTableSet).find((t: any) =>
      // deno-lint-ignore no-explicit-any -- association shape
      items(t.associationSet).some((a: any) => String(a.main) === "true")
    );
  }
  return table ?? null;
}

async function naclForSubnet(runtime: AwsRuntime, subnetId: string, region: string) {
  const res = await ec2(runtime, "DescribeNetworkAcls", {
    "Filter.1.Name": "association.subnet-id",
    "Filter.1.Value.1": subnetId,
  }, region);
  return items(res?.DescribeNetworkAclsResponse?.networkAclSet)[0] ?? null;
}

// deno-lint-ignore no-explicit-any -- AWS XML NACL entry shape
function naclAllows(entries: any[], egress: boolean, port: number): boolean {
  const relevant = entries
    .filter((e) => (String(e.egress) === "true") === egress)
    .sort((a, b) => Number(a.ruleNumber) - Number(b.ruleNumber));
  for (const e of relevant) {
    const proto = String(e.protocol ?? "-1");
    const from = e.portRange?.from === undefined ? 0 : Number(e.portRange.from);
    const to = e.portRange?.to === undefined ? 65535 : Number(e.portRange.to);
    const matchesProto = proto === "-1" || proto === "6";
    if (matchesProto && port >= from && port <= to) {
      return String(e.ruleAction) === "allow";
    }
  }
  return false;
}

/**
 * Validate that a lab instance in this subnet is actually reachable from the
 * Guacamole gateway on the protocol ports it needs.
 */
export async function validateLabNetwork(opts: {
  runtime: AwsRuntime;
  region: string;
  vpcId: string;
  subnetId: string;
  securityGroupId: string;
  ports: LabPortRule[];
  sourceCidrs: string[];
}): Promise<ReachabilityReport> {
  const { runtime, region, vpcId, subnetId, securityGroupId, ports, sourceCidrs } = opts;
  const checks: ReachabilityCheck[] = [];

  // --- subnet -------------------------------------------------------------
  const subnet = (await listSubnets(runtime, vpcId, region)).find((s) => s.subnet_id === subnetId);
  if (!subnet) {
    checks.push({
      id: "subnet",
      label: "Subnet exists",
      status: "fail",
      detail: `Subnet ${subnetId} was not found in VPC ${vpcId} (${region}).`,
      remediation: "Pick a different subnet in Admin → Resource Providers, or clear it for automatic selection.",
    });
  } else {
    checks.push({
      id: "subnet",
      label: "Subnet capacity",
      status: subnet.available_ips > 0 ? "ok" : "fail",
      detail: `${subnet.available_ips} free IP addresses in ${subnet.availability_zone}.`,
      remediation: subnet.available_ips > 0 ? undefined : "Free addresses in this subnet or choose a larger one.",
    });
    checks.push({
      id: "public-ip",
      label: "Public IP on launch",
      status: subnet.map_public_ip ? "ok" : "warn",
      detail: subnet.map_public_ip
        ? "Subnet auto-assigns public IPv4 addresses."
        : "Subnet does not auto-assign public IPs; the launch requests one explicitly.",
      remediation: subnet.map_public_ip
        ? undefined
        : "Enable auto-assign public IPv4 on this subnet so the gateway always gets a routable address.",
      auto_fix: subnet.map_public_ip ? undefined : "enable-public-ip",
    });
  }

  // --- routing ------------------------------------------------------------
  try {
    const table = await routeTableForSubnet(runtime, subnetId, vpcId, region);
    // deno-lint-ignore no-explicit-any -- AWS XML route shape
    const routes = items(table?.routeSet) as any[];
    const igw = routes.find((r) => String(r.destinationCidrBlock) === "0.0.0.0/0" && String(r.gatewayId ?? "").startsWith("igw-"));
    const nat = routes.find((r) => String(r.destinationCidrBlock) === "0.0.0.0/0" && String(r.natGatewayId ?? "").startsWith("nat-"));
    checks.push({
      id: "route-table",
      label: "Internet route",
      status: igw ? "ok" : nat ? "warn" : "fail",
      detail: igw
        ? `Default route via internet gateway ${igw.gatewayId}.`
        : nat
        ? `Default route uses NAT gateway ${nat.natGatewayId} — outbound only, inbound gateway traffic will not arrive.`
        : "No 0.0.0.0/0 route found for this subnet.",
      remediation: igw
        ? undefined
        : "Attach an internet gateway to the VPC and add a 0.0.0.0/0 route to it in this subnet's route table.",
    });
  } catch (e) {
    checks.push({
      id: "route-table",
      label: "Internet route",
      status: "warn",
      detail: `Could not read route tables: ${e instanceof Error ? e.message : String(e)}`,
      remediation: "Grant ec2:DescribeRouteTables to the provisioning role to validate routing automatically.",
    });
  }

  // --- network ACLs -------------------------------------------------------
  try {
    const nacl = await naclForSubnet(runtime, subnetId, region);
    // deno-lint-ignore no-explicit-any -- AWS XML NACL entry shape
    const entries = items(nacl?.entrySet) as any[];
    if (!entries.length) {
      checks.push({ id: "nacl", label: "Network ACL", status: "warn", detail: "No network ACL entries readable for this subnet." });
    } else {
      const blockedIn = ports.filter((p) => !naclAllows(entries, false, p.port));
      const blockedOut = !naclAllows(entries, true, 50000);
      checks.push({
        id: "nacl",
        label: "Network ACL",
        status: blockedIn.length || blockedOut ? "fail" : "ok",
        detail: blockedIn.length
          ? `Inbound denied for ${blockedIn.map((p) => `${p.label}/${p.port}`).join(", ")}.`
          : blockedOut
          ? "Outbound ephemeral ports (1024-65535) are denied, so replies never reach the gateway."
          : "Network ACL allows the lab ports inbound and ephemeral replies outbound.",
        remediation: blockedIn.length || blockedOut
          ? `Allow inbound ${ports.map((p) => p.port).join(", ")} and outbound 1024-65535 on the subnet's network ACL.`
          : undefined,
      });
    }
  } catch (e) {
    checks.push({
      id: "nacl",
      label: "Network ACL",
      status: "warn",
      detail: `Could not read network ACLs: ${e instanceof Error ? e.message : String(e)}`,
    });
  }

  // --- security group -----------------------------------------------------
  const plan = await planSecurityGroupRules({ runtime, region, groupId: securityGroupId, ports, sourceCidrs });
  const missing = plan.changes.filter((c) => c.action === "add");
  const overBroad = plan.changes.filter((c) => c.action === "remove");
  checks.push({
    id: "security-group",
    label: "Security group ingress",
    status: missing.length ? "fail" : overBroad.length ? "warn" : "ok",
    detail: missing.length
      ? `Missing ingress for ${missing.map((c) => `${c.label} ${c.protocol}/${c.port} from ${c.cidr}`).join(", ")}.`
      : overBroad.length
      ? `Ingress is wider than needed: ${overBroad.map((c) => `${c.protocol}/${c.port} from ${c.cidr}`).join(", ")}.`
      : "Least-privilege ingress is already in place.",
    remediation: plan.compliant ? undefined : "Apply the generated least-privilege rules below.",
    auto_fix: plan.compliant ? undefined : "apply-sg-rules",
  });

  const groups = await listSecurityGroups(runtime, vpcId, region);
  const sg = groups.find((g) => g.group_id === securityGroupId);
  if (!sg) {
    checks.push({
      id: "security-group-exists",
      label: "Security group exists",
      status: "fail",
      detail: `Security group ${securityGroupId} is not in VPC ${vpcId}.`,
      remediation: "Choose a security group in the selected VPC or clear it for automatic creation.",
    });
  }

  return {
    region,
    vpc_id: vpcId,
    subnet_id: subnetId,
    security_group_id: securityGroupId,
    ports,
    source_cidrs: sourceCidrs,
    checks,
    reachable: !checks.some((c) => c.status === "fail"),
    auto_fixes: Array.from(new Set(checks.map((c) => c.auto_fix).filter(Boolean) as string[])),
    rule_plan: plan,
  };
}

/** Apply the fixes this platform can safely make itself. */
export async function healLabNetwork(opts: {
  runtime: AwsRuntime;
  region: string;
  report: ReachabilityReport;
}): Promise<{ applied: string[]; errors: string[] }> {
  const { runtime, region, report } = opts;
  const applied: string[] = [];
  const errors: string[] = [];

  if (report.auto_fixes.includes("enable-public-ip")) {
    try {
      await ec2(runtime, "ModifySubnetAttribute", {
        SubnetId: report.subnet_id,
        "MapPublicIpOnLaunch.Value": "true",
      }, region);
      applied.push(`Enabled auto-assign public IPv4 on ${report.subnet_id}.`);
    } catch (e) {
      errors.push(`Could not enable public IPs on ${report.subnet_id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (report.auto_fixes.includes("apply-sg-rules")) {
    const res = await applySecurityGroupRules({ runtime, region, plan: report.rule_plan });
    if (res.added.length) applied.push(`Authorized ${res.added.length} least-privilege ingress rule(s).`);
    if (res.removed.length) applied.push(`Revoked ${res.removed.length} over-broad ingress rule(s).`);
    errors.push(...res.errors);
  }

  return { applied, errors };
}
