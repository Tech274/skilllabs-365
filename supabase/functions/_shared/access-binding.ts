/**
 * Access binding validation + least-privilege preview.
 *
 * A "binding" is the provider_config stored on an access_template. It tells the
 * orchestrator what identity/scope to hand out when a learner mints temporary
 * credentials. This module is the single source of truth for validating that
 * binding and describing — in plain language — exactly what will be issued.
 */

export interface BindingIssue {
  field: string;
  message: string;
}

export interface BindingPreview {
  provider: string;
  valid: boolean;
  errors: BindingIssue[];
  warnings: BindingIssue[];
  /** What identity the learner effectively becomes. */
  principal: string;
  /** Where the grant applies. */
  scope: string;
  /** Human-readable permission summary lines. */
  permissions: string[];
  /** How the credential is time-boxed. */
  ttl: string;
  /** How it gets taken away. */
  revocation: string;
  /** Rough least-privilege rating for admin reassurance. */
  risk: "low" | "medium" | "high";
}

const AWS_ROLE_ARN = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]+$/;
const AZURE_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GCP_PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const GCP_SA = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z0-9-]+\.iam\.gserviceaccount\.com$/;

const AZURE_BUILTIN_ROLES: Record<string, string> = {
  "acdd72a7-3385-48ef-bd42-f606fba81ae7": "Reader (read-only)",
  "b24988ac-6180-42a0-ab88-20f7382dd24c": "Contributor (create/modify/delete)",
  "8e3af657-a8ff-443c-a75c-2fe8c4bcb635": "Owner (full control incl. RBAC)",
};

const HIGH_RISK_GCP_ROLES = ["roles/owner", "roles/editor", "roles/iam.securityAdmin"];

