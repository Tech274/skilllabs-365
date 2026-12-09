// Azure runtime configuration resolved from the Resource Providers registry.
//
// The legacy AZURE_* environment configuration is gone: every Azure operation
// (VM provisioning, status polling, cleanup, quota, reporting) must resolve its
// subscription and service principal from public.cloud_provider_accounts.
import { resolveAccount, type ProviderAccount } from "./accounts.ts";
import { DEFAULT_AZURE_NETWORK, type AzureNetworkDefaults } from "../azure-network-settings.ts";
import { verifyAzureSubscription } from "../azure-preflight.ts";

export interface AzureRuntime {
  accountId: string;
  displayName: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  subscriptionId: string;
  resourceGroup: string;
  subnetId: string;
  adminUsername: string;
  adminPassword: string;
  /** How the lab VM admin credential is obtained. */
  authMode: "password" | "key_vault" | "managed_identity";
  keyVaultUri: string;
  keyVaultSecretName: string;
  /** Optional user-assigned managed identity resource id to attach to lab VMs. */
  managedIdentityId: string;
  defaultRegion: string | null;
}

export class ProviderConfigError extends Error {
  readonly setting: string;
  readonly suggestion: string;
  readonly code = "ResourceProviderNotConfigured";
  constructor(message: string, setting: string, suggestion: string) {
    super(message);
    this.name = "ProviderConfigError";
    this.setting = setting;
    this.suggestion = suggestion;
  }
}

const ADMIN_HINT = "Open Admin → Resource Providers and complete this Azure account.";

/** Sentinels admins type into region fields that are not real Azure locations. */
const NON_REGION_VALUES = new Set([
  "allregions", "all", "any", "anyregion", "auto", "default", "none", "n/a", "na", "global",
]);

/**
 * Azure locations are lowercase, no whitespace (e.g. "eastus"). Admins sometimes
 * paste display forms ("East US"), multi-provider hints ("eastus / us-east-1") or
 * sentinels ("All Regions"), all of which ARM rejects with InvalidResourceLocation.
 * Returns a usable Azure location, or null when the value is not one.
 */
export function normalizeAzureRegion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const first = (value.split(/[/,|]/)[0] ?? "").trim();
  // AWS/GCP style codes (us-east-1, europe-west1) are not Azure locations.
  if (/^[a-z]{2,}-[a-z]+-\d+$/i.test(first)) return null;
  const cleaned = first.toLowerCase().replace(/[\s_-]+/g, "");
  if (!cleaned || NON_REGION_VALUES.has(cleaned)) return null;
  // Real Azure locations are alphanumeric only (eastus, centralindia, westus2).
  if (!/^[a-z][a-z0-9]{3,}$/.test(cleaned)) return null;
  return cleaned;
}




