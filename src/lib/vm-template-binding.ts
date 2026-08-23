/**
 * VM Lab Template Binding — shared model + validation.
 *
 * A "binding" is the provider-specific configuration a VM lab template needs
 * before a learner can launch it (subscription/account, network, image, size,
 * credentials, gateway settings). Readiness is computed from this config
 * layered over the linked resource provider account defaults so admins never
 * have to retype what the provider account already knows.
 */

export type VmBindingProvider = "azure" | "aws" | "gcp";

export type VmBindingStatus = "draft" | "ready" | "blocked" | "archived";

export interface VmBindingField {
  key: string;
  label: string;
  required?: boolean;
  placeholder?: string;
  hint?: string;
  /** Grouping used by the Readiness tab. */
  group: "provider" | "network" | "image" | "credential" | "gateway" | "session";
}

export interface VmBindingIssue {
  field: string;
  message: string;
}

export interface VmBindingValidation {
  ready: boolean;
  provider: VmBindingProvider;
  blockers: VmBindingIssue[];
  warnings: VmBindingIssue[];
}

export const VM_BINDING_FIELDS: Record<VmBindingProvider, VmBindingField[]> = {
  azure: [
    { key: "subscription_id", label: "Subscription ID", required: true, group: "provider", placeholder: "00000000-0000-0000-0000-000000000000" },
    { key: "resource_group", label: "Resource group", required: true, group: "provider", hint: "Where lab VMs and their disks are created." },
    { key: "region", label: "Region", required: true, group: "provider", placeholder: "eastus" },
    { key: "vnet_id", label: "Virtual network ID", group: "network", hint: "Optional when the subnet ID is fully qualified." },
    { key: "subnet_id", label: "Subnet ID", required: true, group: "network", hint: "Must be the fully qualified resource ID." },
    { key: "network_security_group_id", label: "Network security group ID", group: "network" },
    { key: "vm_size", label: "VM size", required: true, group: "image", placeholder: "Standard_B2s" },
    { key: "image_reference", label: "Image reference", required: true, group: "image", hint: "Marketplace URN or gallery image resource ID." },
    { key: "admin_username", label: "Admin username", required: true, group: "credential", placeholder: "labuser" },
    { key: "admin_password_source", label: "Admin password source", required: true, group: "credential", hint: "e.g. provider_account, key_vault or generated." },
    { key: "guacamole_connection_mode", label: "Guacamole connection mode", required: true, group: "gateway", placeholder: "rdp" },
    { key: "idle_timeout_minutes", label: "Idle timeout (minutes)", group: "session" },
    { key: "max_session_minutes", label: "Max session (minutes)", group: "session" },
  ],
  aws: [
    { key: "account_id", label: "AWS account ID", required: true, group: "provider", placeholder: "123456789012" },
    { key: "region", label: "Region", required: true, group: "provider", placeholder: "us-east-1" },
    { key: "vpc_id", label: "VPC ID", group: "network", placeholder: "vpc-…" },
    { key: "subnet_id", label: "Subnet ID", required: true, group: "network", placeholder: "subnet-…" },
    { key: "security_group_id", label: "Security group ID", required: true, group: "network", placeholder: "sg-…" },
    { key: "ami_id", label: "AMI ID", required: true, group: "image", placeholder: "ami-…" },
    { key: "instance_type", label: "Instance type", required: true, group: "image", placeholder: "t3.medium" },
    { key: "key_pair_name", label: "Key pair name", group: "credential" },
    { key: "instance_profile_arn", label: "Instance profile ARN", group: "credential" },
    { key: "admin_username", label: "Admin username", required: true, group: "credential", placeholder: "ec2-user" },
    { key: "connection_protocol", label: "Connection protocol", required: true, group: "gateway", placeholder: "ssh" },
    { key: "guacamole_gateway_cidr", label: "Guacamole gateway CIDR", group: "gateway", hint: "Source range allowed to reach the lab instance." },
    { key: "idle_timeout_minutes", label: "Idle timeout (minutes)", group: "session" },
    { key: "max_session_minutes", label: "Max session (minutes)", group: "session" },
  ],
  gcp: [
    { key: "project_id", label: "Project ID", required: true, group: "provider" },
    { key: "zone", label: "Zone", required: true, group: "provider", placeholder: "us-central1-a" },
    { key: "network", label: "Network", required: true, group: "network", placeholder: "default" },
    { key: "subnet", label: "Subnetwork", group: "network" },
    { key: "firewall_tags", label: "Firewall tags", group: "network", hint: "Comma-separated network tags applied to lab VMs." },
    { key: "machine_type", label: "Machine type", required: true, group: "image", placeholder: "e2-medium" },
    { key: "image_project", label: "Image project", required: true, group: "image", placeholder: "debian-cloud" },
    { key: "image_family", label: "Image family", group: "image", hint: "Provide either an image family or an image ID." },
    { key: "image_id", label: "Image ID", group: "image" },
    { key: "service_account", label: "Service account", group: "credential" },
    { key: "admin_username", label: "Admin username", required: true, group: "credential", placeholder: "labuser" },
    { key: "connection_protocol", label: "Connection protocol", required: true, group: "gateway", placeholder: "ssh" },
    { key: "idle_timeout_minutes", label: "Idle timeout (minutes)", group: "session" },
    { key: "max_session_minutes", label: "Max session (minutes)", group: "session" },
  ],
};

