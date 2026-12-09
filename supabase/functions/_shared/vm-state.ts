// Canonical VM lifecycle state machine and Azure → DB status mapping.
//
// DB enum public.vm_status:
//   provisioning -> Azure create issued, VM not yet running
//   starting     -> reserved (manual start)
//   running      -> Azure PowerState/running, reachable
//   idle         -> running but no session activity (set by cleanup)
//   expired      -> session duration elapsed
//   stopped      -> user-initiated stop, VM kept allocated
//   deallocated  -> Azure VM kept but compute released
//   terminated   -> Azure VM deleted (permanent)
//   failed       -> provisioning or Azure operation failed
//
// Terminal states (no further transitions): terminated, failed, expired.
// Polling should stop when status ∈ terminal ∪ {running, deallocated, stopped}.

export type VmStatus =
  | "provisioning" | "starting" | "running" | "idle" | "expired"
  | "stopped" | "deallocated" | "terminated" | "failed";

export const TERMINAL_VM_STATUSES: VmStatus[] = ["terminated", "failed", "expired"];

export function isTerminal(s: VmStatus | string | null | undefined): boolean {
  return !!s && (TERMINAL_VM_STATUSES as string[]).includes(s);
}

/** Map Azure VM instanceView statuses → DB vm_status, or null if unchanged. */
export function azureStatusToVmStatus(
  statuses: Array<{ code?: string; level?: string }> | undefined
): VmStatus | null {
  if (!statuses || !statuses.length) return null;
  const codes = statuses.map((s) => s.code || "").filter(Boolean);

  // Provisioning failures are terminal.
  if (codes.some((c) => c === "ProvisioningState/failed" || c.startsWith("ProvisioningState/failed/"))) {
    return "failed";
  }
  const power = codes.find((c) => c.startsWith("PowerState/"));
  if (power === "PowerState/running") return "running";
  if (power === "PowerState/stopped") return "stopped";
  if (power === "PowerState/deallocated") return "deallocated";
  if (power === "PowerState/stopping" || power === "PowerState/deallocating") return null;

  // Still provisioning.
  if (codes.some((c) => c === "ProvisioningState/creating" || c === "ProvisioningState/updating")) {
    return "provisioning";
  }
  return null;
}

/**
 * Failure phases used so every provisioning error reports where it happened
 * instead of falling back to "unknown".
 */
export type AzureFailurePhase =
  | "quota"
  | "capacity"
  | "subnet"
  | "virtual-network"
  | "resource-group"
  | "gateway"
  | "authentication"
  | "authorization"
  | "subscription"
  | "image"
  | "credentials"
  | "configuration"
  | "network"
  | "compute";

const PHASE_LABELS: Record<AzureFailurePhase, string> = {
  quota: "Quota",
  capacity: "Capacity",
  subnet: "Subnet",
  "virtual-network": "Virtual network",
  "resource-group": "Resource group",
  gateway: "Gateway",
  authentication: "Authentication",
  authorization: "Authorization",
  subscription: "Subscription",
  image: "OS image",
  credentials: "Credentials",
  configuration: "Configuration",
  network: "Networking",
  compute: "Compute",
};

/** Classify a raw Azure/provisioning error into a failure phase. Never returns "unknown". */
export function azureFailurePhase(raw: string): AzureFailurePhase {
  const m = raw || "";
  if (/quota|Cores quota|QuotaExceeded|LimitExceeded|exceeding approved/i.test(m)) return "quota";
  if (/SkuNotAvailable|NotAvailableForSubscription|AllocationFailed|ZonalAllocationFailed|OverconstrainedAllocationRequest|Capacity Restrictions/i.test(m)) return "capacity";
  if (/subnet|SubnetIsFull|PrivateIPAddressIsAlreadyUsed|SubnetNotFound|InvalidSubnet/i.test(m)) return "subnet";
  if (/virtual ?network|vnet|VirtualNetworkNotFound|AddressSpace|CIDR/i.test(m)) return "virtual-network";
  if (/ResourceGroupNotFound|resource group|InvalidResourceLocation/i.test(m)) return "resource-group";
  if (/guacamole|gateway|remote desktop connection|RDP endpoint|connection token/i.test(m)) return "gateway";
  if (/AADSTS|invalid_client|Azure auth failed|token request failed|unauthorized_client/i.test(m)) return "authentication";
  if (/AuthorizationFailed|Forbidden|insufficient privileges|RoleAssignment/i.test(m)) return "authorization";
  if (/Subscription(NotFound|DoesNotHaveServer)|DisabledSubscription|MissingSubscriptionRegistration|SubscriptionNotRegistered/i.test(m)) return "subscription";
  if (/image|PlatformImage|MarketplacePurchaseEligibility|ImageNotFound|osProfile.*image/i.test(m)) return "image";
  if (/password|admin username|adminPassword|Key Vault|secret/i.test(m)) return "credentials";
  if (/network interface|NIC|publicIP|NSG|NetworkSecurityGroup|NetworkingInternalOperationError/i.test(m)) return "network";
  if (/InvalidParameter|InvalidTemplateDeployment|BadRequest|missing|not configured/i.test(m)) return "configuration";
  return "compute";
}

/** Human label for a failure phase, e.g. "Subnet". */
export function azureFailurePhaseLabel(phase: AzureFailurePhase): string {
  return PHASE_LABELS[phase];
}

/** Translate raw Azure / provisioning errors into user-friendly messages, prefixed with the failure phase. */
export function mapAzureError(raw: string): string {
  return `[${azureFailurePhaseLabel(azureFailurePhase(raw))}] ${mapAzureErrorMessage(raw)}`;
}