/** Validate a registry account row and turn it into a usable Azure runtime. */
export function azureRuntimeFromAccount(account: ProviderAccount): AzureRuntime {
  const creds = (account.credentials ?? {}) as Record<string, string>;
  const cfg = (account.config ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

  const runtime: AzureRuntime = {
    accountId: account.id,
    displayName: account.display_name,
    tenantId: str(creds.tenant_id),
    clientId: str(creds.client_id),
    clientSecret: str(creds.client_secret),
    subscriptionId: str(cfg.subscription_id),
    resourceGroup: str(cfg.resource_group) || "skilllabs-rg",
    subnetId: str(cfg.subnet_id),
    adminUsername: str(cfg.vm_admin_username) || "labadmin",
    adminPassword: str(creds.vm_admin_password),
    authMode: (["password", "key_vault", "managed_identity"].includes(str(cfg.vm_auth_mode))
      ? str(cfg.vm_auth_mode)
      : "password") as AzureRuntime["authMode"],
    keyVaultUri: str(cfg.key_vault_uri).replace(/\/$/, ""),
    keyVaultSecretName: str(cfg.key_vault_secret_name) || "lab-vm-admin-password",
    managedIdentityId: str(cfg.managed_identity_id),
    defaultRegion: normalizeAzureRegion(account.default_region),
  };

  const missing: string[] = [];
  if (!runtime.tenantId) missing.push("Directory (tenant) ID");
  if (!runtime.clientId) missing.push("Application (client) ID");
  if (!runtime.clientSecret) missing.push("Client Secret Value");
  if (!runtime.subscriptionId) missing.push("Subscription ID");
  if (missing.length) {
    throw new ProviderConfigError(
      `Resource provider "${account.display_name}" is incomplete: ${missing.join(", ")} missing.`,
      `Resource Providers → ${account.display_name}`,
      ADMIN_HINT,
    );
  }
  return runtime;
}

/** Extra requirements that only VM provisioning needs. */
export function vmProvisioningGaps(runtime: AzureRuntime): { field: string; label: string }[] {
  const gaps: { field: string; label: string }[] = [];
  // Subnet is optional: provisioning discovers or creates one when it is not set.

  if (runtime.authMode === "password" && !runtime.adminPassword) {
    gaps.push({ field: "vm_admin_password", label: "VM admin password" });
  }
  if (runtime.authMode === "key_vault" && !runtime.keyVaultUri) {
    gaps.push({ field: "key_vault_uri", label: "Key Vault URI" });
  }
  return gaps;
}

export function assertVmProvisioningReady(runtime: AzureRuntime): void {
  const missing = vmProvisioningGaps(runtime).map((g) => g.label);
  if (missing.length) {
    throw new ProviderConfigError(
      `Resource provider "${runtime.displayName}" cannot provision lab VMs: ${missing.join(", ")} missing.`,
      `Resource Providers → ${runtime.displayName}`,
      ADMIN_HINT,
    );
  }
}

/**
 * Resolve the Azure runtime for an explicit account id, falling back to the
 * default active Azure account. Throws a ProviderConfigError when nothing is
 * registered — provisioning must never silently pick up ambient credentials.
 */
export async function resolveAzureRuntime(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  accountId?: string | null,
): Promise<AzureRuntime> {
  const account = await resolveAccount(admin, "azure", accountId ?? null);
  if (!account) {
    throw new ProviderConfigError(
      "No active Azure resource provider is registered.",
      "Resource Providers",
      "Add an Azure subscription under Admin → Resource Providers and mark it active (or set it as default).",
    );
  }
  return azureRuntimeFromAccount(account);
}

/** Same as resolveAzureRuntime but returns null instead of throwing. */
export async function tryResolveAzureRuntime(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  accountId?: string | null,
): Promise<AzureRuntime | null> {
  try {
    return await resolveAzureRuntime(admin, accountId);
  } catch {
    return null;
  }
}

const NET_API = "2023-09-01";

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

export interface SubnetResolution {
  subnetId: string;
  created: boolean;
  source: "configured" | "discovered" | "created";
  /** Parent virtual network ARM id, when derivable from the subnet id. */
  vnetId: string | null;
  resourceGroup: string;
  region: string;
  startedAt: string;
  resolvedAt: string;
  /** Why this subnet was reused/created — recorded on the provisioning timeline. */
  reuseReason: string;
  /** True when the resolution ran in dry-run mode (no ARM writes performed). */
  dryRun?: boolean;
  /** Deterministic tags applied to the managed lab network. */
  tags?: Record<string, string>;
}

/** Deterministic tags stamped on every auto-created lab network. */
export const LAB_NETWORK_TAGS: Record<string, string> = {
  managedBy: "skilllabs",
  purpose: "lab-network",
};

/** `/…/virtualNetworks/<vnet>/subnets/<subnet>` → `/…/virtualNetworks/<vnet>` */
export function vnetIdFromSubnetId(subnetId: string): string | null {
  const idx = subnetId.toLowerCase().indexOf("/subnets/");
  return idx > 0 ? subnetId.slice(0, idx) : null;
}

/** Extract the resource group segment from any ARM resource id. */
export function resourceGroupFromId(id: string): string | null {
  return /\/resourceGroups\/([^/]+)/i.exec(id)?.[1] ?? null;
}

/** Deterministic ARM id of the managed lab subnet for a subscription. */
export function labSubnetId(
  subscriptionId: string,
  resourceGroup: string,
  vnetName: string,
  subnetName: string,
): string {
  return `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}` +
    `/providers/Microsoft.Network/virtualNetworks/${vnetName}/subnets/${subnetName}`;
}

/**
 * Resolve a usable subnet for lab VMs when the provider record has none.
 *
 * Idempotent by construction: the managed lab network always uses the same
 * deterministic resource group / VNet / subnet names and tags, so repeated
 * provisioning runs reuse the very same subnet instead of creating duplicates.
 * Resolution order: configured id → deterministic managed subnet → any existing
 * VNet subnet in the region → create the managed network.
 *
 * `opts.dryRun` performs read-only checks and reports the plan without creating
 * anything or persisting the result.
 */
export async function ensureAzureSubnet(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  runtime: AzureRuntime,
  region: string,
  networkDefaults: AzureNetworkDefaults = DEFAULT_AZURE_NETWORK,
  opts: { dryRun?: boolean } = {},
): Promise<SubnetResolution> {
  const startedAt = new Date().toISOString();
  const dryRun = opts.dryRun === true;
  const done = (
    subnetId: string,
    source: SubnetResolution["source"],
    created: boolean,
    reuseReason: string,
    rgFallback: string,
  ): SubnetResolution => ({
    subnetId,
    created,
    source,
    vnetId: vnetIdFromSubnetId(subnetId),
    resourceGroup: resourceGroupFromId(subnetId) ?? rgFallback,
    region,
    startedAt,
    resolvedAt: new Date().toISOString(),
    reuseReason,
    dryRun,
    tags: LAB_NETWORK_TAGS,
  });

  if (runtime.subnetId) {
    return done(
      runtime.subnetId,
      "configured",
      false,
      "Subnet ID is configured on the resource provider — reused as-is.",
      runtime.resourceGroup,
    );
  }

  const token = await armToken(runtime);
  const auth = { authorization: `Bearer ${token}` };
  const sub = runtime.subscriptionId;
  const rg = networkDefaults.resourceGroup || runtime.resourceGroup;
  const vnetName = networkDefaults.vnetName;
  const subnetName = networkDefaults.subnetName;
  const managedId = labSubnetId(sub, rg, vnetName, subnetName);

  // 1. Deterministic managed lab subnet — the idempotent happy path.
  const managedRes = await fetch(
    `https://management.azure.com${managedId}?api-version=${NET_API}`,
    { headers: auth },
  );
  if (managedRes.ok) {
    await managedRes.text();
    const resolution = done(
      managedId,
      "discovered",
      false,
      `Managed lab subnet "${vnetName}/${subnetName}" already exists in ${rg} — reused (idempotent).`,
      rg,
    );
    if (!dryRun) await persistSubnet(admin, runtime, managedId);
    return resolution;
  }

  // 2. Any existing VNet with a subnet (prefer the target region).
  const listRes = await fetch(
    `https://management.azure.com/subscriptions/${sub}/providers/Microsoft.Network/virtualNetworks?api-version=${NET_API}`,
    { headers: auth },
  );
  let subnetId = "";
  let reuseReason = "";
  if (listRes.ok) {
    const vnets = (await listRes.json()).value ?? [];
    // deno-lint-ignore no-explicit-any -- ARM response shape
    const withSubnets = vnets.filter((v: any) => (v.properties?.subnets ?? []).length > 0);
    // deno-lint-ignore no-explicit-any -- ARM response shape
    const preferred = withSubnets.find((v: any) => v.location === region) ?? withSubnets[0];
    if (preferred) {
      subnetId = preferred.properties.subnets[0].id;
      reuseReason = `Reused existing virtual network "${preferred.name}" in ${preferred.location} ` +
        `(no managed lab network yet, ${withSubnets.length} candidate VNet(s) visible).`;
    }
  }

  if (subnetId) {
    const resolution = done(subnetId, "discovered", false, reuseReason, rg);
    if (!dryRun) await persistSubnet(admin, runtime, subnetId);
    return resolution;
  }

  // 3. Nothing usable — create the deterministic lab network.
  if (dryRun) {
    return done(
      managedId,
      "created",
      false,
      `No existing subnet found — provisioning would create "${vnetName}" (${networkDefaults.vnetCidr}) in ${rg}. ` +
        "Dry run: nothing was created.",
      rg,
    );
  }

  await fetch(
    `https://management.azure.com/subscriptions/${sub}/resourcegroups/${rg}?api-version=2021-04-01`,
    {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ location: region, tags: LAB_NETWORK_TAGS }),
    },
  );
  const createRes = await fetch(
    `https://management.azure.com/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.Network/virtualNetworks/${vnetName}?api-version=${NET_API}`,
    {
      method: "PUT",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        location: region,
        tags: LAB_NETWORK_TAGS,
        properties: {
          addressSpace: { addressPrefixes: [networkDefaults.vnetCidr] },
          subnets: [{ name: subnetName, properties: { addressPrefix: networkDefaults.subnetCidr } }],
        },
      }),
    },
  );
  if (!createRes.ok) {
    throw new ProviderConfigError(
      `Resource provider "${runtime.displayName}" has no Subnet ID and automatic network setup failed: ${(await createRes.text()).slice(0, 300)}`,
      `Resource Providers → ${runtime.displayName}`,
      ADMIN_HINT,
    );
  }

  await persistSubnet(admin, runtime, managedId);
  return done(
    managedId,
    "created",
    true,
    `Created the managed lab network "${vnetName}" (${networkDefaults.vnetCidr}) in ${rg}; ` +
      "later launches reuse this exact subnet.",
    rg,
  );
}

