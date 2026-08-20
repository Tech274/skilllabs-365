// Cross-region failover checks and guidance for AWS labs.
//
// The platform runs labs out of East US (us-east-1) and Central India
// (ap-south-1). When one of those regions — or a dependency in it — is
// interrupted, labs must be able to launch from the other one. This module
// answers, per candidate region:
//
//   * do the provider credentials work there at all?
//   * is there a usable VPC / subnet / security group?
//   * is the lab's instance type actually offered in that region?
//   * what does the same lab cost there?
//
// The result is a ranked recommendation plus explicit guidance for whatever is
// missing, so an admin can pre-stage the failover region instead of discovering
// the gap during an outage.
import {
  awsCredentials, awsHourlyRate, ec2, ensureAwsNetwork, items, listSubnets, listVpcs,
  normalizeAwsRegion, type AwsRuntime,
} from "./aws-runtime.ts";

/** Regions the platform deploys labs into, and who covers for whom. */
export const REGION_PAIRS: Record<string, string> = {
  "us-east-1": "ap-south-1",
  "ap-south-1": "us-east-1",
  "us-east-2": "us-east-1",
  "eu-west-1": "us-east-1",
};

export const REGION_LABELS: Record<string, string> = {
  "us-east-1": "East US (N. Virginia)",
  "ap-south-1": "Central India (Mumbai)",
};

export interface RegionReadiness {
  region: string;
  label: string;
  role: "primary" | "failover";
  status: "ready" | "degraded" | "unavailable";
  credentials_ok: boolean;
  instance_type: string;
  instance_type_offered: boolean | null;
  vpc_id: string | null;
  subnet_id: string | null;
  security_group_id: string | null;
  subnets_with_public_ip: number;
  hourly_rate: number | null;
  latency_note: string | null;
  findings: string[];
  guidance: string[];
}

export interface FailoverReport {
  checked_at: string;
  primary_region: string;
  candidate_regions: string[];
  regions: RegionReadiness[];
  /** Best region to fail over to right now, or null when none is usable. */
  recommended_failover: string | null;
  failover_ready: boolean;
  summary: string;
}

async function instanceTypeOffered(
  runtime: AwsRuntime,
  region: string,
  instanceType: string,
): Promise<boolean | null> {
  try {
    const res = await ec2(runtime, "DescribeInstanceTypeOfferings", {
      LocationType: "region",
      "Filter.1.Name": "instance-type",
      "Filter.1.Value.1": instanceType,
    }, region);
    return items(res?.DescribeInstanceTypeOfferingsResponse?.instanceTypeOfferingSet).length > 0;
  } catch {
    return null; // missing ec2:DescribeInstanceTypeOfferings — inconclusive, not fatal
  }
}

