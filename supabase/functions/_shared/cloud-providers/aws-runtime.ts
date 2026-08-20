// AWS runtime for lab VM provisioning.
//
// Everything here resolves from the Resource Providers registry
// (public.cloud_provider_accounts) — no ambient AWS_* environment credentials.
//
// Responsibilities:
//  * SigV4 signing for EC2 / SSM / CloudWatch / CloudWatch Logs
//  * STS AssumeRole credentials WITH automatic refresh before expiry
//  * Automatic VPC / subnet / security-group selection (or actionable guidance)
//  * EC2 instance lifecycle: run, describe, stop, start, terminate
//  * AWS-side observability: instance status checks, console output, CloudWatch
//  * Resource tagging + per-hour cost snapshot
import { XMLParser } from "https://esm.sh/fast-xml-parser@4.4.1";
import { resolveAccount, type ProviderAccount } from "./accounts.ts";
import { assumeRole } from "./aws.ts";

const EC2_API_VERSION = "2016-11-15";
const enc = new TextEncoder();

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: true,
  trimValues: true,
});

/* ------------------------------------------------------------------ types */

export interface AwsRuntime {
  accountId: string;
  displayName: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string | null;
  roleArn: string;
  externalId: string | null;
  region: string;
  /** Optional whitelist of regions this account may launch into. */
  allowedRegions: string[];
  /** Preselected network — blank means "discover automatically". */
  vpcId: string;
  subnetId: string;
  securityGroupId: string;
  /** CIDR allowed to reach RDP/SSH — normally the Guacamole gateway's IP/32. */
  gatewayCidr: string;
  keyName: string;
  instanceProfileArn: string;
  defaultInstanceType: string;
  defaultAmiId: string;
  logGroup: string;
  extraTags: Record<string, string>;
}

export class AwsConfigError extends Error {
  readonly setting: string;
  readonly suggestion: string;
  readonly code = "ResourceProviderNotConfigured";
  readonly fields: string[];
  constructor(message: string, setting: string, suggestion: string, fields: string[] = []) {
    super(message);
    this.name = "AwsConfigError";
    this.setting = setting;
    this.suggestion = suggestion;
    this.fields = fields;
  }
}

const ADMIN_HINT = "Open Admin → Resource Providers and complete this AWS account.";

/** Normalize an AWS region code. Rejects Azure locations and placeholder text. */
export function normalizeAwsRegion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  for (const part of value.split(/[/,|]/)) {
    const candidate = part.trim().toLowerCase();
    if (/^[a-z]{2}(-gov)?-[a-z]+-\d$/.test(candidate)) return candidate;
  }
  return null;
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export function awsRuntimeFromAccount(account: ProviderAccount): AwsRuntime {
  const creds = (account.credentials ?? {}) as Record<string, string>;
  const cfg = (account.config ?? {}) as Record<string, unknown>;

  const runtime: AwsRuntime = {
    accountId: account.id,
    displayName: account.display_name,
    accessKeyId: str(creds.access_key_id),
    secretAccessKey: str(creds.secret_access_key),
    sessionToken: str(creds.session_token) || null,
    roleArn: str(cfg.default_role_arn),
    externalId: str(cfg.external_id) || null,
    region: normalizeAwsRegion(cfg.default_region) || normalizeAwsRegion(account.default_region) || "us-east-1",
    allowedRegions: Array.isArray(cfg.allowed_regions)
      ? (cfg.allowed_regions as unknown[]).map((r) => normalizeAwsRegion(r)).filter((r): r is string => Boolean(r))
      : [],
    vpcId: str(cfg.vpc_id),
    subnetId: str(cfg.subnet_id),
    securityGroupId: str(cfg.security_group_id),
    gatewayCidr: str(cfg.gateway_cidr) || "0.0.0.0/0",
    keyName: str(cfg.key_name),
    instanceProfileArn: str(cfg.instance_profile_arn),
    defaultInstanceType: str(cfg.default_instance_type) || "t3.medium",
    defaultAmiId: str(cfg.default_ami_id),
    logGroup: str(cfg.cloudwatch_log_group),
    extraTags: (cfg.resource_tags && typeof cfg.resource_tags === "object")
      ? Object.fromEntries(
        Object.entries(cfg.resource_tags as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
      )
      : {},
  };

  const missing: string[] = [];
  if (!runtime.accessKeyId) missing.push("AWS Access Key ID");
  if (!runtime.secretAccessKey) missing.push("AWS Secret Access Key");
  if (missing.length) {
    throw new AwsConfigError(
      `Resource provider "${account.display_name}" is incomplete: ${missing.join(", ")} missing.`,
      `Resource Providers → ${account.display_name}`,
      ADMIN_HINT,
      missing,
    );
  }
  return runtime;
}

export async function resolveAwsRuntime(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  accountId?: string | null,
): Promise<AwsRuntime> {
  const account = await resolveAccount(admin, "aws", accountId);
  if (!account) {
    throw new AwsConfigError(
      "No active AWS resource provider is registered.",
      "Resource Providers",
      "Add an AWS account under Admin → Resource Providers and mark it as default.",
      ["provider_account"],
    );
  }
  return awsRuntimeFromAccount(account);
}

/* ------------------------------------------------- credentials + refresh */

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string | null;
  /** ISO expiry for assumed-role credentials; null for long-lived keys. */
  expiresAt: string | null;
  source: "assumed_role" | "static";
}

