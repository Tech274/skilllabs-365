// Region selection strategy for AWS labs.
//
// A template may pin a region, but a pinned/default region is no longer required
// (Admin → Resource Providers keeps it optional). This module walks an ordered
// list of candidate regions and picks the first one that actually offers the
// requested instance type, recording *why* it was chosen so provisioning
// attempts can be audited.
import {
  AwsConfigError, ec2, items, listInstanceTypeZones, normalizeAwsRegion, type AwsRuntime,
} from "./aws-runtime.ts";

export interface RegionCandidateResult {
  region: string;
  source: string;
  eligible: boolean;
  zones: string[];
  reason: string;
}

export interface RegionSelection {
  /** Region provisioning must use. */
  region: string;
  /** Where the winning region came from (template / account default / discovered). */
  source: string;
  /** Zones in that region that offer the instance type ([] when the check was skipped). */
  zones: string[];
  /** Null when the first preference won; otherwise why we moved off it. */
  fallback_reason: string | null;
  /** Full audit trail of every region we evaluated, in order. */
  evaluated: RegionCandidateResult[];
  instance_type: string;
}

/** Regions enabled for this AWS account (opt-in regions excluded automatically). */
export async function listEnabledRegions(runtime: AwsRuntime, region?: string): Promise<string[]> {
  try {
    const res = await ec2(runtime, "DescribeRegions", { AllRegions: "false" }, region ?? runtime.region);
    return items(res?.DescribeRegionsResponse?.regionInfo)
      .map((r) => String(r.regionName ?? ""))
      .filter(Boolean);
  } catch {
    // Missing ec2:DescribeRegions → fall back to the explicit preferences only.
    return [];
  }
}

/** Ordered, de-duplicated candidate list from the template, account and discovery. */
function buildCandidates(input: {
  templateRegion?: unknown;
  runtime: AwsRuntime;
  allowedRegions: string[];
  discovered: string[];
}): { region: string; source: string }[] {
  const out: { region: string; source: string }[] = [];
  const seen = new Set<string>();
  const push = (value: unknown, source: string) => {
    const r = normalizeAwsRegion(value);
    if (!r || seen.has(r)) return;
    if (input.allowedRegions.length && !input.allowedRegions.includes(r)) return;
    seen.add(r);
    out.push({ region: r, source });
  };
  push(input.templateRegion, "template region");
  push(input.runtime.region, "account default region");
  for (const r of input.allowedRegions) push(r, "account allowed region");
  for (const r of input.discovered) push(r, "discovered enabled region");
  return out;
}

/**
 * Pick the first candidate region that offers `instanceType`.
 *
 * Throws an actionable `AwsConfigError` when no candidate has capacity for the
 * instance type, so the UI can tell the operator exactly what to change.
 */
export async function selectAwsRegion(opts: {
  runtime: AwsRuntime;
  instanceType: string;
  templateRegion?: unknown;
  /** Max regions probed before giving up (DescribeInstanceTypeOfferings per region). */
  maxProbes?: number;
}): Promise<RegionSelection> {
  const { runtime, instanceType } = opts;
  const allowedRegions = (Array.isArray((runtime.config as Record<string, unknown>)?.allowed_regions)
    ? ((runtime.config as Record<string, unknown>).allowed_regions as unknown[])
    : [])
    .map((r) => normalizeAwsRegion(r))
    .filter((r): r is string => Boolean(r));

  const discovered = await listEnabledRegions(runtime);
  const candidates = buildCandidates({
    templateRegion: opts.templateRegion,
    runtime,
    allowedRegions,
    discovered,
  });

  if (!candidates.length) {
    throw new AwsConfigError(
      "No AWS region is available for this account. Set a default region or enable regions on the AWS account.",
      `Resource Providers → ${runtime.displayName} → Default region`,
      "Add a default region (e.g. us-east-1) on the AWS resource provider account, or grant ec2:DescribeRegions so regions can be discovered automatically.",
      ["default_region"],
    );
  }

  const evaluated: RegionCandidateResult[] = [];
  const limit = Math.max(1, opts.maxProbes ?? 8);

  for (const candidate of candidates.slice(0, limit)) {
    let zones: string[] = [];
    try {
      zones = await listInstanceTypeZones(runtime, candidate.region, instanceType);
    } catch (e) {
      evaluated.push({
        ...candidate,
        eligible: false,
        zones: [],
        reason: `Capacity lookup failed: ${e instanceof Error ? e.message : String(e)}`,
      });
      continue;
    }

    if (zones.length === 0) {
      // An empty list can mean "not offered" or "no permission to check".
      // listInstanceTypeZones swallows permission errors and returns [], so treat
      // the first preference optimistically and keep it as a last-resort choice.
      evaluated.push({
        ...candidate,
        eligible: false,
        zones,
        reason: `${instanceType} is not offered in ${candidate.region} (or capacity could not be verified).`,
      });
      continue;
    }

    evaluated.push({
      ...candidate,
      eligible: true,
      zones,
      reason: `${instanceType} available in ${zones.length} zone${zones.length === 1 ? "" : "s"}: ${zones.join(", ")}`,
    });
    const first = evaluated[0];
    return {
      region: candidate.region,
      source: candidate.source,
      zones,
      fallback_reason: first.region === candidate.region
        ? null
        : `${first.region} (${first.source}) rejected — ${first.reason} Falling back to ${candidate.region}.`,
      evaluated,
      instance_type: instanceType,
    };
  }

  // Nothing verified. If every probe came back empty (typically a missing
  // ec2:DescribeInstanceTypeOfferings permission) we still proceed with the
  // first preference rather than blocking the launch.
  const unverifiedOnly = evaluated.every((e) => e.zones.length === 0 && !/failed/i.test(e.reason));
  if (unverifiedOnly && candidates.length) {
    const first = candidates[0];
    return {
      region: first.region,
      source: first.source,
      zones: [],
      fallback_reason:
        `Capacity for ${instanceType} could not be verified in any candidate region (grant ec2:DescribeInstanceTypeOfferings for exact placement). Proceeding with ${first.region}.`,
      evaluated,
      instance_type: instanceType,
    };
  }

  throw new AwsConfigError(
    `No available AWS region offers ${instanceType} for account "${runtime.displayName}". Checked: ${
      evaluated.map((e) => `${e.region} (${e.reason})`).join("; ")
    }`,
    `Resource Providers → ${runtime.displayName} → Default region`,
    `Pick a different instance type on the lab template, enable a region that offers ${instanceType}, or set a default region that supports it.`,
    ["default_region", "vm_size"],
  );
}
