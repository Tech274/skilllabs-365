import type { Tables } from "@/integrations/supabase/types";
import { Cloud, Server } from "lucide-react";

export type AccessTemplate = Tables<"access_templates">;
export type TemplateBatch = Tables<"template_batches">;
export type TemplateWorkspaceBatch = Tables<"template_workspace_batches">;
export type TemplateAssignment = Tables<"template_assignments">;
export type AccessSession = Tables<"access_sessions">;
export type AccessSessionEvent = Tables<"access_session_events">;

export type CloudProvider = "azure" | "aws" | "gcp" | "oci" | "ibm" | "alibaba" | "digitalocean" | "other";

export const ACTIVE_CLOUD_PROVIDERS = ["aws", "azure"] as const satisfies readonly CloudProvider[];

export function isActiveCloudProvider(provider: string): provider is (typeof ACTIVE_CLOUD_PROVIDERS)[number] {
  return ACTIVE_CLOUD_PROVIDERS.some((activeProvider) => activeProvider === provider);
}

export const PROVIDER_META: Record<CloudProvider, { label: string; color: string; bg: string; tagline: string; implemented: boolean }> = {
  aws: {
    label: "AWS",
    color: "text-orange-400",
    bg: "bg-orange-500/10 border-orange-500/30",
    tagline: "Amazon Web Services",
    implemented: true,
  },
  azure: {
    label: "Azure",
    color: "text-sky-400",
    bg: "bg-sky-500/10 border-sky-500/30",
    tagline: "Microsoft Azure",
    implemented: true,
  },
  gcp: {
    label: "GCP",
    color: "text-emerald-400",
    bg: "bg-emerald-500/10 border-emerald-500/30",
    tagline: "Google Cloud Platform",
    implemented: false,
  },

  oci: {
    label: "OCI",
    color: "text-red-400",
    bg: "bg-red-500/10 border-red-500/30",
    tagline: "Oracle Cloud Infrastructure",
    implemented: false,
  },
  ibm: {
    label: "IBM Cloud",
    color: "text-blue-400",
    bg: "bg-blue-500/10 border-blue-500/30",
    tagline: "IBM Cloud",
    implemented: false,
  },
  alibaba: {
    label: "Alibaba",
    color: "text-amber-400",
    bg: "bg-amber-500/10 border-amber-500/30",
    tagline: "Alibaba Cloud",
    implemented: false,
  },
  digitalocean: {
    label: "DigitalOcean",
    color: "text-cyan-400",
    bg: "bg-cyan-500/10 border-cyan-500/30",
    tagline: "DigitalOcean",
    implemented: false,
  },
  other: {
    label: "Other",
    color: "text-muted-foreground",
    bg: "bg-muted/40 border-border",
    tagline: "Custom cloud provider",
    implemented: false,
  },
};

export const PROVIDER_ICON: Record<CloudProvider, typeof Cloud> = {
  aws: Server,
  azure: Cloud,
  gcp: Cloud,
  oci: Cloud,
  ibm: Cloud,
  alibaba: Cloud,
  digitalocean: Cloud,
  other: Cloud,
};

export const TEMPLATE_STATUS_STYLE: Record<string, string> = {
  draft: "bg-muted text-muted-foreground border-border",
  published: "bg-success/10 text-success border-success/30",
  archived: "bg-warning/10 text-warning border-warning/30",
};

export const SESSION_STATUS_STYLE: Record<string, string> = {
  created: "bg-muted text-muted-foreground",
  active: "bg-success/10 text-success",
  expired: "bg-warning/10 text-warning",
  refreshed: "bg-primary/10 text-primary",
  revoked: "bg-destructive/10 text-destructive",
  failed: "bg-destructive/10 text-destructive",
  completed: "bg-muted text-muted-foreground",
};

export function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function formatCredit(value: number | null | undefined): string {
  const n = Number(value || 0);
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return n.toString();
}

/**
 * Provider-specific "access binding" fields stored on access_templates.provider_config.
 * These tell the orchestrator what to hand out when a learner generates a session:
 * which role/scope to assume, and where to land them in the cloud console.
 * Anything left blank falls back to the linked Resource Provider account defaults.
 */
