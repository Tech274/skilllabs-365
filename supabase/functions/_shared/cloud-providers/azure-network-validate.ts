// Azure network preflight: verifies the saved resource group / VNet / subnet
// actually exist in the subscription and live in the same region as the VM,
// BEFORE any NIC creation is attempted.
//
// Used by:
//   - `cloud-provider-accounts` (action: validate_network) → Settings → Network
//     "Validate Azure Network Settings" blocks saving invalid values.
//   - `provision-lab` → returns a clear, user-facing blocker instead of the
//     opaque Azure `InvalidResourceReference` NIC error.
import type { AzureNetworkDefaults } from "../azure-network-settings.ts";
import { normalizeAzureRegion, vnetIdFromSubnetId, resourceGroupFromId, type AzureRuntime } from "./azure-runtime.ts";

const NET_API = "2023-09-01";
const RG_API = "2021-04-01";

export interface NetworkIssue {
  code:
    | "ResourceGroupNotFound"
    | "VNetNotFound"
    | "SubnetNotFound"
    | "RegionMismatch"
    | "InvalidSubnetId"
    | "AuthFailed"
    | "ProbeFailed";
  message: string;
  setting: string;
  suggestion: string;
}

export interface AzureNetworkValidation {
  ok: boolean;
  checkedAt: string;
  region: string;
  resourceGroup: string;
  vnetName: string;
  subnetName: string;
  vnetId: string | null;
  subnetId: string | null;
  vnetRegion: string | null;
  addressPrefix: string | null;
  issues: NetworkIssue[];
  warnings: string[];
  summary: string;
}

export interface SubnetRef {
  subscriptionId: string;
  resourceGroup: string;
  vnetName: string;
  subnetName: string;
}

const SUBNET_RE =
  /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Network\/virtualNetworks\/([^/]+)\/subnets\/([^/]+)$/i;

/** Parse a fully-qualified subnet ARM id; returns null when malformed. */
export function parseSubnetId(id: string): SubnetRef | null {
  const m = SUBNET_RE.exec((id ?? "").trim().replace(/\/+$/, ""));
  if (!m) return null;
  return { subscriptionId: m[1], resourceGroup: m[2], vnetName: m[3], subnetName: m[4] };
}

/** True when two Azure regions refer to the same location ("East US" === "eastus"). */
export function sameRegion(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeAzureRegion(a) ?? String(a ?? "").toLowerCase().replace(/\s+/g, "");
  const nb = normalizeAzureRegion(b) ?? String(b ?? "").toLowerCase().replace(/\s+/g, "");
  return Boolean(na) && na === nb;
}

export interface NetworkFacts {
  resourceGroupExists: boolean;
  vnetExists: boolean;
  vnetRegion: string | null;
  subnetExists: boolean;
  addressPrefix: string | null;
}

/**
 * Pure evaluation of the observed ARM facts against the desired settings.
 * Kept separate from the HTTP calls so it is fully unit-testable.
 */
export function evaluateNetworkFacts(
  facts: NetworkFacts,
  target: { region: string; resourceGroup: string; vnetName: string; subnetName: string },
): NetworkIssue[] {
  const issues: NetworkIssue[] = [];
  const where = "Settings → Network";

  if (!facts.resourceGroupExists) {
    issues.push({
      code: "ResourceGroupNotFound",
      message: `Resource group "${target.resourceGroup}" does not exist in this subscription.`,
      setting: `${where} → Resource Group`,
      suggestion: `Create "${target.resourceGroup}" in Azure or point the Resource Group setting at an existing group.`,
    });
    return issues;
  }

  if (!facts.vnetExists) {
    issues.push({
      code: "VNetNotFound",
      message: `Virtual network "${target.vnetName}" was not found in resource group "${target.resourceGroup}".`,
      setting: `${where} → VNet Name`,
      suggestion:
        `Azure will reject the network interface with InvalidResourceReference. Set the VNet Name to a network that `
        + `exists in "${target.resourceGroup}", or clear the Subnet ID on the resource provider so the managed lab network is created.`,
    });
    return issues;
  }

  if (!sameRegion(facts.vnetRegion, target.region)) {
    issues.push({
      code: "RegionMismatch",
      message:
        `Virtual network "${target.vnetName}" is in region "${facts.vnetRegion ?? "unknown"}" but lab VMs are `
        + `provisioned in "${target.region}". A NIC cannot attach to a subnet in another region.`,
      setting: `${where} → VNet Name / provider default region`,
      suggestion:
        `Use a VNet located in ${target.region}, or change the resource provider's default region to `
        + `${facts.vnetRegion ?? "the VNet's region"}.`,
    });
  }

  if (!facts.subnetExists) {
    issues.push({
      code: "SubnetNotFound",
      message: `Subnet "${target.subnetName}" does not exist inside virtual network "${target.vnetName}".`,
      setting: `${where} → Subnet Name`,
      suggestion: `Create the subnet in Azure or set the Subnet Name to one of the VNet's existing subnets.`,
    });
  }

  return issues;
}

async function armToken(runtime: AzureRuntime): Promise<string> {
  const res = await fetch(`https://login.microsoftonline.com/${runtime.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: runtime.clientId,
      client_secret: runtime.clientSecret,
      scope: "https://management.azure.com/.default",
    }),
  });
  if (!res.ok) throw new Error(`Azure auth failed [${res.status}]: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()).access_token as string;
}