export function requiredVmBindingFields(provider: VmBindingProvider): string[] {
  return (VM_BINDING_FIELDS[provider] ?? []).filter((f) => f.required).map((f) => f.key);
}

function str(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.join(",").trim();
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Layer the template binding config over the resource provider account defaults.
 *
 * Deterministic override rule: a key **present** on the template config always
 * wins — including when it is an explicit blank, which means "do not inherit".
 * Only absent (`undefined`) keys fall back to the provider account default.
 */
export function mergeVmBindingConfig(
  templateConfig: Record<string, unknown> | null | undefined,
  providerAccountDefaults?: Record<string, unknown> | null,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(providerAccountDefaults ?? {}) };
  for (const [key, value] of Object.entries(templateConfig ?? {})) {
    if (value === undefined) continue;
    merged[key] = value;
  }
  return merged;
}

const EXPENSIVE_AZURE = /^Standard_(D(8|16|32|64)|E(8|16|32|64)|N|H)/i;
const EXPENSIVE_AWS = /^(p[234]|g[45]|x1|m5\.(8|12|16|24)xlarge|c5\.(9|12|18|24)xlarge)/i;
const EXPENSIVE_GCP = /^(n1-highmem|n2-highmem|a2-|m1-|m2-)/i;

function timeoutIssues(cfg: Record<string, unknown>, warnings: VmBindingIssue[], blockers: VmBindingIssue[]) {
  const idleRaw = str(cfg.idle_timeout_minutes);
  const maxRaw = str(cfg.max_session_minutes);
  const idle = idleRaw ? Number(idleRaw) : NaN;
  const max = maxRaw ? Number(maxRaw) : NaN;

  if (idleRaw && (!Number.isFinite(idle) || idle <= 0)) {
    blockers.push({ field: "idle_timeout_minutes", message: "Idle timeout must be a positive number of minutes." });
  }
  if (maxRaw && (!Number.isFinite(max) || max <= 0)) {
    blockers.push({ field: "max_session_minutes", message: "Max session length must be a positive number of minutes." });
  }
  if (Number.isFinite(idle) && Number.isFinite(max) && idle > max) {
    blockers.push({ field: "idle_timeout_minutes", message: "Idle timeout cannot be longer than the maximum session length." });
  }
  if (!idleRaw) {
    warnings.push({ field: "idle_timeout_minutes", message: "No idle timeout set — the platform default will be used for cleanup." });
  }
  if (!maxRaw) {
    warnings.push({ field: "max_session_minutes", message: "No maximum session length set — the platform default will be used." });
  }
}