interface CacheEntry {
  creds: AwsCredentials;
  expiresAtMs: number;
}

/** Refresh assumed-role credentials this long before they actually expire. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const ASSUME_DURATION_SECONDS = 3600;

const credentialCache = new Map<string, CacheEntry>();

export function resetAwsCredentialCache(accountId?: string) {
  if (accountId) credentialCache.delete(accountId);
  else credentialCache.clear();
}

/**
 * Return usable credentials for a runtime.
 *
 * When the provider account has a Default Role ARN, credentials come from STS
 * AssumeRole and are cached per account. They are re-minted automatically once
 * they are within 5 minutes of expiry, so a long provisioning run (or a lab
 * session that spans hours) never fails with ExpiredToken mid-flight.
 */
export async function awsCredentials(runtime: AwsRuntime, opts?: { forceRefresh?: boolean }): Promise<AwsCredentials> {
  if (!runtime.roleArn) {
    return {
      accessKeyId: runtime.accessKeyId,
      secretAccessKey: runtime.secretAccessKey,
      sessionToken: runtime.sessionToken,
      expiresAt: null,
      source: "static",
    };
  }

  const cached = credentialCache.get(runtime.accountId);
  if (!opts?.forceRefresh && cached && cached.expiresAtMs - Date.now() > REFRESH_MARGIN_MS) {
    return cached.creds;
  }

  let sts;
  try {
    sts = await assumeRole({
      accessKeyId: runtime.accessKeyId,
      secretAccessKey: runtime.secretAccessKey,
      sessionToken: runtime.sessionToken,
      roleArn: runtime.roleArn,
      roleSessionName: `skilllabs-${runtime.accountId.slice(0, 8)}-${Date.now().toString(36)}`,
      durationSeconds: ASSUME_DURATION_SECONDS,
      externalId: runtime.externalId,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // A missing/mis-trusted role must not block provisioning when the account's
    // own access keys are already permitted. Fall back to the static keys and
    // make the misconfiguration explicit in the logs.
    const recoverable = /ValidationError|AccessDenied|NoSuchEntity|not authorized to perform: sts:AssumeRole/i.test(msg);
    if (!recoverable) throw e;
    console.warn(JSON.stringify({
      scope: "aws-credentials",
      account_id: runtime.accountId,
      role_arn: runtime.roleArn,
      fallback: "static_keys",
      reason: msg.slice(0, 400),
    }));
    return {
      accessKeyId: runtime.accessKeyId,
      secretAccessKey: runtime.secretAccessKey,
      sessionToken: runtime.sessionToken,
      expiresAt: null,
      source: "static",
    };
  }


  const creds: AwsCredentials = {
    accessKeyId: sts.AccessKeyId,
    secretAccessKey: sts.SecretAccessKey,
    sessionToken: sts.SessionToken,
    expiresAt: sts.Expiration,
    source: "assumed_role",
  };
  credentialCache.set(runtime.accountId, {
    creds,
    expiresAtMs: sts.Expiration ? new Date(sts.Expiration).getTime() : Date.now() + ASSUME_DURATION_SECONDS * 1000,
  });
  return creds;
}

/* --------------------------------------------------------------- SigV4 */

async function sha256Hex(data: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(data) as BufferSource);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data) as BufferSource));
}