/** Persist the resolved subnet so future provisions skip discovery. */
async function persistSubnet(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  runtime: AzureRuntime,
  subnetId: string,
): Promise<void> {
  try {
    const { data: row } = await admin
      .from("cloud_provider_accounts").select("config").eq("id", runtime.accountId).maybeSingle();
    await admin
      .from("cloud_provider_accounts")
      .update({ config: { ...(row?.config ?? {}), subnet_id: subnetId } })
      .eq("id", runtime.accountId);
  } catch { /* non-fatal: provisioning can continue with the resolved id */ }
  runtime.subnetId = subnetId;
}

export interface SubnetNetworkPolicy {
  ok: boolean;
  subnetId: string;
  nsgId: string | null;
  routeTableId: string | null;
  addressPrefix: string | null;
  /** Blocking problems — provisioning is refused when non-empty. */
  issues: { field: string; message: string; suggestion: string }[];
  /** Non-blocking observations. */
  warnings: string[];
  checkedAt: string;
}

/** Inbound ports lab VMs need for Guacamole RDP/SSH access. */
const LAB_PORTS = [
  { port: 3389, label: "RDP" },
  { port: 22, label: "SSH" },
];

// deno-lint-ignore no-explicit-any -- ARM rule shape
function ruleCoversPort(rule: any, port: number): boolean {
  const p = rule?.properties ?? {};
  if (String(p.direction).toLowerCase() !== "inbound") return false;
  if (String(p.protocol) !== "*" && !["tcp"].includes(String(p.protocol).toLowerCase())) return false;
  const ranges: string[] = [p.destinationPortRange, ...(p.destinationPortRanges ?? [])].filter(Boolean);
  return ranges.some((r) => {
    if (r === "*") return true;
    const [a, b] = String(r).split("-").map((n) => Number(n));
    return b ? port >= a && port <= b : a === port;
  });
}

/**
 * Confirm the subnet's NSG and route table let a lab VM be reached by the
 * Guacamole gateway. Blocking issues stop provisioning before any VM write.
 */
export async function checkSubnetNetworkPolicy(
  runtime: AzureRuntime,
  subnetId: string,
): Promise<SubnetNetworkPolicy> {
  const checkedAt = new Date().toISOString();
  const issues: SubnetNetworkPolicy["issues"] = [];
  const warnings: string[] = [];
  const token = await armToken(runtime);
  const auth = { authorization: `Bearer ${token}` };

  const res = await fetch(`https://management.azure.com${subnetId}?api-version=${NET_API}`, { headers: auth });
  if (!res.ok) {
    return {
      ok: false,
      subnetId,
      nsgId: null,
      routeTableId: null,
      addressPrefix: null,
      issues: [{
        field: "subnet_id",
        message: `The subnet could not be read (${res.status}): ${(await res.text()).slice(0, 200)}`,
        suggestion: "Verify the Subnet ID under Admin → Resource Providers and that the service principal has Network Contributor.",
      }],
      warnings,
      checkedAt,
    };
  }
  const subnet = await res.json();
  const props = subnet.properties ?? {};
  const nsgId: string | null = props.networkSecurityGroup?.id ?? null;
  const routeTableId: string | null = props.routeTable?.id ?? null;

  if (nsgId) {
    const nsgRes = await fetch(`https://management.azure.com${nsgId}?api-version=${NET_API}`, { headers: auth });
    if (nsgRes.ok) {
      const nsg = await nsgRes.json();
      // deno-lint-ignore no-explicit-any -- ARM response shape
      const rules: any[] = [
        ...(nsg.properties?.securityRules ?? []),
        ...(nsg.properties?.defaultSecurityRules ?? []),
      ].sort((a, b) => (a.properties?.priority ?? 0) - (b.properties?.priority ?? 0));

      for (const { port, label } of LAB_PORTS) {
        const match = rules.find((r) => ruleCoversPort(r, port));
        if (match && String(match.properties?.access).toLowerCase() === "deny") {
          issues.push({
            field: "nsg",
            message: `Network security group rule "${match.name}" denies inbound ${label} (${port}) on this subnet.`,
            suggestion: `Allow inbound TCP ${port} from the Guacamole gateway in ${nsgId.split("/").pop()}.`,
          });
        } else if (!match) {
          warnings.push(`No explicit inbound ${label} (${port}) allow rule found — the default deny may block remote access.`);
        }
      }
    } else {
      warnings.push(`The attached network security group could not be read (${nsgRes.status}).`);
    }
  } else {
    warnings.push("No network security group is attached to this subnet — the VM-level NSG rules will apply.");
  }

  if (routeTableId) {
    const rtRes = await fetch(`https://management.azure.com${routeTableId}?api-version=${NET_API}`, { headers: auth });
    if (rtRes.ok) {
      const rt = await rtRes.json();
      // deno-lint-ignore no-explicit-any -- ARM response shape
      const routes: any[] = rt.properties?.routes ?? [];
      const defaultRoute = routes.find((r) => r.properties?.addressPrefix === "0.0.0.0/0");
      const nextHop = String(defaultRoute?.properties?.nextHopType ?? "");
      if (nextHop.toLowerCase() === "none") {
        issues.push({
          field: "route_table",
          message: `Route table "${routeTableId.split("/").pop()}" blackholes the default route (0.0.0.0/0 → None), so lab VMs cannot reach the gateway.`,
          suggestion: "Change the 0.0.0.0/0 route to Internet or a virtual appliance that allows lab traffic.",
        });
      } else if (defaultRoute) {
        warnings.push(`Default route 0.0.0.0/0 goes to ${nextHop} — make sure it reaches the Guacamole gateway.`);
      }
    } else {
      warnings.push(`The attached route table could not be read (${rtRes.status}).`);
    }
  }

  return {
    ok: issues.length === 0,
    subnetId,
    nsgId,
    routeTableId,
    addressPrefix: props.addressPrefix ?? null,
    issues,
    warnings,
    checkedAt,
  };
}



