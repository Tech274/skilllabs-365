// Maps raw provisioning errors (mostly Azure/resource-provider config issues)
// to the specific Admin → Resource Providers field that must be fixed.

export interface ProvisioningErrorHint {
  title: string;
  detail: string;
  /** Admin form fields the operator has to complete. */
  fields: { key: string; label: string }[];
  steps: string[];
  /** Highlighted, admin-facing remediation callout. */
  fixIt?: { title: string; steps: string[] };
  /** Where the fix lives, when an admin route can be linked. */
  adminPath?: string;
  adminLabel?: string;
}

const FIELD_LABELS: Record<string, string> = {
  subnet_id: "Subnet ID (fully qualified ARM resource id)",
  vm_admin_password: "VM Admin Password",
  vm_admin_username: "VM Admin Username",
  key_vault_uri: "Key Vault URI",
  subscription_id: "Subscription ID",
  tenant_id: "Directory (tenant) ID",
  client_id: "Application (client) ID",
  client_secret: "Client Secret Value",
  resource_group: "Resource Group",
  default_region: "Default region (optional — leave blank to auto-select)",
  vm_size: "Instance type / VM size (on the lab template)",
};

const PATTERNS: { test: RegExp; field: string }[] = [
  { test: /subnet/i, field: "subnet_id" },
  { test: /vm admin password|admin password/i, field: "vm_admin_password" },
  { test: /key vault/i, field: "key_vault_uri" },
  { test: /subscription id|SubscriptionNotFound/i, field: "subscription_id" },
  { test: /tenant/i, field: "tenant_id" },
  { test: /client secret|invalid_client/i, field: "client_secret" },
  { test: /application \(client\) id|client id/i, field: "client_id" },
  { test: /resource group/i, field: "resource_group" },
];

/** Pull structured hints out of an edge-function error payload or message. */
export function parseProvisioningError(
  message: string,
  payload?: { missing_fields?: string[]; setting?: string; suggestion?: string } | null,
): ProvisioningErrorHint {
  const raw = message || "Provisioning failed";
  const keys = new Set<string>(payload?.missing_fields ?? []);
  if (!keys.size) {
    for (const p of PATTERNS) if (p.test.test(raw)) keys.add(p.field);
  }

  const fields = [...keys].map((key) => ({ key, label: FIELD_LABELS[key] ?? key }));

  // No candidate region offers the requested instance type — this is a capacity /
  // region-enablement problem, not a missing credential, so give targeted steps.
  if (/no available aws region|no aws region is available/i.test(raw)) {
    return {
      title: "No region with capacity for this instance type",
      detail: raw,
      fields,
      steps: [
        "Choose a smaller or more widely available instance type on the lab template (for example t3.medium).",
        "Enable a region that offers this instance type on the AWS account, or set a default region that supports it.",
        "Grant ec2:DescribeRegions and ec2:DescribeInstanceTypeOfferings so regions can be auto-selected.",
      ],
      adminPath: "/admin/resource-providers",
      adminLabel: payload?.setting ?? "Resource Providers",
    };
  }

  if (/DisabledSubscription|ReadOnlyDisabledSubscription|subscription .* is disabled|could not be found or is disabled/i.test(raw)) {
    const subId = /subscription '?"?([0-9a-f-]{36})/i.exec(raw)?.[1];
    const account = payload?.setting?.split("→").pop()?.trim();
    return {
      title: "Azure subscription is disabled",
      detail: raw,
      fields: [],
      steps: [
        "Re-enable the Azure subscription in the Azure portal (Subscriptions → Reactivate), or",
        "Point this resource provider at an active subscription in Admin → Resource Providers.",
      ],
      fixIt: {
        title: "Fix it",
        steps: [
          `In the Azure portal open Subscriptions → ${subId ?? "the subscription"} → Overview → Reactivate ` +
            "(billing issues are cleared under Cost Management + Billing → Payment methods).",
          "Wait until the subscription state reads “Enabled” in Azure.",
          `Otherwise open Admin → Resource Providers → ${account || "Skt"} → Edit and replace the ` +
            "Subscription ID with an active subscription.",
          `Press “Check subscription” on the ${account || "Skt"} card, then “Test”, and launch the lab again.`,
        ],
      },
      adminPath: "/admin/resource-providers",
      adminLabel: "Resource Providers",
    };
  }


  if (fields.length) {
    return {
      title: "Cloud account is not fully configured",
      detail: raw,
      fields,
      steps: [
        "Open Admin → Resource Providers and edit the Azure account used by this lab.",
        `Complete: ${fields.map((f) => f.label).join(", ")}.`,
        "Use “Test connection”, save, then launch the lab again.",
      ],
      adminPath: "/admin/resource-providers",
      adminLabel: payload?.setting ?? "Resource Providers",
    };
  }


  if (/quota|QuotaExceeded/i.test(raw)) {
    return {
      title: "Azure quota exhausted",
      detail: raw,
      fields: [],
      steps: [
        "Terminate idle lab VMs to free cores, or",
        "Request a quota increase for the VM family in this region.",
      ],
    };
  }

  return {
    title: "Launch failed",
    detail: raw,
    fields: [],
    steps: ["Retry the launch. If it keeps failing, share the correlation id with an administrator."],
  };
}