async function signedFetch(opts: {
  creds: AwsCredentials;
  region: string;
  service: string;
  host: string;
  body: string;
  contentType: string;
  target?: string;
}): Promise<Response> {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    "content-type": opts.contentType,
    host: opts.host,
    "x-amz-date": amzDate,
  };
  if (opts.target) headers["x-amz-target"] = opts.target;
  if (opts.creds.sessionToken) headers["x-amz-security-token"] = opts.creds.sessionToken;

  const keys = Object.keys(headers).sort();
  const canonicalHeaders = keys.map((k) => `${k}:${headers[k].trim()}\n`).join("");
  const signedHeaders = keys.join(";");
  const bodyHash = await sha256Hex(opts.body);
  const canonical = ["POST", "/", "", canonicalHeaders, signedHeaders, bodyHash].join("\n");
  const scope = `${dateStamp}/${opts.region}/${opts.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonical)].join("\n");

  const kDate = await hmac(enc.encode("AWS4" + opts.creds.secretAccessKey), dateStamp);
  const kRegion = await hmac(kDate, opts.region);
  const kService = await hmac(kRegion, opts.service);
  const kSigning = await hmac(kService, "aws4_request");
  const sig = [...await hmac(kSigning, stringToSign)].map((b) => b.toString(16).padStart(2, "0")).join("");

  return await fetch(`https://${opts.host}/`, {
    method: "POST",
    headers: {
      ...headers,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${opts.creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`,
    },
    body: opts.body,
  });
}

export class AwsApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "AwsApiError";
    this.code = code;
    this.status = status;
  }
}

function parseAwsError(status: number, text: string): AwsApiError {
  let code = `Http${status}`;
  let message = text.slice(0, 400);
  const codeMatch = text.match(/<Code>([^<]+)<\/Code>/);
  const msgMatch = text.match(/<Message>([^<]+)<\/Message>/);
  if (codeMatch) code = codeMatch[1];
  if (msgMatch) message = msgMatch[1];
  if (!codeMatch && text.trim().startsWith("{")) {
    try {
      const j = JSON.parse(text);
      code = String(j.__type ?? j.Code ?? code).split("#").pop()!;
      message = String(j.message ?? j.Message ?? message);
    } catch { /* keep raw */ }
  }
  return new AwsApiError(code, message, status);
}

/** Flatten `{ Name: 'x', Values: [..] }` filters into EC2 query-string params. */
function applyFilters(params: URLSearchParams, filters: { Name: string; Values: string[] }[]) {
  filters.forEach((f, i) => {
    params.set(`Filter.${i + 1}.Name`, f.Name);
    f.Values.forEach((v, j) => params.set(`Filter.${i + 1}.Value.${j + 1}`, v));
  });
}

/** Call the EC2 Query API and return the parsed XML response body. */
// deno-lint-ignore no-explicit-any -- AWS XML shapes vary per action
export async function ec2(runtime: AwsRuntime, action: string, params: Record<string, string> = {}, region?: string): Promise<any> {
  const rgn = region || runtime.region;
  let creds = await awsCredentials(runtime);
  const body = new URLSearchParams({ Action: action, Version: EC2_API_VERSION, ...params }).toString();

  const send = () => signedFetch({
    creds, region: rgn, service: "ec2", host: `ec2.${rgn}.amazonaws.com`,
    body, contentType: "application/x-www-form-urlencoded; charset=utf-8",
  });

  let res = await send();
  let text = await res.text();

  // Expired STS token → refresh once and retry transparently.
  if (!res.ok && /ExpiredToken|RequestExpired|InvalidClientTokenId/i.test(text)) {
    creds = await awsCredentials(runtime, { forceRefresh: true });
    res = await send();
    text = await res.text();
  }
  if (!res.ok) throw parseAwsError(res.status, text);
  return xml.parse(text);
}

/** Call a JSON (x-amz-target) AWS service with the same refresh behaviour. */
// deno-lint-ignore no-explicit-any -- AWS JSON shapes vary per action
async function jsonApi(runtime: AwsRuntime, opts: {
  service: string; host: string; target: string; payload: unknown; region?: string; contentType?: string;
}): Promise<any> {
  const rgn = opts.region || runtime.region;
  let creds = await awsCredentials(runtime);
  const body = JSON.stringify(opts.payload);
  const send = () => signedFetch({
    creds, region: rgn, service: opts.service, host: opts.host, body,
    contentType: opts.contentType ?? "application/x-amz-json-1.1", target: opts.target,
  });
  let res = await send();
  let text = await res.text();
  if (!res.ok && /ExpiredToken|RequestExpired|InvalidClientTokenId/i.test(text)) {
    creds = await awsCredentials(runtime, { forceRefresh: true });
    res = await send();
    text = await res.text();
  }
  if (!res.ok) throw parseAwsError(res.status, text);
  return text ? JSON.parse(text) : {};
}

/** XML `<item>` sets parse to an object when there is exactly one entry. */
// deno-lint-ignore no-explicit-any -- normalizing AWS XML item sets
export function items(set: any): any[] {
  if (!set) return [];
  const raw = set.item ?? set;
  if (raw === undefined || raw === null) return [];
  return Array.isArray(raw) ? raw : [raw];
}

/* -------------------------------------------------- network autoselection */

export interface AwsNetwork {
  vpcId: string;
  subnetId: string;
  securityGroupId: string;
  availabilityZone: string | null;
  assignsPublicIp: boolean;
  /** Where each value came from: configured, default-vpc, created, discovered. */
  source: Record<string, string>;
  /** Human-readable notes shown in the admin UI / provisioning timeline. */
  guidance: string[];
}

export const LAB_SECURITY_GROUP_NAME = "skilllabs-lab-sg";

export async function listVpcs(runtime: AwsRuntime, region?: string) {
  const res = await ec2(runtime, "DescribeVpcs", {}, region);
  return items(res?.DescribeVpcsResponse?.vpcSet).map((v) => ({
    vpc_id: String(v.vpcId),
    cidr: String(v.cidrBlock ?? ""),
    is_default: String(v.isDefault) === "true",
    state: String(v.state ?? ""),
    name: items(v.tagSet).find((t) => t.key === "Name")?.value ?? null,
  }));
}

/**
 * Availability zones in `region` that actually offer `instanceType`.
 * Older zones (e.g. us-east-1e) do not support modern families like t3/m6i, and EC2 only
 * fails at RunInstances time — so we filter candidate subnets up front.
 */
export async function listInstanceTypeZones(
  runtime: AwsRuntime,
  region: string,
  instanceType: string,
): Promise<string[]> {
  const p = new URLSearchParams();
  applyFilters(p, [{ Name: "instance-type", Values: [instanceType] }]);
  const params: Record<string, string> = { LocationType: "availability-zone" };
  for (const [k, v] of p) params[k] = v;
  try {
    const res = await ec2(runtime, "DescribeInstanceTypeOfferings", params, region);
    return items(res?.DescribeInstanceTypeOfferingsResponse?.instanceTypeOfferingSet)
      .map((o) => String(o.location ?? ""))
      .filter(Boolean);
  } catch {
    // Missing ec2:DescribeInstanceTypeOfferings permission → skip the filter rather than block.
    return [];
  }
}

export async function listSubnets(runtime: AwsRuntime, vpcId?: string, region?: string) {
  const params: Record<string, string> = {};
  if (vpcId) {
    const p = new URLSearchParams();
    applyFilters(p, [{ Name: "vpc-id", Values: [vpcId] }]);
    for (const [k, v] of p) params[k] = v;
  }
  const res = await ec2(runtime, "DescribeSubnets", params, region);
  return items(res?.DescribeSubnetsResponse?.subnetSet).map((s) => ({
    subnet_id: String(s.subnetId),
    vpc_id: String(s.vpcId),
    cidr: String(s.cidrBlock ?? ""),
    availability_zone: String(s.availabilityZone ?? ""),
    available_ips: Number(s.availableIpAddressCount ?? 0),
    map_public_ip: String(s.mapPublicIpOnLaunch) === "true",
    default_for_az: String(s.defaultForAz) === "true",
    name: items(s.tagSet).find((t) => t.key === "Name")?.value ?? null,
  }));
}

export async function listSecurityGroups(runtime: AwsRuntime, vpcId?: string, region?: string) {
  const params: Record<string, string> = {};
  if (vpcId) {
    const p = new URLSearchParams();
    applyFilters(p, [{ Name: "vpc-id", Values: [vpcId] }]);
    for (const [k, v] of p) params[k] = v;
  }
  const res = await ec2(runtime, "DescribeSecurityGroups", params, region);
  return items(res?.DescribeSecurityGroupsResponse?.securityGroupInfo).map((g) => {
    const ports = items(g.ipPermissions).map((p) => Number(p.fromPort ?? 0)).filter(Boolean);
    return {
      group_id: String(g.groupId),
      group_name: String(g.groupName ?? ""),
      vpc_id: String(g.vpcId ?? ""),
      description: String(g.groupDescription ?? ""),
      open_ports: ports,
      allows_rdp: ports.includes(3389),
      allows_ssh: ports.includes(22),
    };
  });
}

async function createLabSecurityGroup(runtime: AwsRuntime, vpcId: string, region: string, cidr: string) {
  const created = await ec2(runtime, "CreateSecurityGroup", {
    GroupName: `${LAB_SECURITY_GROUP_NAME}-${vpcId.slice(-8)}`,
    GroupDescription: "SkillLabs remote lab access (RDP/SSH) via the Guacamole gateway",
    VpcId: vpcId,
  }, region);
  const groupId = String(created?.CreateSecurityGroupResponse?.groupId);

  const ingress: Record<string, string> = {};
  [
    { port: 3389, desc: "RDP from Guacamole gateway" },
    { port: 22, desc: "SSH from Guacamole gateway" },
  ].forEach((rule, i) => {
    const n = i + 1;
    ingress[`IpPermissions.${n}.IpProtocol`] = "tcp";
    ingress[`IpPermissions.${n}.FromPort`] = String(rule.port);
    ingress[`IpPermissions.${n}.ToPort`] = String(rule.port);
    ingress[`IpPermissions.${n}.IpRanges.1.CidrIp`] = cidr;
    ingress[`IpPermissions.${n}.IpRanges.1.Description`] = rule.desc;
  });
  await ec2(runtime, "AuthorizeSecurityGroupIngress", { GroupId: groupId, ...ingress }, region);
  return groupId;
}

/**
 * Pick a VPC, subnet and security group that Guacamole can actually reach.
 *
 * Order of preference: explicitly configured values → default VPC → the only
 * VPC in the region. Subnets that auto-assign a public IP win, because the
 * gateway connects over the instance's public address. When no lab security
 * group exists one is created with RDP + SSH open to the configured gateway CIDR.
 */
export async function ensureAwsNetwork(
  runtime: AwsRuntime,
  region: string,
  overrides?: { vpcId?: string; subnetId?: string; securityGroupId?: string; instanceType?: string },
): Promise<AwsNetwork> {
  const guidance: string[] = [];
  const source: Record<string, string> = {};

  let subnetId = overrides?.subnetId || (region === runtime.region ? runtime.subnetId : "");
  let vpcId = overrides?.vpcId || (region === runtime.region ? runtime.vpcId : "");
  let securityGroupId = overrides?.securityGroupId || (region === runtime.region ? runtime.securityGroupId : "");
  let availabilityZone: string | null = null;
  let assignsPublicIp = false;

  if (subnetId) {
    const found = (await listSubnets(runtime, undefined, region)).find((s) => s.subnet_id === subnetId);
    if (!found) {
      throw new AwsConfigError(
        `Configured subnet ${subnetId} does not exist in ${region}.`,
        `Resource Providers → ${runtime.displayName}`,
        "Pick a subnet for this region with the subnet picker, or clear it to let the platform choose automatically.",
        ["subnet_id"],
      );
    }
    vpcId = found.vpc_id;
    availabilityZone = found.availability_zone;
    assignsPublicIp = found.map_public_ip;
    source.subnet = "configured";
    source.vpc = "from-subnet";
    if (overrides?.instanceType) {
      const zones = await listInstanceTypeZones(runtime, region, overrides.instanceType);
      if (zones.length && !zones.includes(found.availability_zone)) {
        throw new AwsConfigError(
          `Instance type ${overrides.instanceType} is not offered in ${found.availability_zone} (subnet ${subnetId}).`,
          `Resource Providers → ${runtime.displayName}`,
          `Pick a subnet in one of: ${zones.slice(0, 6).join(", ")}, or change the template's instance type.`,
          ["subnet_id"],
        );
      }
    }
  } else {
    if (!vpcId) {
      const vpcs = await listVpcs(runtime, region);
      if (!vpcs.length) {
        throw new AwsConfigError(
          `No VPC exists in ${region}.`,
          `Resource Providers → ${runtime.displayName}`,
          `Create a VPC with at least one public subnet in ${region}, then re-run the network check.`,
          ["vpc_id"],
        );
      }
      const chosen = vpcs.find((v) => v.is_default) ?? vpcs[0];
      vpcId = chosen.vpc_id;
      source.vpc = chosen.is_default ? "default-vpc" : "discovered";
      if (!chosen.is_default) guidance.push(`No default VPC in ${region}; using ${vpcId}.`);
    } else {
      source.vpc = "configured";
    }

    let subnets = (await listSubnets(runtime, vpcId, region)).filter((s) => s.available_ips > 0);
    if (subnets.length && overrides?.instanceType) {
      const zones = await listInstanceTypeZones(runtime, region, overrides.instanceType);
      if (zones.length) {
        const supported = subnets.filter((s) => zones.includes(s.availability_zone));
        if (supported.length) {
          if (supported.length !== subnets.length) {
            guidance.push(
              `Restricted subnet choice to zones offering ${overrides.instanceType}: ${zones.join(", ")}.`,
            );
          }
          subnets = supported;
        } else {
          throw new AwsConfigError(
            `No subnet in VPC ${vpcId} sits in an availability zone that offers ${overrides.instanceType} (${region}).`,
            `Resource Providers → ${runtime.displayName}`,
            `Create a subnet in one of: ${zones.slice(0, 6).join(", ")}, or choose a different instance type on the template.`,
            ["subnet_id"],
          );
        }
      }
    }
    if (!subnets.length) {
      throw new AwsConfigError(
        `VPC ${vpcId} has no subnet with free IP addresses in ${region}.`,
        `Resource Providers → ${runtime.displayName}`,
        "Add a subnet with available addresses (ideally one that auto-assigns public IPs) to this VPC.",
        ["subnet_id"],
      );
    }
    const preferred = subnets.filter((s) => s.map_public_ip).sort((a, b) => b.available_ips - a.available_ips);
    const chosenSubnet = preferred[0] ?? subnets.sort((a, b) => b.available_ips - a.available_ips)[0];
    subnetId = chosenSubnet.subnet_id;
    availabilityZone = chosenSubnet.availability_zone;
    assignsPublicIp = chosenSubnet.map_public_ip;
    source.subnet = "auto-selected";
    if (!assignsPublicIp) {
      guidance.push(
        `Subnet ${subnetId} does not auto-assign public IPs. A public IP is requested at launch; ` +
        "make sure the subnet's route table has an internet gateway or Guacamole will not reach the instance.",
      );
    }
  }

  if (securityGroupId) {
    const groups = await listSecurityGroups(runtime, vpcId, region);
    const sg = groups.find((g) => g.group_id === securityGroupId);
    if (!sg) {
      throw new AwsConfigError(
        `Security group ${securityGroupId} is not in VPC ${vpcId} (${region}).`,
        `Resource Providers → ${runtime.displayName}`,
        "Choose a security group that belongs to the selected VPC, or clear it for automatic selection.",
        ["security_group_id"],
      );
    }
    source.security_group = "configured";
    if (!sg.allows_rdp && !sg.allows_ssh) {
      guidance.push(
        `Security group ${sg.group_name} allows neither RDP (3389) nor SSH (22). ` +
        `Add an inbound rule from ${runtime.gatewayCidr} or Guacamole cannot connect.`,
      );
    }
  } else {
    const groups = await listSecurityGroups(runtime, vpcId, region);
    const existing = groups.find((g) => g.group_name.startsWith(LAB_SECURITY_GROUP_NAME));
    if (existing) {
      securityGroupId = existing.group_id;
      source.security_group = "discovered";
    } else {
      securityGroupId = await createLabSecurityGroup(runtime, vpcId, region, runtime.gatewayCidr);
      source.security_group = "created";
      guidance.push(
        `Created security group ${securityGroupId} allowing RDP/SSH from ${runtime.gatewayCidr}.` +
        (runtime.gatewayCidr === "0.0.0.0/0"
          ? " Set a Gateway CIDR on the provider to restrict this to the Guacamole gateway."
          : ""),
      );
    }
  }

  return { vpcId, subnetId, securityGroupId, availabilityZone, assignsPublicIp, source, guidance };
}