/** Azure RBAC permission blocks returned by the Authorization permissions API. */
export interface AzurePermissionBlock {
  actions?: string[];
  notActions?: string[];
}

function matchesAction(pattern: string, action: string): boolean {
  const re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
  return re.test(action);
}

/** True when the RBAC permission blocks allow the given ARM action. */
export function actionAllowed(blocks: AzurePermissionBlock[], action: string): boolean {
  let allowed = false;
  for (const block of blocks) {
    if ((block.actions ?? []).some((p) => matchesAction(p, action))) allowed = true;
  }
  if (!allowed) return false;
  for (const block of blocks) {
    if ((block.notActions ?? []).some((p) => matchesAction(p, action))) return false;
  }
  return true;
}

export interface SubnetReadiness {
  /** How the lab subnet will be obtained on the next provision. */
  plan: "configured" | "discovered" | "create";
  subnetId: string | null;
  /** Candidate discovered when no subnet is configured. */
  discoveredSubnetId: string | null;
  vnetCount: number;
  resourceGroup: string;
  region: string | null;
  permissions: { read: boolean; write: boolean; join: boolean; resourceGroupWrite: boolean };
  issues: { field: string; message: string; suggestion: string }[];
  ok: boolean;
  checkedAt: string;
}

const NET_READ = "Microsoft.Network/virtualNetworks/read";
const NET_WRITE = "Microsoft.Network/virtualNetworks/write";
const NET_JOIN = "Microsoft.Network/virtualNetworks/subnets/join/action";
const RG_WRITE = "Microsoft.Resources/subscriptions/resourceGroups/write";

/**
 * Inspect whether the service principal can discover (or create) a subnet for
 * this subscription when the provider record leaves Subnet ID blank.
 */
export async function checkAzureSubnetReadiness(
  runtime: AzureRuntime,
  networkDefaults: AzureNetworkDefaults = DEFAULT_AZURE_NETWORK,
): Promise<SubnetReadiness> {
  const checkedAt = new Date().toISOString();
  const resourceGroup = networkDefaults.resourceGroup || runtime.resourceGroup;
  const issues: SubnetReadiness["issues"] = [];
  const permissions = { read: false, write: false, join: false, resourceGroupWrite: false };

  let token: string;
  try {
    token = await armToken(runtime);
  } catch (e) {
    return {
      plan: runtime.subnetId ? "configured" : "create",
      subnetId: runtime.subnetId || null,
      discoveredSubnetId: null,
      vnetCount: 0,
      resourceGroup,
      region: runtime.defaultRegion,
      permissions,
      issues: [{
        field: "client_secret",
        message: e instanceof Error ? e.message : "Azure sign-in failed",
        suggestion: "Re-enter the Client Secret Value and confirm the tenant and client IDs.",
      }],
      ok: false,
      checkedAt,
    };
  }
  const auth = { authorization: `Bearer ${token}` };
  const sub = runtime.subscriptionId;

  // 1. RBAC permissions granted to this principal on the subscription.
  const permRes = await fetch(
    `https://management.azure.com/subscriptions/${sub}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`,
    { headers: auth },
  );
  if (permRes.ok) {
    const blocks = ((await permRes.json()).value ?? []) as AzurePermissionBlock[];
    permissions.read = actionAllowed(blocks, NET_READ);
    permissions.write = actionAllowed(blocks, NET_WRITE);
    permissions.join = actionAllowed(blocks, NET_JOIN);
    permissions.resourceGroupWrite = actionAllowed(blocks, RG_WRITE);
  } else {
    issues.push({
      field: "role_assignment",
      message: `Could not read role assignments for this subscription (${permRes.status}).`,
      suggestion: "Grant the service principal at least Reader on the subscription so permissions can be verified.",
    });
  }

  // 2. Can we actually list virtual networks?
  let vnetCount = 0;
  let discoveredSubnetId: string | null = null;
  const listRes = await fetch(
    `https://management.azure.com/subscriptions/${sub}/providers/Microsoft.Network/virtualNetworks?api-version=${NET_API}`,
    { headers: auth },
  );
  if (listRes.ok) {
    permissions.read = true;
    // deno-lint-ignore no-explicit-any -- ARM response shape
    const vnets = ((await listRes.json()).value ?? []) as any[];
    vnetCount = vnets.length;
    const withSubnets = vnets.filter((v) => (v.properties?.subnets ?? []).length > 0);
    const preferred = withSubnets.find((v) => v.location === runtime.defaultRegion) ?? withSubnets[0];
    discoveredSubnetId = preferred?.properties?.subnets?.[0]?.id ?? null;
  } else {
    permissions.read = false;
    issues.push({
      field: "subnet_id",
      message: `Listing virtual networks failed (${listRes.status}): ${(await listRes.text()).slice(0, 200)}`,
      suggestion: "Assign Network Contributor (or Reader + Network Contributor) to the service principal on the subscription.",
    });
  }

  const plan: SubnetReadiness["plan"] = runtime.subnetId
    ? "configured"
    : discoveredSubnetId
    ? "discovered"
    : "create";

  if (plan === "create") {
    if (!permissions.write) {
      issues.push({
        field: "subnet_id",
        message: "The service principal cannot create virtual networks, and no existing VNet with a subnet was found.",
        suggestion: `Assign Network Contributor on subscription ${sub}, or set the Subnet ID manually.`,
      });
    }
    if (!permissions.resourceGroupWrite) {
      issues.push({
        field: "resource_group",
        message: `The service principal cannot create the resource group "${resourceGroup}".`,
        suggestion: "Assign Contributor on the subscription, or pre-create the resource group in Azure.",
      });
    }
  }
  if (plan !== "configured" && !permissions.join) {
    issues.push({
      field: "subnet_id",
      message: "The service principal is missing the subnet join permission required to attach lab VMs.",
      suggestion: "Assign Network Contributor so Microsoft.Network/virtualNetworks/subnets/join/action is allowed.",
    });
  }

  return {
    plan,
    subnetId: runtime.subnetId || discoveredSubnetId,
    discoveredSubnetId,
    vnetCount,
    resourceGroup,
    region: runtime.defaultRegion,
    permissions,
    issues,
    ok: issues.length === 0,
    checkedAt,
  };
}