export function validateVmBinding(
  provider: VmBindingProvider,
  config: Record<string, unknown> | null | undefined,
  providerAccountDefaults?: Record<string, unknown> | null,
): VmBindingValidation {
  const cfg = mergeVmBindingConfig(config, providerAccountDefaults);
  const blockers: VmBindingIssue[] = [];
  const warnings: VmBindingIssue[] = [];
  const fields = VM_BINDING_FIELDS[provider] ?? [];

  if (!fields.length) {
    return {
      ready: false,
      provider,
      blockers: [{ field: "provider", message: `Provider "${provider}" is not supported for VM labs.` }],
      warnings: [],
    };
  }

  for (const field of fields) {
    if (!field.required) continue;
    if (!str(cfg[field.key])) {
      blockers.push({ field: field.key, message: `${field.label} is required before this lab can be published.` });
    }
  }

  if (provider === "azure") {
    const sub = str(cfg.subscription_id);
    if (sub && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sub)) {
      blockers.push({ field: "subscription_id", message: "Subscription ID must be a GUID." });
    }
    const subnet = str(cfg.subnet_id);
    if (subnet && !subnet.startsWith("/subscriptions/") && !str(cfg.vnet_id)) {
      warnings.push({ field: "subnet_id", message: "Subnet ID is not fully qualified and no virtual network ID is set — provisioning will try to resolve it." });
    }
    if (EXPENSIVE_AZURE.test(str(cfg.vm_size))) {
      warnings.push({ field: "vm_size", message: "This VM size may be expensive for large cohorts." });
    }
    if (!str(cfg.network_security_group_id)) {
      warnings.push({ field: "network_security_group_id", message: "No network security group set — the subnet's default rules will apply." });
    }
    const mode = str(cfg.guacamole_connection_mode).toLowerCase();
    if (mode && !["rdp", "ssh", "vnc"].includes(mode)) {
      blockers.push({ field: "guacamole_connection_mode", message: "Guacamole connection mode must be rdp, ssh or vnc." });
    }
  } else if (provider === "aws") {
    const account = str(cfg.account_id);
    if (account && !/^\d{12}$/.test(account)) {
      blockers.push({ field: "account_id", message: "AWS account ID must be 12 digits." });
    }
    const subnet = str(cfg.subnet_id);
    if (subnet && !subnet.startsWith("subnet-")) {
      blockers.push({ field: "subnet_id", message: "Subnet ID must look like subnet-0123456789abcdef0." });
    }
    const sg = str(cfg.security_group_id);
    if (sg && !sg.startsWith("sg-")) {
      blockers.push({ field: "security_group_id", message: "Security group ID must look like sg-0123456789abcdef0." });
    }
    const ami = str(cfg.ami_id);
    if (ami && !ami.startsWith("ami-")) {
      blockers.push({ field: "ami_id", message: "AMI ID must look like ami-0123456789abcdef0." });
    }
    const proto = str(cfg.connection_protocol).toLowerCase();
    if (proto && !["ssh", "rdp", "vnc"].includes(proto)) {
      blockers.push({ field: "connection_protocol", message: "Connection protocol must be ssh, rdp or vnc." });
    }
    if (!str(cfg.vpc_id)) {
      warnings.push({ field: "vpc_id", message: "No VPC ID set — it will be resolved from the subnet at launch time." });
    }
    if (!str(cfg.guacamole_gateway_cidr)) {
      warnings.push({ field: "guacamole_gateway_cidr", message: "No gateway CIDR set — make sure the security group already allows the Guacamole gateway." });
    }
    if (EXPENSIVE_AWS.test(str(cfg.instance_type))) {
      warnings.push({ field: "instance_type", message: "This instance type may be expensive for large cohorts." });
    }
  } else {
    const project = str(cfg.project_id);
    if (project && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) {
      blockers.push({ field: "project_id", message: "Project ID must be 6–30 lowercase letters, digits or hyphens, starting with a letter." });
    }
    const zone = str(cfg.zone);
    if (zone && !/^[a-z]+-[a-z0-9]+-[a-z]$/.test(zone)) {
      blockers.push({ field: "zone", message: "Zone must look like us-central1-a." });
    }
    if (str(cfg.image_project") === undefined) { /* unreachable */ }
    if (!str(cfg.image_family) && !str(cfg.image_id)) {
      blockers.push({ field: "image_family", message: "Provide either an image family or an image ID." });
    }
    const proto = str(cfg.connection_protocol).toLowerCase();
    if (proto && !["ssh", "rdp", "vnc"].includes(proto)) {
      blockers.push({ field: "connection_protocol", message: "Connection protocol must be ssh, rdp or vnc." });
    }
    if (!str(cfg.subnet)) {
      warnings.push({ field: "subnet", message: "No subnetwork set — the network's auto-mode subnet for the zone will be used." });
    }
    if (!str(cfg.service_account)) {
      warnings.push({ field: "service_account", message: "No service account set — lab VMs will use the project's default compute service account." });
    }
    if (EXPENSIVE_GCP.test(str(cfg.machine_type))) {
      warnings.push({ field: "machine_type", message: "This machine type may be expensive for large cohorts." });
    }
  }

  timeoutIssues(cfg, warnings, blockers);

  return { ready: blockers.length === 0, provider, blockers, warnings };
}

export interface VmBindingReadinessSummary {
  status: "ready" | "blocked" | "attention";
  label: string;
  tone: "success" | "warning" | "destructive";
  blockerCount: number;
  warningCount: number;
  description: string;
}

export function vmBindingReadinessSummary(
  blockers: VmBindingIssue[] | null | undefined,
  warnings: VmBindingIssue[] | null | undefined,
): VmBindingReadinessSummary {
  const b = blockers ?? [];
  const w = warnings ?? [];
  if (b.length) {
    return {
      status: "blocked",
      label: `Blocked · ${b.length} blocker${b.length === 1 ? "" : "s"}`,
      tone: "destructive",
      blockerCount: b.length,
      warningCount: w.length,
      description: "Resolve every blocker before this VM lab can be published or launched.",
    };
  }
  if (w.length) {
    return {
      status: "attention",
      label: `Ready · ${w.length} warning${w.length === 1 ? "" : "s"}`,
      tone: "warning",
      blockerCount: 0,
      warningCount: w.length,
      description: "The binding is publishable, but review the warnings before a large cohort runs it.",
    };
  }
  return {
    status: "ready",
    label: "Ready",
    tone: "success",
    blockerCount: 0,
    warningCount: 0,
    description: "All required binding fields are set. Learners can launch this lab.",
  };
}
