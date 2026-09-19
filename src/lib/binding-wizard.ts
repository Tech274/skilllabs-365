/**
 * Per-cloud admin binding wizard definitions.
 *
 * Each provider gets the same three-step shape:
 *   1. identifiers  — the fields the orchestrator needs
 *   2. policy       — the exact JSON the administrator must apply in the cloud
 *   3. validate     — server-side least-privilege preview + report
 */

export type WizardProvider = "aws" | "azure" | "gcp";

export interface WizardField {
  key: string;
  label: string;
  placeholder?: string;
  hint?: string;
  required?: boolean;
  multiline?: boolean;
}

export interface WizardDefinition {
  title: string;
  intro: string;
  fields: WizardField[];
  /** Label for the copyable JSON document on step 2. */
  policyLabel: string;
  policyHelp: string;
  /** Common failure this policy fixes — shown as a warning callout. */
  policyWarning: string;
  /** Builds the exact JSON document that will be applied in the cloud. */
  policy: (b: Record<string, string>, ctx?: WizardContext) => string;
  /** Plain-language conditions embedded in the policy (shown in the report). */
  conditions: (b: Record<string, string>) => string[];
}

/** Live platform identity substituted into the generated policy documents. */
export interface WizardContext {
  /** GCP: client_email of the governing service account (the impersonator). */
  platformServiceAccount?: string | null;
  /** AWS: account id of the platform credentials. */
  platformAccountId?: string | null;
}

const AZURE_READER = "acdd72a7-3385-48ef-bd42-f606fba81ae7";

export const BINDING_WIZARDS: Record<WizardProvider, WizardDefinition> = {
  aws: {
    title: "AWS access binding setup",
    intro:
      "The platform assumes a role in your AWS account via STS and hands the learner temporary credentials plus a federated console link. Point it at a purpose-built lab role — never an administrator role.",
    fields: [
      {
        key: "role_arn",
        label: "Role ARN",
        placeholder: "arn:aws:iam::123456789012:role/SkilltrackLabRole",
        hint: "Must exist in the AWS account linked to this template's resource provider.",
        required: true,
      },
      { key: "external_id", label: "External ID (recommended)", placeholder: "skilltrack-lab-2026" },
      {
        key: "session_policy",
        label: "Inline session policy JSON (optional)",
        placeholder: '{"Version":"2012-10-17","Statement":[...]}',
        hint: "Further restricts the assumed role for this template.",
        multiline: true,
      },
    ],
    policyLabel: "Trust policy",
    policyHelp:
      "Attach this trust policy to the lab role in AWS IAM so the platform is allowed to assume it. Replace the placeholder with the AWS account ID of the resource provider credentials configured under Admin → Resource Providers.",
    policyWarning:
      "A missing or mismatched trust policy is what causes “STS AssumeRole failed (403): … is not authorized to perform: sts:AssumeRole”. Fix it here before learners try again.",
    policy: (b, ctx) =>
      JSON.stringify(
        {
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Principal: { AWS: `arn:aws:iam::${ctx?.platformAccountId || "<PLATFORM_ACCOUNT_ID>"}:root` },
              Action: "sts:AssumeRole",
              ...(b.external_id ? { Condition: { StringEquals: { "sts:ExternalId": b.external_id } } } : {}),
            },
          ],
        },
        null,
        2,
      ),
    conditions: (b) => [
      "Principal: the SkillHub Labs platform AWS account (root principal of the linked resource provider).",
      "Action: sts:AssumeRole only — no other API is trusted.",
      b.external_id
        ? `Condition sts:ExternalId equals "${b.external_id}" (confused-deputy protection).`
        : "No sts:ExternalId condition — anyone able to name the role ARN from the platform account can assume it.",
      b.session_policy
        ? "An inline session policy narrows the assumed role for this template."
        : "No inline session policy — the learner receives the role's full permission set.",
    ],
  },

  azure: {
    title: "Azure access binding setup",
    intro:
      "The platform creates a time-boxed RBAC role assignment on the learner's Entra ID object and hands back an Azure portal link. Scope it to a single resource group and a least-privilege role wherever possible.",
    fields: [
      {
        key: "subscription_id",
        label: "Subscription ID",
        placeholder: "00000000-0000-0000-0000-000000000000",
        hint: "The subscription the role assignment is created in. Must be a GUID.",
        required: true,
      },
      {
        key: "resource_group",
        label: "Resource group (recommended)",
        placeholder: "rg-skilltrack-labs",
        hint: "Narrows the assignment from the whole subscription to one resource group.",
      },
      {
        key: "role_definition_id",
        label: "Role definition ID (optional)",
        placeholder: `${AZURE_READER} (Reader)`,
        hint: "GUID or full /providers/Microsoft.Authorization/roleDefinitions/<guid>. Defaults to Reader.",
      },
    ],
    policyLabel: "Role assignment payload",
    policyHelp:
      "This is the exact ARM role assignment the platform will create for each learner. The service principal under Admin → Resource Providers needs User Access Administrator (or Owner) on this scope to be allowed to create it.",
    policyWarning:
      "A service principal without RBAC write permission causes “AuthorizationFailed: does not have authorization to perform action Microsoft.Authorization/roleAssignments/write”. Grant it on the scope below.",
    policy: (b) => {
      const scope = b.resource_group
        ? `/subscriptions/${b.subscription_id || "<SUBSCRIPTION_ID>"}/resourceGroups/${b.resource_group}`
        : `/subscriptions/${b.subscription_id || "<SUBSCRIPTION_ID>"}`;
      const roleGuid = (b.role_definition_id || AZURE_READER).split("/").pop();
      return JSON.stringify(
        {
          scope,
          properties: {
            roleDefinitionId: `${scope}/providers/Microsoft.Authorization/roleDefinitions/${roleGuid}`,
            principalId: "<LEARNER_ENTRA_OBJECT_ID>",
            principalType: "User",
            condition: "@Resource[Microsoft.Authorization/roleAssignments] session-bound; deleted at session end",
          },
        },
        null,
        2,
      );
    },
    conditions: (b) => [
      b.resource_group
        ? `Scope limited to resource group "${b.resource_group}".`
        : "Scope covers the entire subscription — narrow it with a resource group if you can.",
      `Role: ${b.role_definition_id ? b.role_definition_id.split("/").pop() : "Reader (default)"}.`,
      "Principal: the learner's own Entra ID user object, never a shared account.",
      "The assignment is deleted when the session ends, expires, or is revoked.",
    ],
  },

  gcp: {
    title: "GCP access binding setup",
    intro:
      "The platform impersonates a lab service account to mint a short-lived OAuth token, and can grant the learner an IAM role with an expiry condition. Keep the lab service account narrowly scoped.",
    fields: [
      {
        key: "project_id",
        label: "Project ID",
        placeholder: "skilltrack-labs-prod",
        hint: "6–30 lowercase letters, digits or hyphens.",
        required: true,
      },
      {
        key: "lab_service_account",
        label: "Lab service account (required unless a learner IAM role is set)",
        placeholder: "lab-runner@project.iam.gserviceaccount.com",
        hint: "Impersonated to mint a short-lived access token for the learner.",
      },
      {
        key: "user_role",
        label: "Learner IAM role (required unless a lab service account is set)",
        placeholder: "roles/viewer",
        hint: "Granted to the learner's Google identity with an expiry condition.",
      },
    ],
    policyLabel: "IAM policy binding",
    policyHelp:
      "Apply this binding in your Google Cloud project so the platform's service account may impersonate the lab service account, and so the learner grant carries a session expiry condition.",
    policyWarning:
      "Missing roles/iam.serviceAccountTokenCreator causes “PERMISSION_DENIED: The caller does not have permission to impersonate”. Grant it on the lab service account below.",
    policy: (b, ctx) =>
      JSON.stringify(
        {
          project: b.project_id || "<PROJECT_ID>",
          bindings: [
            {
              role: "roles/iam.serviceAccountTokenCreator",
              members: [`serviceAccount:${ctx?.platformServiceAccount || "<PLATFORM_SERVICE_ACCOUNT>"}`],
              resource: `projects/${b.project_id || "<PROJECT_ID>"}/serviceAccounts/${b.lab_service_account || "<LAB_SERVICE_ACCOUNT>"}`,
            },
            ...(b.user_role
              ? [
                  {
                    role: b.user_role,
                    members: ["user:<LEARNER_EMAIL>"],
                    condition: {
                      title: "skilltrack-session-expiry",
                      expression: 'request.time < timestamp("<SESSION_END_RFC3339>")',
                    },
                  },
                ]
              : []),
          ],
        },
        null,
        2,
      ),
    conditions: (b) => [
      `Impersonation limited to ${b.lab_service_account || "the lab service account"} via roles/iam.serviceAccountTokenCreator.`,
      b.user_role
        ? `Learner grant ${b.user_role} carries an IAM expiry condition matching the session end.`
        : "No learner IAM role — the session issues a console link and (if configured) an impersonated token only.",
      `Scope: project ${b.project_id || "—"} only.`,
      "Tokens are short-lived and are not renewable after the session timer ends.",
    ],
  },
};