/* ------------------------------------------------------------------- AMI */

const SSM_AMI_PARAMS: { match: RegExp; parameter: string }[] = [
  { match: /win|rdp|2022|2019/i, parameter: "/aws/service/ami-windows-latest/Windows_Server-2022-English-Full-Base" },
  { match: /ubuntu/i, parameter: "/aws/service/canonical/ubuntu/server/22.04/stable/current/amd64/hvm/ebs-gp2/ami-id" },
  { match: /.*/, parameter: "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64" },
];

/** Resolve the AMI for a template: explicit ami-xxx → provider default → latest public AMI. */
export async function resolveAwsImage(
  runtime: AwsRuntime,
  region: string,
  opts: { imageRef?: string | null; osImage?: string | null },
): Promise<{ amiId: string; source: string; parameter?: string }> {
  const explicit = str(opts.imageRef);
  if (/^ami-[0-9a-f]+$/i.test(explicit)) return { amiId: explicit, source: "template" };
  if (/^ami-[0-9a-f]+$/i.test(runtime.defaultAmiId)) return { amiId: runtime.defaultAmiId, source: "provider" };

  const parameter = (SSM_AMI_PARAMS.find((p) => p.match.test(opts.osImage ?? "")) ?? SSM_AMI_PARAMS[2]).parameter;
  const res = await jsonApi(runtime, {
    service: "ssm", host: `ssm.${region}.amazonaws.com`, target: "AmazonSSM.GetParameter",
    payload: { Name: parameter }, region,
  });
  const amiId = res?.Parameter?.Value;
  if (!amiId) throw new Error(`Could not resolve an AMI for ${region} from SSM parameter ${parameter}`);
  return { amiId, source: "ssm-latest", parameter };
}