async function checkRegion(opts: {
  runtime: AwsRuntime;
  region: string;
  primaryRegion: string;
  instanceType: string;
  /** Only probe/create network in the primary region; candidates are read-only. */
  allowEnsure: boolean;
}): Promise<RegionReadiness> {
  const { runtime, region, primaryRegion, instanceType } = opts;
  const findings: string[] = [];
  const guidance: string[] = [];
  const readiness: RegionReadiness = {
    region,
    label: REGION_LABELS[region] ?? region,
    role: region === primaryRegion ? "primary" : "failover",
    status: "ready",
    credentials_ok: false,
    instance_type: instanceType,
    instance_type_offered: null,
    vpc_id: null,
    subnet_id: null,
    security_group_id: null,
    subnets_with_public_ip: 0,
    hourly_rate: awsHourlyRate(instanceType, region),
    latency_note: null,
    findings,
    guidance,
  };

  // --- credentials ---------------------------------------------------------
  try {
    await awsCredentials(runtime);
    readiness.credentials_ok = true;
  } catch (e) {
    findings.push(`Credentials unusable: ${e instanceof Error ? e.message : String(e)}`);
    guidance.push("Fix the provider credentials in Admin → Resource Providers before relying on this region.");
    readiness.status = "unavailable";
    return readiness;
  }

  // --- network -------------------------------------------------------------
  try {
    const vpcs = await listVpcs(runtime, region);
    if (!vpcs.length) {
      findings.push("No VPC exists in this region.");
      guidance.push(`Create (or restore the default) VPC in ${region} so labs can fail over here.`);
      readiness.status = "unavailable";
    } else {
      const vpc = vpcs.find((v) => v.is_default) ?? vpcs[0];
      readiness.vpc_id = vpc.vpc_id;
      const subnets = await listSubnets(runtime, vpc.vpc_id, region);
      readiness.subnets_with_public_ip = subnets.filter((s) => s.map_public_ip).length;
      if (!subnets.length) {
        findings.push(`VPC ${vpc.vpc_id} has no subnets.`);
        guidance.push(`Add at least one public subnet to ${vpc.vpc_id} in ${region}.`);
        readiness.status = "unavailable";
      } else if (!readiness.subnets_with_public_ip) {
        findings.push("No subnet auto-assigns public IPv4 — the gateway needs a routable address.");
        guidance.push(`Enable auto-assign public IPv4 on a subnet in ${region} (the platform can do this automatically).`);
        if (readiness.status === "ready") readiness.status = "degraded";
      }
      if (opts.allowEnsure) {
        const net = await ensureAwsNetwork(runtime, region);
        readiness.subnet_id = net.subnetId;
        readiness.security_group_id = net.securityGroupId;
        readiness.vpc_id = net.vpcId;
      } else {
        readiness.subnet_id = subnets.find((s) => s.map_public_ip)?.subnet_id ?? subnets[0]?.subnet_id ?? null;
      }
    }
  } catch (e) {
    findings.push(`Network lookup failed: ${e instanceof Error ? e.message : String(e)}`);
    guidance.push(`Grant ec2:Describe* in ${region} to the provisioning role.`);
    readiness.status = "unavailable";
  }

  // --- capacity ------------------------------------------------------------
  readiness.instance_type_offered = await instanceTypeOffered(runtime, region, instanceType);
  if (readiness.instance_type_offered === false) {
    findings.push(`Instance type ${instanceType} is not offered in ${region}.`);
    guidance.push(`Pick an instance type available in ${region} on the lab template, or the failover launch will fail.`);
    if (readiness.status === "ready") readiness.status = "degraded";
  }

  // --- user-experience note -------------------------------------------------
  if (readiness.role === "failover") {
    const crossContinent =
      (primaryRegion.startsWith("us-") && region.startsWith("ap-")) ||
      (primaryRegion.startsWith("ap-") && region.startsWith("us-"));
    readiness.latency_note = crossContinent
      ? `Failing over ${primaryRegion} → ${region} crosses continents: expect noticeably higher RDP/SSH latency for the session duration.`
      : `Failing over ${primaryRegion} → ${region} stays within the same geography; latency impact should be small.`;
    const delta = (readiness.hourly_rate ?? 0) - awsHourlyRate(instanceType, primaryRegion);
    if (Math.abs(delta) >= 0.001) {
      findings.push(
        `${instanceType} costs ${delta > 0 ? "+" : ""}${delta.toFixed(4)} USD/hour here compared with ${primaryRegion}.`,
      );
    }
  }

  if (!findings.length) findings.push("No blocking issues found.");
  return readiness;
}

/** Evaluate the primary region and its failover candidates. */
export async function evaluateFailover(opts: {
  runtime: AwsRuntime;
  primaryRegion: string;
  instanceType: string;
  candidateRegions?: string[] | null;
}): Promise<FailoverReport> {
  const primary = normalizeAwsRegion(opts.primaryRegion) || opts.runtime.region;
  const candidates = Array.from(
    new Set(
      (opts.candidateRegions?.map((r) => normalizeAwsRegion(r)).filter(Boolean) as string[] | undefined) ??
        [REGION_PAIRS[primary] ?? (primary === "us-east-1" ? "ap-south-1" : "us-east-1")],
    ),
  ).filter((r) => r !== primary);

  const regions: RegionReadiness[] = [];
  regions.push(
    await checkRegion({
      runtime: opts.runtime,
      region: primary,
      primaryRegion: primary,
      instanceType: opts.instanceType,
      allowEnsure: true,
    }),
  );
  for (const region of candidates) {
    regions.push(
      await checkRegion({
        runtime: opts.runtime,
        region,
        primaryRegion: primary,
        instanceType: opts.instanceType,
        allowEnsure: false,
      }),
    );
  }

  const usable = regions
    .filter((r) => r.role === "failover" && r.status !== "unavailable")
    .sort((a, b) => (a.status === b.status ? (a.hourly_rate ?? 0) - (b.hourly_rate ?? 0) : a.status === "ready" ? -1 : 1));

  const recommended = usable[0]?.region ?? null;
  const primaryState = regions[0];

  return {
    checked_at: new Date().toISOString(),
    primary_region: primary,
    candidate_regions: candidates,
    regions,
    recommended_failover: recommended,
    failover_ready: Boolean(recommended),
    summary: recommended
      ? `${primaryState.label} is ${primaryState.status}. If it is interrupted, labs can fail over to ${
        REGION_LABELS[recommended] ?? recommended
      }${usable[0].status === "degraded" ? " after clearing the listed guidance" : ""}.`
      : `No failover region is currently usable — labs in ${primaryState.label} have no alternative if that region is interrupted.`,
  };
}