/**
 * Pull the concrete quota facts out of an Azure quota error so the user sees
 * the exact family, current limit, usage and required cores.
 */
export function parseAzureQuotaDetails(raw: string): {
  family?: string;
  location?: string;
  limit?: number;
  usage?: number;
  required?: number;
} {
  const m = raw || "";
  const family = m.match(/exceeding approved\s+([A-Za-z0-9_]+)\s+Cores quota/i)?.[1]
    ?? m.match(/"resourceName"\s*:\s*"([A-Za-z0-9_]+)"/i)?.[1];
  const location = m.match(/Location:\s*([A-Za-z0-9]+)/i)?.[1];
  const limit = m.match(/Current Limit:\s*(\d+)/i)?.[1];
  const usage = m.match(/Current Usage:\s*(\d+)/i)?.[1];
  const required = m.match(/Additional Required:\s*(\d+)/i)?.[1]
    ?? m.match(/\(Minimum\) New Limit Required:\s*(\d+)/i)?.[1];
  return {
    family,
    location,
    limit: limit ? Number(limit) : undefined,
    usage: usage ? Number(usage) : undefined,
    required: required ? Number(required) : undefined,
  };
}

function mapAzureErrorMessage(raw: string): string {
  const m = raw || "";

  if (/exceeding approved.*Cores quota|QuotaExceeded|OperationNotAllowed.*quota/i.test(m)) {
    const q = parseAzureQuotaDetails(m);
    const parts: string[] = [];
    if (q.family) parts.push(`quota "${q.family}"`);
    if (q.location) parts.push(`region ${q.location}`);
    if (q.limit !== undefined) parts.push(`current limit ${q.limit} cores`);
    if (q.usage !== undefined) parts.push(`current usage ${q.usage} cores`);
    if (q.required !== undefined) parts.push(`this VM needs ${q.required} more cores`);
    const detail = parts.length ? ` (${parts.join(", ")})` : "";
    return `Azure VM quota exceeded${detail}. Stop or delete unused VMs, pick a VM size from a family that has quota, or ask an administrator to request a quota increase for${q.family ? ` ${q.family}` : " this family"}${q.location ? ` in ${q.location}` : ""}.`;
  }

  if (/SkuNotAvailable|NotAvailableForSubscription/i.test(m)) {
    return "The selected VM size is not available in this region for your subscription. Try a different region or VM size.";
  }
  if (/AllocationFailed|ZonalAllocationFailed|OverconstrainedAllocationRequest/i.test(m)) {
    return "Azure could not allocate capacity for this VM right now. Please retry in a few minutes or choose a different region.";
  }
  if (/InvalidParameter|InvalidTemplateDeployment|BadRequest/i.test(m)) {
    return "The lab template has an invalid Azure configuration. An administrator should review the VM size, image, and region.";
  }
  if (/AuthorizationFailed|Forbidden|insufficient privileges/i.test(m)) {
    return "Azure rejected the request due to insufficient permissions. Please contact your administrator.";
  }
  if (/SubscriptionNotFound|SubscriptionDoesNotHaveServer|DisabledSubscription/i.test(m)) {
    return "The configured Azure subscription could not be found or is disabled. An administrator must verify the Subscription ID on the linked resource provider (Admin → Resource Providers) and that its service principal has access.";
  }
  if (/ResourceGroupNotFound/i.test(m)) {
    return "The configured Azure resource group does not exist. An administrator must verify the Resource Group on the linked resource provider (Admin → Resource Providers).";
  }
  if (/MissingSubscriptionRegistration|SubscriptionNotRegistered/i.test(m)) {
    return "The Azure subscription is not registered for the required resource providers (Microsoft.Compute / Microsoft.Network). An administrator must register them.";
  }
  if (/Azure auth failed|AADSTS|invalid_client/i.test(m)) {
    return "Azure authentication failed. Please contact your administrator.";
  }

  if (/SubnetIsFull|PrivateIPAddressIsAlreadyUsed|NetworkingInternalOperationError/i.test(m)) {
    return "The lab network is at capacity. Please ask an administrator to free addresses or expand the subnet.";
  }
  if (/OperationNotAllowed/i.test(m)) {
    return "This operation is not currently allowed by Azure. Please try again later or contact your administrator.";
  }

  // Phase-specific fallbacks so a failure is never reported as "unknown".
  switch (azureFailurePhase(m)) {
    case "subnet":
      return "The lab subnet could not be resolved or used. An administrator should verify the Subnet ID on the linked resource provider (Admin → Resource Providers).";
    case "virtual-network":
      return "The lab virtual network could not be resolved or created. An administrator should verify the VNet name and CIDR in Settings → Networking.";
    case "resource-group":
      return "The Azure resource group could not be resolved or created in this region. An administrator should verify the resource group and region.";
    case "gateway":
      return "The remote desktop gateway could not prepare this session. An administrator should verify the gateway URL and credentials in Settings → Gateway.";
    case "credentials":
      return "Azure rejected the VM credentials. An administrator should verify the VM admin username/password or Key Vault secret.";
    case "image":
      return "The requested OS image is unavailable for this subscription or region. An administrator should pick a different image.";
    case "network":
      return "The lab network interface could not be created. Please retry, or contact your administrator if it persists.";
    default:
      return "Lab provisioning failed while creating the virtual machine. Please try again, or contact your administrator if the issue persists.";
  }
}