/* ----------------------------------------------------------- lifecycle */

export interface AwsInstance {
  instanceId: string;
  privateIp: string | null;
  publicIp: string | null;
  state: string;
  instanceType: string;
  availabilityZone: string | null;
  launchTime: string | null;
  tags: Record<string, string>;
}

// deno-lint-ignore no-explicit-any -- AWS XML instance shape
function mapInstance(inst: any): AwsInstance {
  return {
    instanceId: String(inst.instanceId),
    privateIp: inst.privateIpAddress ? String(inst.privateIpAddress) : null,
    publicIp: inst.ipAddress ? String(inst.ipAddress) : null,
    state: String(inst.instanceState?.name ?? "unknown"),
    instanceType: String(inst.instanceType ?? ""),
    availabilityZone: inst.placement?.availabilityZone ? String(inst.placement.availabilityZone) : null,
    launchTime: inst.launchTime ? String(inst.launchTime) : null,
    tags: Object.fromEntries(items(inst.tagSet).map((t) => [String(t.key), String(t.value ?? "")])),
  };
}

export function buildLabTags(input: {
  labName: string;
  templateId: string;
  vmRecordId: string;
  ownerEmail: string | null;
  ownerId: string;
  extra?: Record<string, string>;
}): Record<string, string> {
  return {
    Name: input.labName.slice(0, 128),
    "skilllabs:managed": "true",
    "skilllabs:lab-template": input.templateId,
    "skilllabs:vm-record": input.vmRecordId,
    "skilllabs:owner": (input.ownerEmail || input.ownerId).slice(0, 255),
    "skilllabs:owner-id": input.ownerId,
    "skilllabs:launched-at": new Date().toISOString(),
    ...(input.extra ?? {}),
  };
}