/**
 * Live validation of the saved network settings (or an explicit subnet id)
 * against ARM. Never throws: transport/auth problems surface as issues.
 */
export async function validateAzureNetwork(
  runtime: AzureRuntime,
  defaults: AzureNetworkDefaults,
  opts: { region?: string; subnetId?: string | null } = {},
): Promise<AzureNetworkValidation> {
  const region = normalizeAzureRegion(opts.region ?? runtime.defaultRegion) ?? "eastus";
  const explicit = opts.subnetId !== undefined ? opts.subnetId : runtime.subnetId;

  let resourceGroup = defaults.resourceGroup || runtime.resourceGroup;
  let vnetName = defaults.vnetName;
  let subnetName = defaults.subnetName;

  const base: AzureNetworkValidation = {
    ok: false,
    checkedAt: new Date().toISOString(),
    region,
    resourceGroup,
    vnetName,
    subnetName,
    vnetId: null,
    subnetId: explicit || null,
    vnetRegion: null,
    addressPrefix: null,
    issues: [],
    warnings: [],
    summary: "",
  };

  if (explicit) {
    const ref = parseSubnetId(explicit);
    if (!ref) {
      return {
        ...base,
        issues: [{
          code: "InvalidSubnetId",
          message: `"${explicit}" is not a fully-qualified subnet resource id.`,
          setting: `Resource Providers → ${runtime.displayName} → Subnet ID`,
          suggestion:
            "Use the full ARM id: /subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.Network/virtualNetworks/<vnet>/subnets/<subnet>.",
        }],
        summary: "The configured Subnet ID is malformed.",
      };
    }
    resourceGroup = ref.resourceGroup;
    vnetName = ref.vnetName;
    subnetName = ref.subnetName;
    base.resourceGroup = resourceGroup;
    base.vnetName = vnetName;
    base.subnetName = subnetName;
    base.vnetId = vnetIdFromSubnetId(explicit);
    if (ref.subscriptionId.toLowerCase() !== runtime.subscriptionId.toLowerCase()) {
      base.warnings.push(
        `Subnet ID points at subscription ${ref.subscriptionId}, which differs from the provider subscription ${runtime.subscriptionId}.`,
      );
    }
  }

  const sub = parseSubnetId(explicit || "")?.subscriptionId ?? runtime.subscriptionId;

  let token: string;
  try {
    token = await armToken(runtime);
  } catch (e) {
    return {
      ...base,
      issues: [{
        code: "AuthFailed",
        message: e instanceof Error ? e.message : "Azure sign-in failed.",
        setting: `Resource Providers → ${runtime.displayName} → Client Secret`,
        suggestion: "Re-enter the service principal client secret value, application id and tenant id.",
      }],
      summary: "Could not sign in to Azure to validate the network.",
    };
  }
  const auth = { authorization: `Bearer ${token}` };

  try {
    const rgRes = await fetch(
      `https://management.azure.com/subscriptions/${sub}/resourcegroups/${resourceGroup}?api-version=${RG_API}`,
      { headers: auth },
    );
    const vnetRes = await fetch(
      `https://management.azure.com/subscriptions/${sub}/resourceGroups/${resourceGroup}` +
        `/providers/Microsoft.Network/virtualNetworks/${vnetName}?api-version=${NET_API}`,
      { headers: auth },
    );

    let vnetRegion: string | null = null;
    let subnetExists = false;
    let addressPrefix: string | null = null;
    let vnetId: string | null = base.vnetId;

    if (vnetRes.ok) {
      const vnet = await vnetRes.json();
      vnetRegion = vnet.location ?? null;
      vnetId = vnet.id ?? vnetId;
      // deno-lint-ignore no-explicit-any -- ARM response shape
      const subnet = (vnet.properties?.subnets ?? []).find((s: any) =>
        String(s.name).toLowerCase() === subnetName.toLowerCase()
      );
      subnetExists = Boolean(subnet);
      addressPrefix = subnet?.properties?.addressPrefix ?? null;
    } else {
      await vnetRes.text();
    }

    const issues = evaluateNetworkFacts(
      {
        resourceGroupExists: rgRes.ok,
        vnetExists: vnetRes.ok,
        vnetRegion,
        subnetExists,
        addressPrefix,
      },
      { region, resourceGroup, vnetName, subnetName },
    );

    const ok = issues.length === 0;
    return {
      ...base,
      ok,
      vnetId,
      vnetRegion,
      addressPrefix,
      subnetId: ok
        ? (explicit
          || `/subscriptions/${sub}/resourceGroups/${resourceGroup}` +
            `/providers/Microsoft.Network/virtualNetworks/${vnetName}/subnets/${subnetName}`)
        : base.subnetId,
      issues,
      summary: ok
        ? `Network "${vnetName}/${subnetName}" exists in ${resourceGroup} (${vnetRegion ?? region}) and matches the lab region.`
        : issues[0].message,
    };
  } catch (e) {
    return {
      ...base,
      issues: [{
        code: "ProbeFailed",
        message: e instanceof Error ? e.message : "Azure network probe failed.",
        setting: "Settings → Network",
        suggestion: "Retry the validation; if it keeps failing, check the service principal's network read permissions.",
      }],
      summary: "Azure network validation could not complete.",
    };
  }
}

/** Convenience: resource group derived from a subnet id, falling back to defaults. */
export function resourceGroupForSubnet(subnetId: string, fallback: string): string {
  return resourceGroupFromId(subnetId) ?? fallback;
}
