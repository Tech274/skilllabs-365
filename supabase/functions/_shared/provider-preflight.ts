// Resource Provider credential preflight.
//
// Runs *before* anything tries to talk to a cloud API, so a lab connection
// fails with "SkillTrack AWS is missing its Secret Access Key" instead of an
// opaque ProviderConfigError thrown deep inside a runtime adapter.
import { CREDENTIAL_FIELDS, resolveAccount, type ProviderKey } from "./cloud-providers/accounts.ts";

export interface PreflightField {
  key: string;
  label: string;
  required: boolean;
  present: boolean;
  source: "credential" | "config";
}

export interface ProviderPreflight {
  ok: boolean;
  provider: string;
  account_id: string | null;
  account_name: string | null;
  status: string | null;
  fields: PreflightField[];
  missing_fields: string[];
  message: string;
  suggestion: string;
  setting: string;
}

/** Config keys (non-secret) each provider needs before a lab can be launched. */
const CONFIG_FIELDS: Record<string, { key: string; label: string; required: boolean }[]> = {
  aws: [
    { key: "default_region", label: "Default region", required: false },
    { key: "default_role_arn", label: "Default Role ARN", required: false },
  ],
  azure: [
    { key: "subscription_id", label: "Subscription ID", required: true },
    { key: "resource_group", label: "Resource group", required: false },
  ],
  gcp: [
    { key: "project_id", label: "Project ID", required: true },
  ],
};

function present(value: unknown): boolean {
  return value !== null && value !== undefined && String(value).trim().length > 0;
}

/**
 * Resolves the provider account that a template/VM would use and reports every
 * required credential or config field that is missing. Never throws.
 */
export async function preflightProvider(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  admin: any,
  provider: string,
  accountId?: string | null,
): Promise<ProviderPreflight> {
  const key = provider as ProviderKey;
  const base: ProviderPreflight = {
    ok: false,
    provider,
    account_id: accountId ?? null,
    account_name: null,
    status: null,
    fields: [],
    missing_fields: [],
    message: "",
    suggestion: "",
    setting: "Admin → Resource Providers",
  };

  let account: Awaited<ReturnType<typeof resolveAccount>> = null;
  try {
    account = await resolveAccount(admin, key, accountId ?? null);
  } catch (e) {
    return {
      ...base,
      missing_fields: ["provider_account"],
      message: e instanceof Error ? e.message : "Could not resolve a resource provider.",
      suggestion: `Enable or select an active ${provider.toUpperCase()} account under Admin → Resource Providers.`,
    };
  }

  if (!account) {
    return {
      ...base,
      missing_fields: ["provider_account"],
      message: `No active ${provider.toUpperCase()} resource provider is registered.`,
      suggestion: `Add a ${provider.toUpperCase()} account under Admin → Resource Providers and mark it as default.`,
    };
  }

  const creds = (account.credentials ?? {}) as Record<string, unknown>;
  const config = (account.config ?? {}) as Record<string, unknown>;

  const fields: PreflightField[] = [
    ...(CREDENTIAL_FIELDS[provider] ?? []).map((f) => ({
      key: f.key, label: f.label, required: f.required,
      present: present(creds[f.key]), source: "credential" as const,
    })),
    ...(CONFIG_FIELDS[provider] ?? []).map((f) => ({
      key: f.key, label: f.label, required: f.required,
      present: present(config[f.key]), source: "config" as const,
    })),
  ];

  const missing = fields.filter((f) => f.required && !f.present);
  const disabled = account.status !== "active";

  if (disabled) {
    return {
      ...base,
      account_id: account.id,
      account_name: account.display_name,
      status: account.status,
      fields,
      missing_fields: ["status", ...missing.map((f) => f.key)],
      message: `Resource provider "${account.display_name}" is disabled.`,
      suggestion: "Re-enable it under Admin → Resource Providers, then retry the connection.",
    };
  }

  if (missing.length > 0) {
    return {
      ...base,
      account_id: account.id,
      account_name: account.display_name,
      status: account.status,
      fields,
      missing_fields: missing.map((f) => f.key),
      message:
        `Resource provider "${account.display_name}" is missing ${missing.length} required `
        + `${provider.toUpperCase()} field${missing.length === 1 ? "" : "s"}: ${missing.map((f) => f.label).join(", ")}.`,
      suggestion:
        `Open Admin → Resource Providers → "${account.display_name}" and fill in `
        + `${missing.map((f) => f.label).join(", ")}, then run Validate credentials.`,
    };
  }

  return {
    ...base,
    ok: true,
    account_id: account.id,
    account_name: account.display_name,
    status: account.status,
    fields,
    message: `Resource provider "${account.display_name}" has all required ${provider.toUpperCase()} fields.`,
    suggestion: "",
  };
}