/** Learner-facing blocker copy when a GCP template has no access method configured. */
export const GCP_ACCESS_METHOD_MESSAGE =
  "Set lab_service_account for a short-lived OAuth token and/or user_role for time-boxed console access.";

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function validateBinding(
  provider: string,
  binding: Record<string, unknown>,
  opts: { durationMinutes?: number; region?: string | null; accountDefaults?: Record<string, unknown> | null } = {},
): BindingPreview {
  const errors: BindingIssue[] = [];
  const warnings: BindingIssue[] = [];
  const defaults = opts.accountDefaults ?? {};
  const pick = (key: string) => str(binding[key]) || str(defaults[key]);
  const duration = opts.durationMinutes ?? 60;
  const ttl = `${duration} minute${duration === 1 ? "" : "s"} (credential expires with the session timer)`;
  let principal = "—";
  let scope = "—";
  const permissions: string[] = [];
  let risk: BindingPreview["risk"] = "medium";

  if (provider === "aws") {
    const roleArn = pick("role_arn");
    const externalId = pick("external_id");
    const policy = str(binding.session_policy);

    if (!roleArn) {
      errors.push({ field: "role_arn", message: "Role ARN is required — the platform assumes this role via STS to mint session credentials." });
    } else if (!AWS_ROLE_ARN.test(roleArn)) {
      errors.push({ field: "role_arn", message: "Not a valid IAM role ARN. Expected arn:aws:iam::<12-digit-account>:role/<RoleName>." });
    }
    if (roleArn && /\/(Admin|AdministratorAccess|OrganizationAccountAccessRole)$/i.test(roleArn)) {
      warnings.push({ field: "role_arn", message: "This role name suggests administrator privileges. Prefer a purpose-built lab role." });
    }
    if (!externalId) {
      warnings.push({ field: "external_id", message: "No external ID set. Add one and require it in the role trust policy to prevent confused-deputy access." });
    }
    if (policy) {
      try {
        const parsed = JSON.parse(policy);
        if (!parsed || typeof parsed !== "object" || !("Statement" in parsed)) {
          errors.push({ field: "session_policy", message: "Session policy JSON must be an IAM policy document with a Statement array." });
        } else {
          const text = JSON.stringify(parsed);
          if (/"Action"\s*:\s*"\*"/.test(text) || /"Action"\s*:\s*\[\s*"\*"/.test(text)) {
            warnings.push({ field: "session_policy", message: 'Session policy allows Action "*" — it does not narrow the assumed role at all.' });
          }
          permissions.push("Session policy further restricts the assumed role for this template.");
        }
      } catch {
        errors.push({ field: "session_policy", message: "Session policy is not valid JSON." });
      }
    } else {
      warnings.push({ field: "session_policy", message: "No inline session policy. The learner gets the role's full permission set." });
    }

    principal = roleArn ? `Assumed role ${roleArn}` : "Assumed IAM role (not configured)";
    scope = `AWS account ${roleArn.split(":")[4] || "—"}${opts.region ? ` · region ${opts.region}` : ""}`;
    permissions.unshift("Issues temporary STS credentials (access key, secret, session token) plus a federated console sign-in URL.");
    risk = policy ? "low" : externalId ? "medium" : "high";
  } else if (provider === "azure") {
    const subscription = pick("subscription_id");
    const rg = pick("resource_group");
    const roleDef = pick("role_definition_id");

    if (!subscription) {
      errors.push({ field: "subscription_id", message: "Subscription ID is required to scope the RBAC assignment." });
    } else if (!AZURE_GUID.test(subscription)) {
      errors.push({ field: "subscription_id", message: "Subscription ID must be a GUID." });
    }
    const rawGuid = roleDef.split("/").pop() ?? "";
    const bareGuid = rawGuid.replace(/-/g, "");
    // Accept a GUID pasted without hyphens; the runtime re-hyphenates it before calling Azure.
    const roleGuid = /^[0-9a-f]{32}$/i.test(bareGuid)
      ? `${bareGuid.slice(0, 8)}-${bareGuid.slice(8, 12)}-${bareGuid.slice(12, 16)}-${bareGuid.slice(16, 20)}-${bareGuid.slice(20)}`
      : rawGuid;
    if (roleDef && !AZURE_GUID.test(roleGuid)) {
      errors.push({ field: "role_definition_id", message: "Role definition must be a GUID or a full /providers/Microsoft.Authorization/roleDefinitions/<guid> ID." });
    }
    const roleLabel = roleGuid ? (AZURE_BUILTIN_ROLES[roleGuid.toLowerCase()] ?? `Custom role ${roleGuid}`) : "Reader (default)";
    if (/Owner|Contributor/.test(roleLabel)) {
      warnings.push({ field: "role_definition_id", message: `${roleLabel} is broad. Use Reader or a custom least-privilege role unless learners must create resources.` });
    }
    if (!rg) {
      warnings.push({ field: "resource_group", message: "No resource group set — the assignment applies to the whole subscription." });
    }

    principal = "The learner's Entra ID object (time-boxed RBAC assignment)";
    scope = rg
      ? `/subscriptions/${subscription || "—"}/resourceGroups/${rg}`
      : `/subscriptions/${subscription || "—"} (entire subscription)`;
    permissions.push(`Role: ${roleLabel}`);
    permissions.push("Issues an Azure portal sign-in link; the assignment is deleted when the session ends.");
    risk = rg && !/Owner|Contributor/.test(roleLabel) ? "low" : /Owner/.test(roleLabel) ? "high" : "medium";
  } else if (provider === "gcp") {
    const project = pick("project_id");
    const sa = pick("lab_service_account");
    const role = pick("user_role");

    if (!project) {
      errors.push({ field: "project_id", message: "Project ID is required to scope the grant." });
    } else if (!GCP_PROJECT.test(project)) {
      errors.push({ field: "project_id", message: "Project ID must be 6–30 lowercase letters, digits or hyphens, starting with a letter." });
    }
    if (sa && !GCP_SA.test(sa)) {
      errors.push({ field: "lab_service_account", message: "Service account must look like name@project.iam.gserviceaccount.com." });
    }
    if (role && !role.startsWith("roles/")) {
      errors.push({ field: "user_role", message: 'Learner IAM role must start with "roles/" (e.g. roles/viewer).' });
    }
    if (role && HIGH_RISK_GCP_ROLES.includes(role)) {
      warnings.push({ field: "user_role", message: `${role} is a highly privileged basic role. Prefer a predefined or custom least-privilege role.` });
    }
    if (!sa && !role) {
      // No access method at all: nothing can be minted, so this blocks the learner.
      errors.push({ field: "gcp_access_method", message: GCP_ACCESS_METHOD_MESSAGE });
    }

    principal = sa ? `Impersonated service account ${sa}` : "The learner's Google identity";
    scope = `Project ${project || "—"}`;
    if (sa) permissions.push("Mints a short-lived OAuth access token by impersonating the lab service account.");
    if (role) permissions.push(`Grants ${role} on the project with an IAM expiry condition matching the session end.`);
    permissions.push("Issues a Google Cloud console link for the project.");
    risk = role && !HIGH_RISK_GCP_ROLES.includes(role) ? "low" : role ? "high" : "medium";
  } else {
    errors.push({ field: "provider", message: `Provider "${provider}" does not support session credentials yet.` });
    risk = "high";
  }

  return {
    provider,
    valid: errors.length === 0,
    errors,
    warnings,
    principal,
    scope,
    permissions,
    ttl,
    revocation:
      "Revoked automatically when the timer hits zero, when the learner ends the session, when the lab VM stops, or by the server-side sweeper — whichever happens first.",
    risk,
  };
}

/** Compact description of the binding used, for audit records. */
export function bindingFingerprint(provider: string, binding: Record<string, unknown>): Record<string, unknown> {
  const keys: Record<string, string[]> = {
    aws: ["role_arn", "external_id"],
    azure: ["subscription_id", "resource_group", "role_definition_id"],
    gcp: ["project_id", "lab_service_account", "user_role"],
  };
  const out: Record<string, unknown> = { provider };
  for (const k of keys[provider] ?? []) {
    const v = str(binding[k]);
    if (v) out[k] = k === "external_id" ? "«set»" : v;
  }
  out.has_session_policy = Boolean(str(binding.session_policy));
  return out;
}