export function wizardFor(provider: string): WizardDefinition | null {
  return BINDING_WIZARDS[provider as WizardProvider] ?? null;
}

/** Required binding fields still empty for this provider. */
export function missingRequiredFields(provider: string, binding: Record<string, string>) {
  const def = wizardFor(provider);
  if (!def) return [];
  return def.fields.filter((f) => f.required && !(binding[f.key] ?? "").trim());
}

export interface BindingArtifact {
  id: string;
  label: string;
  filename: string;
  content: string;
  mime: string;
  /** What the administrator does with this file. */
  description: string;
}

/**
 * The concrete JSON documents an administrator applies in the cloud console
 * for the current binding. Downloadable one-click from the validation report
 * before the template is saved.
 */
export function bindingArtifacts(provider: string, binding: Record<string, string>, ctx?: WizardContext): BindingArtifact[] {
  const def = wizardFor(provider);
  if (!def) return [];
  const stamp = new Date().toISOString().slice(0, 10);
  const out: BindingArtifact[] = [
    {
      id: `${provider}-policy`,
      label: def.policyLabel,
      filename: `${provider}-${def.policyLabel.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${stamp}.json`,
      content: def.policy(binding, ctx),
      mime: "application/json",
      description: def.policyHelp,
    },
  ];
  if (provider === "aws" && (binding.session_policy ?? "").trim()) {
    out.push({
      id: "aws-session-policy",
      label: "Session policy",
      filename: `aws-session-policy-${stamp}.json`,
      content: binding.session_policy.trim(),
      mime: "application/json",
      description: "Inline policy passed to STS AssumeRole to narrow the assumed role for this template.",
    });
  }
  return out;
}

/** Trigger a browser download for a generated artifact. */
export function downloadArtifact(artifact: BindingArtifact) {
  const url = URL.createObjectURL(new Blob([artifact.content], { type: artifact.mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = artifact.filename;
  a.click();
  URL.revokeObjectURL(url);
}