/**
 * Make sure the resource group used for lab VMs exists. Azure returns
 * ResourceGroupNotFound during preflight when the provider record points at a
 * group that was never created (e.g. the default "skilllabs-rg"), so we create
 * it on demand in the target region and persist the name back on the account.
 */
export async function ensureAzureResourceGroup(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  runtime: AzureRuntime,
  region: string,
  networkDefaults: AzureNetworkDefaults = DEFAULT_AZURE_NETWORK,
): Promise<{ resourceGroup: string; created: boolean }> {
  const sub = runtime.subscriptionId;
  const rg = networkDefaults.resourceGroup || runtime.resourceGroup;
  const token = await armToken(runtime);
  const auth = { authorization: `Bearer ${token}` };
  const url = `https://management.azure.com/subscriptions/${sub}/resourcegroups/${rg}?api-version=2021-04-01`;

  const getRes = await fetch(url, { headers: auth });
  if (getRes.ok) {
    runtime.resourceGroup = rg;
    return { resourceGroup: rg, created: false };
  }
  if (getRes.status !== 404) {
    throw new ProviderConfigError(
      `Resource group "${rg}" could not be verified: ${(await getRes.text()).slice(0, 300)}`,
      `Resource Providers → ${runtime.displayName} → Resource Group`,
      ADMIN_HINT,
    );
  }

  const createRes = await fetch(url, {
    method: "PUT",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ location: region }),
  });
  if (!createRes.ok) {
    throw new ProviderConfigError(
      `Resource group "${rg}" does not exist and could not be created: ${(await createRes.text()).slice(0, 300)}`,
      `Resource Providers → ${runtime.displayName} → Resource Group`,
      "Create the resource group in Azure, or grant the service principal Contributor on the subscription so it can create it.",
    );
  }

  try {
    const { data: row } = await admin
      .from("cloud_provider_accounts").select("config").eq("id", runtime.accountId).maybeSingle();
    await admin
      .from("cloud_provider_accounts")
      .update({ config: { ...(row?.config ?? {}), resource_group: rg } })
      .eq("id", runtime.accountId);
  } catch { /* non-fatal */ }

  runtime.resourceGroup = rg;
  return { resourceGroup: rg, created: true };
}