function tagSpecParams(tags: Record<string, string>, resourceTypes = ["instance", "volume"]) {
  const params: Record<string, string> = {};
  resourceTypes.forEach((type, ti) => {
    params[`TagSpecification.${ti + 1}.ResourceType`] = type;
    Object.entries(tags).forEach(([k, v], i) => {
      params[`TagSpecification.${ti + 1}.Tag.${i + 1}.Key`] = k;
      params[`TagSpecification.${ti + 1}.Tag.${i + 1}.Value`] = v;
    });
  });
  return params;
}

/** Launch a lab EC2 instance. Returns as soon as AWS accepts the request. */
export async function runLabInstance(runtime: AwsRuntime, opts: {
  region: string;
  amiId: string;
  instanceType: string;
  network: AwsNetwork;
  tags: Record<string, string>;
  userData?: string | null;
}): Promise<AwsInstance> {
  const params: Record<string, string> = {
    ImageId: opts.amiId,
    InstanceType: opts.instanceType,
    MinCount: "1",
    MaxCount: "1",
    "NetworkInterface.1.DeviceIndex": "0",
    "NetworkInterface.1.SubnetId": opts.network.subnetId,
    "NetworkInterface.1.AssociatePublicIpAddress": "true",
    "NetworkInterface.1.SecurityGroupId.1": opts.network.securityGroupId,
    "NetworkInterface.1.DeleteOnTermination": "true",
    "Monitoring.Enabled": "true",
    ...tagSpecParams(opts.tags),
  };
  if (runtime.keyName) params.KeyName = runtime.keyName;
  if (runtime.instanceProfileArn) params["IamInstanceProfile.Arn"] = runtime.instanceProfileArn;
  if (opts.userData) params.UserData = btoa(opts.userData);

  const res = await ec2(runtime, "RunInstances", params, opts.region);
  const inst = items(res?.RunInstancesResponse?.instancesSet)[0];
  if (!inst) throw new Error("RunInstances returned no instance");
  return mapInstance(inst);
}