export const ACCESS_BINDING_FIELDS: Record<string, { key: string; label: string; placeholder?: string; hint?: string }[]> = {
  aws: [
    { key: "role_arn", label: "Role ARN", placeholder: "arn:aws:iam::123456789012:role/LabAccess", hint: "Assumed via STS; the console link and CLI keys inherit this role." },
    { key: "external_id", label: "External ID (optional)" },
    { key: "session_policy", label: "Inline session policy JSON (optional)", hint: "Further restricts the assumed role for this template." },
  ],
  azure: [
    { key: "subscription_id", label: "Subscription ID", placeholder: "00000000-0000-0000-0000-000000000000" },
    { key: "resource_group", label: "Resource group (optional)", hint: "Narrows the RBAC assignment scope." },
    { key: "role_definition_id", label: "Role definition ID (optional)", placeholder: "Reader by default" },
  ],
  gcp: [
    { key: "project_id", label: "Project ID" },
    { key: "lab_service_account", label: "Lab service account", placeholder: "lab-runner@project.iam.gserviceaccount.com", hint: "Required if no learner IAM role is set. Impersonated to mint a short-lived access token." },
    { key: "user_role", label: "Learner IAM role", placeholder: "roles/viewer", hint: "Required if no lab service account is set. Granted to the learner's email with an expiry condition." },
  ],
};

export function bindingFieldsFor(provider: string) {
  return ACCESS_BINDING_FIELDS[provider] ?? [];
}

/**
 * Plain-language description of what the platform issues for each cloud once the
 * access binding is complete. Shown to learners on the link screen so they know
 * exactly which credentials will appear, and which fields are still missing.
 */
export interface CredentialChecklistItem {
  /** Binding field this item depends on (matches readiness blocker `field`). */
  field: string;
  label: string;
  detail: string;
  /** false when the item is optional / always issued. */
  required: boolean;
}

export const CREDENTIAL_CHECKLIST: Record<string, CredentialChecklistItem[]> = {
  aws: [
    { field: "provider_account", label: "AWS account connection", detail: "An AWS resource provider account must be linked so the platform can call STS on your behalf.", required: true },
    { field: "role_arn", label: "Lab IAM role", detail: "The role the platform assumes for you — it defines everything you can do in the console.", required: true },
    { field: "external_id", label: "External ID", detail: "Optional confused-deputy protection required by the role trust policy.", required: false },
    { field: "session_policy", label: "Session policy", detail: "Optional inline policy that further narrows the role for this lab.", required: false },
  ],
  azure: [
    { field: "provider_account", label: "Azure account connection", detail: "An Azure resource provider account must be linked so the platform can create the RBAC assignment.", required: true },
    { field: "subscription_id", label: "Subscription", detail: "The subscription your time-boxed role assignment is scoped to.", required: true },
    { field: "resource_group", label: "Resource group", detail: "Optional — narrows the assignment to a single resource group instead of the whole subscription.", required: false },
    { field: "role_definition_id", label: "Role definition", detail: "Optional — defaults to Reader if the administrator leaves it blank.", required: false },
  ],
  gcp: [
    { field: "provider_account", label: "GCP account connection", detail: "A GCP resource provider account must be linked so the platform can mint tokens.", required: true },
    { field: "project_id", label: "Project", detail: "The Google Cloud project your access is scoped to.", required: true },
    { field: "gcp_access_method", label: "Access method", detail: "At least one is required: a lab service account for a short-lived token, or a learner IAM role for console access.", required: true },
    { field: "lab_service_account", label: "Lab service account", detail: "Impersonated to give you a short-lived OAuth access token.", required: false },
    { field: "user_role", label: "Learner IAM role", detail: "Granted to your identity with an expiry matching the session.", required: false },
    { field: "gcp_principal_email", label: "Your Google identity", detail: "Required only when the lab grants you an IAM role — an admin must record your Google account email on your profile.", required: false },
  ],
};

/** What the learner actually receives when the session is minted. */
export const CREDENTIAL_OUTPUT: Record<string, string[]> = {
  aws: [
    "A federated AWS Management Console sign-in link (no password needed).",
    "Temporary CLI credentials: access key ID, secret access key and session token.",
    "All of it scoped to the lab role and revoked when the timer hits zero.",
  ],
  azure: [
    "A time-boxed Azure RBAC assignment on your own Entra ID account.",
    "An Azure portal deep link straight to the scoped subscription or resource group.",
    "The assignment is deleted automatically when the session ends.",
  ],
  gcp: [
    "A Google Cloud console link for the lab project.",
    "Optionally a short-lived OAuth access token from the lab service account.",
    "Any IAM grant carries an expiry condition matching the session end.",
  ],
};

/** Learner-facing blocker copy when a GCP template has no access method configured. */
export const GCP_ACCESS_METHOD_MESSAGE =
  "Set lab_service_account for a short-lived OAuth token and/or user_role for time-boxed console access.";

/**
 * Older backends still fail at create-time with a prose error instead of a
 * readiness blocker. Convert that into the same structured readiness shape so
 * the checklist and the disabled Generate Link behave identically.
 */