/** List VNets and their subnets for an Azure account (admin subnet picker). */
export async function listAzureNetworks(runtime: AzureRuntime): Promise<{
  vnets: { id: string; name: string; location: string; addressPrefixes: string[];
           subnets: { id: string; name: string; addressPrefix: string | null }[] }[];
}> {
  const token = await armToken(runtime);
  const res = await fetch(
    `https://management.azure.com/subscriptions/${runtime.subscriptionId}/providers/Microsoft.Network/virtualNetworks?api-version=${NET_API}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  if (!res.ok) throw new Error(`Failed to list virtual networks (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const value = (await res.json()).value ?? [];
  return {
    // deno-lint-ignore no-explicit-any -- ARM response shape
    vnets: value.map((v: any) => ({
      id: v.id,
      name: v.name,
      location: v.location,
      addressPrefixes: v.properties?.addressSpace?.addressPrefixes ?? [],
      // deno-lint-ignore no-explicit-any -- ARM response shape
      subnets: (v.properties?.subnets ?? []).map((s: any) => ({
        id: s.id, name: s.name, addressPrefix: s.properties?.addressPrefix ?? null,
      })),
    })),
  };
}

/**
 * List Azure Compute Gallery (Shared Image Gallery) images available to the
 * account's subscription, with their latest version resource id. Lab templates
 * can pin one of these ARM ids so VMs boot from a custom image.
 */
export async function listAzureGalleryImages(runtime: AzureRuntime): Promise<{
  galleries: {
    id: string;
    name: string;
    location: string;
    resourceGroup: string;
    images: {
      id: string;
      name: string;
      osType: string;
      osState: string | null;
      publisher: string | null;
      offer: string | null;
      sku: string | null;
      latestVersionId: string | null;
      latestVersion: string | null;
      latestVersionPublishedDate: string | null;
      description: string | null;
      versions: { id: string; name: string; publishedDate: string | null; regions: string[] }[];
    }[];
  }[];
}> {
  const COMPUTE_API = "2023-07-03";
  const token = await armToken(runtime);
  const headers = { authorization: `Bearer ${token}` };
  const base = `https://management.azure.com/subscriptions/${runtime.subscriptionId}`;

  const galRes = await fetch(`${base}/providers/Microsoft.Compute/galleries?api-version=${COMPUTE_API}`, { headers });
  if (!galRes.ok) {
    throw new Error(`Failed to list compute galleries (${galRes.status}): ${(await galRes.text()).slice(0, 300)}`);
  }
  const galleries = (await galRes.json()).value ?? [];

  const result = [];
  for (const g of galleries) {
    const rgMatch = /\/resourceGroups\/([^/]+)\//i.exec(g.id ?? "");
    const images = [];
    const defRes = await fetch(`https://management.azure.com${g.id}/images?api-version=${COMPUTE_API}`, { headers });
    if (defRes.ok) {
      const defs = (await defRes.json()).value ?? [];
      for (const d of defs) {
        let versions: { id: string; name: string; publishedDate: string | null; regions: string[] }[] = [];
        const verRes = await fetch(`https://management.azure.com${d.id}/versions?api-version=${COMPUTE_API}`, { headers });
        if (verRes.ok) {
          // deno-lint-ignore no-explicit-any -- ARM response shape
          versions = ((await verRes.json()).value ?? []).map((v: any) => ({
            id: v.id,
            name: v.name,
            publishedDate: v.properties?.publishingProfile?.publishedDate ?? null,
            // deno-lint-ignore no-explicit-any -- ARM response shape
            regions: (v.properties?.publishingProfile?.targetRegions ?? []).map((r: any) => r.name).filter(Boolean),
          }));
          versions.sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
        }
        images.push({
          id: d.id,
          name: d.name,
          osType: d.properties?.osType ?? "Unknown",
          osState: d.properties?.osState ?? null,
          publisher: d.properties?.identifier?.publisher ?? null,
          offer: d.properties?.identifier?.offer ?? null,
          sku: d.properties?.identifier?.sku ?? null,
          latestVersionId: versions[0]?.id ?? null,
          latestVersion: versions[0]?.name ?? null,
          latestVersionPublishedDate: versions[0]?.publishedDate ?? null,
          description: d.properties?.description ?? null,
          versions,
        });
      }
    }
    result.push({
      id: g.id,
      name: g.name,
      location: g.location,
      resourceGroup: rgMatch?.[1] ?? "",
      images,
    });
  }
  return { galleries: result };
}


/** Random, compliant Azure VM admin password (used for managed-identity mode). */
export function generateVmPassword(): string {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnpqrstuvwxyz", "23456789", "!@#$%^*_-+="];
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const chars = sets.map((s, i) => s[bytes[i] % s.length]);
  for (let i = 4; i < 20; i++) {
    const set = sets[bytes[i] % sets.length];
    chars.push(set[bytes[i] % set.length]);
  }
  return chars.join("");
}

/** Fetch the VM admin password from Azure Key Vault (key_vault auth mode). */
export async function fetchKeyVaultSecret(runtime: AzureRuntime, secretName?: string): Promise<string> {
  const name = secretName || runtime.keyVaultSecretName;
  const res = await fetch(`https://login.microsoftonline.com/${runtime.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: runtime.clientId,
      client_secret: runtime.clientSecret,
      scope: "https://vault.azure.net/.default",
    }),
  });
  if (!res.ok) throw new Error(`Key Vault auth failed [${res.status}]`);
  const token = (await res.json()).access_token as string;
  const secRes = await fetch(`${runtime.keyVaultUri}/secrets/${name}?api-version=7.4`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!secRes.ok) {
    throw new ProviderConfigError(
      `Key Vault secret "${name}" could not be read (${secRes.status}). Grant the service principal "get" access on secrets.`,
      `Resource Providers → ${runtime.displayName}`,
      ADMIN_HINT,
    );
  }
  return String((await secRes.json()).value ?? "");
}

/**
 * Resolve the admin password to use for a lab VM according to the account's
 * auth mode. Managed identity still needs a bootstrap admin credential in the
 * Azure API, so we generate an ephemeral one that is never stored or returned.
 */
export async function resolveVmAdminPassword(runtime: AzureRuntime): Promise<string> {
  if (runtime.authMode === "key_vault") return await fetchKeyVaultSecret(runtime);
  if (runtime.authMode === "managed_identity") return generateVmPassword();
  return runtime.adminPassword;
}

// ---------------------------------------------------------------------------
// Credential validation & rotation (Key Vault / managed identity)
// ---------------------------------------------------------------------------

export interface CredentialIssue {
  field: string;
  label: string;
  severity: "error" | "warning";
  message: string;
}

export interface CredentialValidation {
  ok: boolean;
  authMode: AzureRuntime["authMode"];
  checkedAt: string;
  issues: CredentialIssue[];
  details: Record<string, unknown>;
}

async function vaultToken(runtime: AzureRuntime): Promise<string> {
  const res = await fetch(`https://login.microsoftonline.com/${runtime.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: runtime.clientId,
      client_secret: runtime.clientSecret,
      scope: "https://vault.azure.net/.default",
    }),
  });
  if (!res.ok) throw new Error(`Key Vault auth failed [${res.status}]: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).access_token as string;
}

/** Read a Key Vault secret with its attributes (expiry, enabled, updated). */
export async function inspectKeyVaultSecret(runtime: AzureRuntime, secretName?: string): Promise<{
  value: string;
  enabled: boolean;
  expiresAt: number | null;
  notBefore: number | null;
  updatedAt: number | null;
}> {
  const name = secretName || runtime.keyVaultSecretName;
  const token = await vaultToken(runtime);
  const res = await fetch(`${runtime.keyVaultUri}/secrets/${name}?api-version=7.4`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new ProviderConfigError(
      `Key Vault secret "${name}" could not be read (${res.status}). Grant the service principal "get" access on secrets.`,
      `Resource Providers → ${runtime.displayName}`,
      ADMIN_HINT,
    );
  }
  const body = await res.json();
  const attrs = body.attributes ?? {};
  return {
    value: String(body.value ?? ""),
    enabled: attrs.enabled !== false,
    expiresAt: typeof attrs.exp === "number" ? attrs.exp : null,
    notBefore: typeof attrs.nbf === "number" ? attrs.nbf : null,
    updatedAt: typeof attrs.updated === "number" ? attrs.updated : null,
  };
}

/** Write a new value for the Key Vault secret (rotation). */
export async function setKeyVaultSecret(
  runtime: AzureRuntime,
  value: string,
  secretName?: string,
  expiresInDays?: number,
): Promise<{ expiresAt: number | null }> {
  const name = secretName || runtime.keyVaultSecretName;
  const token = await vaultToken(runtime);
  const exp = expiresInDays && expiresInDays > 0
    ? Math.floor(Date.now() / 1000) + expiresInDays * 86400
    : null;
  const res = await fetch(`${runtime.keyVaultUri}/secrets/${name}?api-version=7.4`, {
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ value, attributes: exp ? { enabled: true, exp } : { enabled: true } }),
  });
  if (!res.ok) {
    throw new ProviderConfigError(
      `Key Vault secret "${name}" could not be written (${res.status}). Grant the service principal "set" access on secrets.`,
      `Resource Providers → ${runtime.displayName} → Key Vault`,
      ADMIN_HINT,
    );
  }
  return { expiresAt: exp };
}

const EXPIRY_WARN_DAYS = 14;

/**
 * Validate the credentials a launch will actually use, so an expired Key Vault
 * secret or a deleted managed identity surfaces as an actionable admin error
 * *before* any Azure resource is created.
 */
export async function validateAzureCredentials(runtime: AzureRuntime): Promise<CredentialValidation> {
  const issues: CredentialIssue[] = [];
  const details: Record<string, unknown> = { auth_mode: runtime.authMode };

  // 1. Service principal secret must still authenticate.
  try {
    await armToken(runtime);
  } catch (e) {
    issues.push({
      field: "client_secret",
      label: "Client Secret Value",
      severity: "error",
      message: `The service principal could not authenticate — the client secret is likely expired or rotated in Azure. ${
        e instanceof Error ? e.message : ""
      }`.trim(),
    });
    return { ok: false, authMode: runtime.authMode, checkedAt: new Date().toISOString(), issues, details };
  }

  if (runtime.authMode === "password") {
    if (!runtime.adminPassword) {
      issues.push({
        field: "vm_admin_password",
        label: "VM Admin Password",
        severity: "error",
        message: "No VM admin password is stored for this account.",
      });
    }
  }

  if (runtime.authMode === "key_vault") {
    if (!runtime.keyVaultUri) {
      issues.push({
        field: "key_vault_uri", label: "Key Vault URI", severity: "error",
        message: "Key Vault mode is selected but no vault URI is configured.",
      });
    } else {
      try {
        const secret = await inspectKeyVaultSecret(runtime);
        details.key_vault_secret = runtime.keyVaultSecretName;
        details.expires_at = secret.expiresAt ? new Date(secret.expiresAt * 1000).toISOString() : null;
        details.updated_at = secret.updatedAt ? new Date(secret.updatedAt * 1000).toISOString() : null;
        const now = Math.floor(Date.now() / 1000);
        if (!secret.value) {
          issues.push({
            field: "key_vault_secret_name", label: "Key Vault secret", severity: "error",
            message: `Secret "${runtime.keyVaultSecretName}" is empty.`,
          });
        }
        if (!secret.enabled) {
          issues.push({
            field: "key_vault_secret_name", label: "Key Vault secret", severity: "error",
            message: `Secret "${runtime.keyVaultSecretName}" is disabled in Key Vault. Enable it or rotate it here.`,
          });
        }
        if (secret.expiresAt && secret.expiresAt <= now) {
          issues.push({
            field: "key_vault_secret_name", label: "Key Vault secret", severity: "error",
            message: `Secret "${runtime.keyVaultSecretName}" expired on ${
              new Date(secret.expiresAt * 1000).toLocaleString()
            }. Rotate it before launching labs.`,
          });
        } else if (secret.expiresAt && secret.expiresAt - now < EXPIRY_WARN_DAYS * 86400) {
          issues.push({
            field: "key_vault_secret_name", label: "Key Vault secret", severity: "warning",
            message: `Secret "${runtime.keyVaultSecretName}" expires on ${
              new Date(secret.expiresAt * 1000).toLocaleString()
            }. Rotate it soon.`,
          });
        }
        if (secret.notBefore && secret.notBefore > now) {
          issues.push({
            field: "key_vault_secret_name", label: "Key Vault secret", severity: "error",
            message: "The Key Vault secret is not valid yet (notBefore is in the future).",
          });
        }
      } catch (e) {
        issues.push({
          field: "key_vault_uri", label: "Key Vault", severity: "error",
          message: e instanceof Error ? e.message : "Key Vault secret could not be read.",
        });
      }
    }
  }

  if (runtime.authMode === "managed_identity" && runtime.managedIdentityId) {
    try {
      const token = await armToken(runtime);
      const res = await fetch(
        `https://management.azure.com${runtime.managedIdentityId}?api-version=2023-01-31`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      if (!res.ok) {
        issues.push({
          field: "managed_identity_id", label: "Managed identity", severity: "error",
          message: `The user-assigned managed identity could not be read (${res.status}). It may have been deleted or the service principal lacks access.`,
        });
      } else {
        const body = await res.json();
        details.managed_identity_client_id = body.properties?.clientId ?? null;
      }
    } catch (e) {
      issues.push({
        field: "managed_identity_id", label: "Managed identity", severity: "error",
        message: e instanceof Error ? e.message : "Managed identity check failed.",
      });
    }
  }

  return {
    ok: !issues.some((i) => i.severity === "error"),
    authMode: runtime.authMode,
    checkedAt: new Date().toISOString(),
    issues,
    details,
  };
}