export async function describeInstance(runtime: AwsRuntime, instanceId: string, region?: string): Promise<AwsInstance | null> {
  try {
    const res = await ec2(runtime, "DescribeInstances", { "InstanceId.1": instanceId }, region);
    const reservation = items(res?.DescribeInstancesResponse?.reservationSet)[0];
    const inst = items(reservation?.instancesSet)[0];
    return inst ? mapInstance(inst) : null;
  } catch (e) {
    if (e instanceof AwsApiError && /NotFound/i.test(e.code)) return null;
    throw e;
  }
}

export type AwsOpResult = { ok: true; missing?: boolean } | { ok: false; error: string };

async function lifecycleOp(runtime: AwsRuntime, action: string, instanceId: string, region?: string): Promise<AwsOpResult> {
  try {
    await ec2(runtime, action, { "InstanceId.1": instanceId }, region);
    return { ok: true };
  } catch (e) {
    if (e instanceof AwsApiError && /NotFound/i.test(e.code)) return { ok: true, missing: true };
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export const stopInstance = (r: AwsRuntime, id: string, region?: string) => lifecycleOp(r, "StopInstances", id, region);
export const startInstance = (r: AwsRuntime, id: string, region?: string) => lifecycleOp(r, "StartInstances", id, region);
export const terminateInstance = (r: AwsRuntime, id: string, region?: string) => lifecycleOp(r, "TerminateInstances", id, region);

/** Map an EC2 instance state to the platform's vm status enum. */
export function awsStateToVmStatus(state: string): "provisioning" | "running" | "stopped" | "deallocated" | "terminated" | "failed" {
  switch (state) {
    case "pending": return "provisioning";
    case "running": return "running";
    case "stopping":
    case "stopped": return "stopped";
    case "shutting-down":
    case "terminated": return "terminated";
    default: return "failed";
  }
}

/* ------------------------------------------------------- observability */

export interface AwsEvent {
  step: string;
  status: "success" | "failed" | "running" | "info";
  message: string;
  at: string | null;
  // deno-lint-ignore no-explicit-any -- passthrough detail payload
  detail?: any;
}

/** EC2 status checks + scheduled events, translated into timeline entries. */
export async function instanceStatusEvents(runtime: AwsRuntime, instanceId: string, region?: string): Promise<AwsEvent[]> {
  const out: AwsEvent[] = [];
  try {
    const res = await ec2(runtime, "DescribeInstanceStatus", {
      "InstanceId.1": instanceId,
      IncludeAllInstances: "true",
    }, region);
    const status = items(res?.DescribeInstanceStatusResponse?.instanceStatusSet)[0];
    if (!status) return out;

    const sys = String(status.systemStatus?.status ?? "unknown");
    const inst = String(status.instanceStatus?.status ?? "unknown");
    out.push({
      step: "aws-system-status",
      status: sys === "ok" ? "success" : sys === "initializing" ? "running" : "failed",
      message: `EC2 system status check: ${sys}`,
      at: new Date().toISOString(),
      detail: { system_status: sys },
    });
    out.push({
      step: "aws-instance-status",
      status: inst === "ok" ? "success" : inst === "initializing" ? "running" : "failed",
      message: `EC2 instance reachability check: ${inst}`,
      at: new Date().toISOString(),
      detail: { instance_status: inst },
    });
    for (const ev of items(status.eventsSet)) {
      out.push({
        step: "aws-scheduled-event",
        status: "info",
        message: `${ev.code}: ${ev.description}`,
        at: ev.notBefore ? String(ev.notBefore) : null,
        detail: ev,
      });
    }
  } catch (e) {
    out.push({
      step: "aws-status-checks",
      status: "failed",
      message: `Could not read EC2 status checks: ${e instanceof Error ? e.message : String(e)}`,
      at: new Date().toISOString(),
    });
  }
  return out;
}

/** Tail of the instance system/console log (boot output, RDP/SSH readiness). */
export async function consoleOutputTail(
  runtime: AwsRuntime, instanceId: string, region?: string, lines = 40,
): Promise<{ text: string; timestamp: string | null } | null> {
  try {
    const res = await ec2(runtime, "GetConsoleOutput", { InstanceId: instanceId, Latest: "true" }, region);
    const body = res?.GetConsoleOutputResponse;
    if (!body?.output) return null;
    const decoded = new TextDecoder().decode(Uint8Array.from(atob(String(body.output)), (c) => c.charCodeAt(0)));
    return {
      text: decoded.split("\n").slice(-lines).join("\n"),
      timestamp: body.timestamp ? String(body.timestamp) : null,
    };
  } catch {
    return null;
  }
}

/** CloudWatch CPU + network metrics for the instance over the last N minutes. */
export async function cloudWatchSnapshot(
  runtime: AwsRuntime, instanceId: string, region?: string, minutes = 30,
): Promise<{ metric: string; datapoints: { at: string; value: number }[] }[]> {
  const rgn = region || runtime.region;
  const end = new Date();
  const start = new Date(end.getTime() - minutes * 60_000);
  const out: { metric: string; datapoints: { at: string; value: number }[] }[] = [];

  for (const metric of ["CPUUtilization", "NetworkIn", "StatusCheckFailed"]) {
    try {
      const params: Record<string, string> = {
        Action: "GetMetricStatistics",
        Version: "2010-08-01",
        Namespace: "AWS/EC2",
        MetricName: metric,
        "Dimensions.member.1.Name": "InstanceId",
        "Dimensions.member.1.Value": instanceId,
        StartTime: start.toISOString(),
        EndTime: end.toISOString(),
        Period: "300",
        "Statistics.member.1": "Average",
      };
      let creds = await awsCredentials(runtime);
      const body = new URLSearchParams(params).toString();
      const send = () => signedFetch({
        creds, region: rgn, service: "monitoring", host: `monitoring.${rgn}.amazonaws.com`,
        body, contentType: "application/x-www-form-urlencoded; charset=utf-8",
      });
      let res = await send();
      let text = await res.text();
      if (!res.ok && /ExpiredToken|RequestExpired/i.test(text)) {
        creds = await awsCredentials(runtime, { forceRefresh: true });
        res = await send();
        text = await res.text();
      }
      if (!res.ok) continue;
      const parsed = xml.parse(text);
      const points = items(parsed?.GetMetricStatisticsResponse?.GetMetricStatisticsResult?.Datapoints)
        .map((d) => ({ at: String(d.Timestamp), value: Number(d.Average ?? 0) }))
        .sort((a, b) => a.at.localeCompare(b.at));
      if (points.length) out.push({ metric, datapoints: points });
    } catch { /* metrics are best-effort */ }
  }
  return out;
}

/** Optional CloudWatch Logs tail when the provider has a log group configured. */
export async function cloudWatchLogTail(
  runtime: AwsRuntime, instanceId: string, region?: string, minutes = 60,
): Promise<{ at: string; message: string }[]> {
  if (!runtime.logGroup) return [];
  try {
    const res = await jsonApi(runtime, {
      service: "logs",
      host: `logs.${region || runtime.region}.amazonaws.com`,
      target: "Logs_20140328.FilterLogEvents",
      region,
      payload: {
        logGroupName: runtime.logGroup,
        startTime: Date.now() - minutes * 60_000,
        filterPattern: instanceId,
        limit: 50,
      },
    });
    // deno-lint-ignore no-explicit-any -- CW Logs event shape
    return (res?.events ?? []).map((e: any) => ({
      at: new Date(Number(e.timestamp)).toISOString(),
      message: String(e.message ?? "").slice(0, 500),
    }));
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------- pricing */

/** On-demand USD/hour for common lab instance types (us-east-1 baseline). */
const AWS_HOURLY_USD: Record<string, number> = {
  "t3.micro": 0.0104, "t3.small": 0.0208, "t3.medium": 0.0416, "t3.large": 0.0832, "t3.xlarge": 0.1664,
  "t3a.medium": 0.0376, "t3a.large": 0.0752,
  "t2.micro": 0.0116, "t2.small": 0.023, "t2.medium": 0.0464, "t2.large": 0.0928,
  "m5.large": 0.096, "m5.xlarge": 0.192, "m5.2xlarge": 0.384,
  "m6i.large": 0.096, "m6i.xlarge": 0.192,
  "c5.large": 0.085, "c5.xlarge": 0.17,
  "r5.large": 0.126, "r5.xlarge": 0.252,
};

/** Rough regional uplift vs. us-east-1 for the on-demand estimate. */
const REGION_MULTIPLIER: Record<string, number> = {
  "us-east-1": 1, "us-east-2": 1, "us-west-1": 1.15, "us-west-2": 1,
  "eu-west-1": 1.08, "eu-central-1": 1.12, "eu-west-2": 1.1,
  "ap-south-1": 1.02, "ap-southeast-1": 1.18, "ap-southeast-2": 1.2, "ap-northeast-1": 1.22,
  "sa-east-1": 1.5, "ca-central-1": 1.05,
};

export function awsHourlyRate(instanceType: string, region: string): number {
  const base = AWS_HOURLY_USD[instanceType] ?? 0.05;
  return Number((base * (REGION_MULTIPLIER[region] ?? 1.1)).toFixed(4));
}

/** Normalize a template vm_size into a real EC2 instance type. */
export function resolveInstanceType(vmSize: string | null | undefined, runtime: AwsRuntime): string {
  const v = str(vmSize);
  if (/^[a-z0-9]+\.[a-z0-9]+$/.test(v)) return v;
  const azureMap: Record<string, string> = {
    Standard_B1s: "t3.micro", Standard_B2s: "t3.medium", Standard_B2ms: "t3.large",
    Standard_D2s_v3: "m5.large", Standard_D2as_v5: "m6i.large", Standard_E2s_v3: "r5.large",
  };
  return azureMap[v] ?? runtime.defaultInstanceType;
}