export function gcpReadinessFromCreateError(
  provider: string | null | undefined,
  message: string | null | undefined,
): { ready: false; provider: string; blockers: { field: string; message: string }[]; warnings: never[] } | null {
  if (provider !== "gcp" || !message) return null;
  const m = message.toLowerCase();
  const looksLikeMissingMethod =
    m.includes("gcp template is incomplete")
    || (m.includes("lab_service_account") && m.includes("user_role"));
  if (!looksLikeMissingMethod) return null;
  return {
    ready: false,
    provider: "gcp",
    blockers: [{ field: "gcp_access_method", message: GCP_ACCESS_METHOD_MESSAGE }],
    warnings: [],
  };
}

/**
 * Client-side mirror of the server binding validation for GCP. Used to block an
 * admin from saving an unusable binding before it reaches a learner.
 */
export function gcpBindingBlockers(binding: Record<string, string | undefined>): { field: string; message: string }[] {
  const val = (k: string) => (binding[k] ?? "").trim();
  const blockers: { field: string; message: string }[] = [];
  const project = val("project_id");
  const sa = val("lab_service_account");
  const role = val("user_role");

  if (!project) {
    blockers.push({ field: "project_id", message: "Project ID is required to scope the grant." });
  } else if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) {
    blockers.push({ field: "project_id", message: "Project ID must be 6–30 lowercase letters, digits or hyphens, starting with a letter." });
  }
  if (sa && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(sa)) {
    blockers.push({ field: "lab_service_account", message: "Service account must look like name@project.iam.gserviceaccount.com." });
  }
  if (role && !role.startsWith("roles/")) {
    blockers.push({ field: "user_role", message: 'Learner IAM role must start with "roles/" (e.g. roles/viewer).' });
  }
  if (!sa && !role) {
    blockers.push({ field: "gcp_access_method", message: GCP_ACCESS_METHOD_MESSAGE });
  }
  return blockers;
}

/** Provider-aware save guard. Only GCP has client-side rules today. */
export function bindingSaveBlockers(
  provider: string,
  binding: Record<string, string | undefined>,
): { field: string; message: string }[] {
  return provider === "gcp" ? gcpBindingBlockers(binding) : [];
}

/** Binding keys whose changes are worth an explicit audit entry. */
export const GCP_ACCESS_METHOD_FIELDS = ["project_id", "lab_service_account", "user_role"] as const;

/** Learner-facing blocker copy when a GCP template needs a learner Google identity. */
export const GCP_PRINCIPAL_EMAIL_MESSAGE =
  "This user is missing gcp_principal_email on their profile. An admin must set it before granting GCP IAM role access.";

const AWS_ROLE_ARN_RE = /^arn:aws[a-z-]*:iam::\d{12}:role\/.+$/;
const AZURE_GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GCP_PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/**
 * Minimum provider binding required before a Cloud Access template may leave
 * `draft`. Mirrors the database trigger `validate_access_template_publish` so
 * the admin UI can explain the gap before the server rejects the change.
 * Draft saving stays unrestricted — this only gates `published`.
 */
export function publishReadinessBlockers(
  provider: string,
  binding: Record<string, string | undefined> | null | undefined,
): { field: string; message: string }[] {
  const val = (k: string) => String((binding ?? {})[k] ?? "").trim();
  const blockers: { field: string; message: string }[] = [];

  if (provider === "aws") {
    const arn = val("role_arn");
    if (!arn) {
      blockers.push({ field: "role_arn", message: "Role ARN is required before publishing — the platform assumes it via STS." });
    } else if (!AWS_ROLE_ARN_RE.test(arn)) {
      blockers.push({ field: "role_arn", message: "Role ARN is not valid. Expected arn:aws:iam::<12-digit-account>:role/<RoleName>." });
    }
  } else if (provider === "azure") {
    const sub = val("subscription_id");
    if (!sub) {
      blockers.push({ field: "subscription_id", message: "Subscription ID is required before publishing — it scopes the RBAC assignment." });
    } else if (!AZURE_GUID_RE.test(sub)) {
      blockers.push({ field: "subscription_id", message: "Subscription ID must be a GUID." });
    }
  } else if (provider === "gcp") {
    const project = val("project_id");
    if (!project) {
      blockers.push({ field: "project_id", message: "Project ID is required before publishing." });
    } else if (!GCP_PROJECT_RE.test(project)) {
      blockers.push({ field: "project_id", message: "Project ID must be 6–30 lowercase letters, digits or hyphens, starting with a letter." });
    }
    if (!val("lab_service_account") && !val("user_role")) {
      blockers.push({ field: "gcp_access_method", message: GCP_ACCESS_METHOD_MESSAGE });
    }
  }

  return blockers;
}