/**
 * Rotate the VM admin credential for an account. Key Vault mode writes a fresh
 * secret version; password mode stores a new random password on the account.
 */
export async function rotateVmAdminCredential(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  runtime: AzureRuntime,
  expiresInDays = 90,
): Promise<{ mode: string; expiresAt: string | null }> {
  const password = generateVmPassword();

  if (runtime.authMode === "key_vault") {
    const { expiresAt } = await setKeyVaultSecret(runtime, password, undefined, expiresInDays);
    return { mode: "key_vault", expiresAt: expiresAt ? new Date(expiresAt * 1000).toISOString() : null };
  }

  if (runtime.authMode === "managed_identity") {
    throw new ProviderConfigError(
      "Managed identity mode uses ephemeral bootstrap credentials — there is nothing stored to rotate.",
      `Resource Providers → ${runtime.displayName}`,
      "Switch to Key Vault mode if you need a rotatable stored secret.",
    );
  }

  const { data: row } = await admin
    .from("cloud_provider_accounts").select("credentials").eq("id", runtime.accountId).maybeSingle();
  await admin.from("cloud_provider_accounts")
    .update({ credentials: { ...(row?.credentials ?? {}), vm_admin_password: password } })
    .eq("id", runtime.accountId);
  runtime.adminPassword = password;
  return { mode: "password", expiresAt: null };
}


// --------------------------------------------------------------------------
// Dry-run provisioning
// --------------------------------------------------------------------------

export interface AzureDryRunReport {
  ok: boolean;
  accountId: string;
  accountName: string;
  region: string;
  startedAt: string;
  finishedAt: string;
  subscription: {
    ok: boolean;
    state?: unknown;
    code?: string;
    message: string;
    setting?: string;
    suggestion?: string;
  };
  subnet: SubnetResolution | null;
  readiness: SubnetReadiness | null;
  networkPolicy: SubnetNetworkPolicy | null;
  /** Every blocking problem found, in the order provisioning would hit them. */
  blockers: { field: string; message: string; suggestion: string }[];
  warnings: string[];
  summary: string;
}

/**
 * Validate everything a real launch needs — subscription state, subnet
 * discovery/creation plan, RBAC and subnet NSG/route configuration — without
 * creating a single Azure resource.
 */
export async function dryRunAzureProvisioning(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  runtime: AzureRuntime,
  networkDefaults: AzureNetworkDefaults = DEFAULT_AZURE_NETWORK,
): Promise<AzureDryRunReport> {
  const startedAt = new Date().toISOString();
  const region = runtime.defaultRegion || "eastus";
  const blockers: AzureDryRunReport["blockers"] = [];
  const warnings: string[] = [];

  const probe = await verifyAzureSubscription({
    tenantId: runtime.tenantId,
    clientId: runtime.clientId,
    clientSecret: runtime.clientSecret,
    subscriptionId: runtime.subscriptionId,
    resourceGroup: runtime.resourceGroup,
    accountName: runtime.displayName,
  });
  const subscription = {
    ok: probe.ok,
    state: (probe.details as Record<string, unknown> | undefined)?.state,
    code: probe.code,
    message: probe.message,
    setting: probe.setting,
    suggestion: probe.suggestion,
  };
  if (!probe.ok) {
    blockers.push({
      field: "subscription_id",
      message: probe.message,
      suggestion: probe.suggestion ?? "Fix the subscription under Admin → Resource Providers.",
    });
    return {
      ok: false, accountId: runtime.accountId, accountName: runtime.displayName, region,
      startedAt, finishedAt: new Date().toISOString(),
      subscription, subnet: null, readiness: null, networkPolicy: null, blockers, warnings,
      summary: `Dry run stopped: ${probe.message}`,
    };
  }

  const readiness = await checkAzureSubnetReadiness(runtime, networkDefaults);
  for (const issue of readiness.issues) blockers.push(issue);

  let subnet: SubnetResolution | null = null;
  let networkPolicy: SubnetNetworkPolicy | null = null;
  try {
    subnet = await ensureAzureSubnet(admin, runtime, region, networkDefaults, { dryRun: true });
    if (subnet.source !== "created") {
      networkPolicy = await checkSubnetNetworkPolicy(runtime, subnet.subnetId);
      for (const issue of networkPolicy.issues) blockers.push(issue);
      warnings.push(...networkPolicy.warnings);
    } else {
      warnings.push("The lab network does not exist yet — it will be created on the first real launch.");
    }
  } catch (e) {
    blockers.push({
      field: "subnet_id",
      message: e instanceof Error ? e.message : "Subnet resolution failed",
      suggestion: "Set a Subnet ID manually, or grant Network Contributor to the service principal.",
    });
  }

  const ok = blockers.length === 0;
  return {
    ok,
    accountId: runtime.accountId,
    accountName: runtime.displayName,
    region,
    startedAt,
    finishedAt: new Date().toISOString(),
    subscription,
    subnet,
    readiness,
    networkPolicy,
    blockers,
    warnings,
    summary: ok
      ? `Dry run passed — subscription enabled, subnet ${subnet?.source ?? "resolved"} (${subnet?.subnetId ?? "n/a"}). No resources were created.`
      : `Dry run found ${blockers.length} blocking issue(s) — provisioning would fail.`,
  };
}
