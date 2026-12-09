// GCP provider adapter.
// The platform acts as the orchestrator: it uses a governing service account to
//   1) mint a short-lived OAuth access token by impersonating a lab service account, and
//   2) (optionally) grant the learner's Google identity a time-boxed IAM role on the project
//      using an IAM condition that expires exactly when the session does.
//
// Resource Provider credentials: { service_account_json }
// Account config / template provider_config:
//   { project_id, lab_service_account?, scopes?, user_role?, console_path? }

interface CreateCtx {
  userId: string;
  userEmail?: string | null;
  templateConfig: Record<string, unknown>;
  region: string | null;
  durationMinutes: number;
  credentials?: Record<string, string> | null;
  accountConfig?: Record<string, unknown> | null;
}

interface Result {
  federated_url: string;
  provider_session_ref: string | null;
  scope: Record<string, unknown>;
}

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  project_id?: string;
  token_uri?: string;
}

const DEFAULT_SCOPES = ["https://www.googleapis.com/auth/cloud-platform"];

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToPkcs8(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function parseServiceAccount(credentials?: Record<string, string> | null): ServiceAccountKey {
  const raw = credentials?.service_account_json;
  if (!raw) {
    throw new Error("GCP resource provider not configured: add a GCP account with a Service Account JSON under Admin → Resource Providers.");
  }
  let json: ServiceAccountKey;
  try {
    json = typeof raw === "string" ? JSON.parse(raw) : (raw as unknown as ServiceAccountKey);
  } catch {
    throw new Error("GCP Service Account JSON is not valid JSON. Paste the full key file contents.");
  }
  if (!json.client_email || !json.private_key) {
    throw new Error("GCP Service Account JSON is missing client_email or private_key.");
  }
  json.private_key = json.private_key.replace(/\\n/g, "\n");
  return json;
}

/** Sign a JWT assertion with the service account key and exchange it for an access token. */
export async function getServiceAccountToken(
  sa: ServiceAccountKey,
  scopes: string[] = DEFAULT_SCOPES,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = sa.token_uri || "https://oauth2.googleapis.com/token";
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64url(new TextEncoder().encode(JSON.stringify({
    iss: sa.client_email,
    scope: scopes.join(" "),
    aud: tokenUri,
    iat: now,
    exp: now + 3600,
  })));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8(sa.private_key) as BufferSource,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(`${header}.${claims}`) as BufferSource,
  );
  const assertion = `${header}.${claims}.${b64url(new Uint8Array(sigBuf))}`;

  const resp = await fetch(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`GCP token exchange failed (${resp.status}): ${text.slice(0, 300)}`);
  const json = JSON.parse(text);
  if (!json.access_token) throw new Error("GCP token response missing access_token");
  return json.access_token as string;
}

/** Impersonate a lab service account to obtain a short-lived, scoped access token. */
async function generateImpersonatedToken(
  govToken: string,
  labServiceAccount: string,
  scopes: string[],
  lifetimeSeconds: number,
): Promise<{ accessToken: string; expireTime: string }> {
  const url = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(labServiceAccount)}:generateAccessToken`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${govToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      scope: scopes,
      // IAM caps impersonated tokens at 1 hour unless the org policy extends it.
      lifetime: `${Math.min(Math.max(lifetimeSeconds, 900), 3600)}s`,
    }),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(
      `GCP impersonation of ${labServiceAccount} failed (${resp.status}): ${text.slice(0, 300)}. ` +
      `Grant the governing service account the "Service Account Token Creator" role on it.`,
    );
  }
  const json = JSON.parse(text);
  return { accessToken: json.accessToken as string, expireTime: json.expireTime as string };
}

function conditionTitle(sessionKey: string): string {
  return `skillhub-lab-${sessionKey}`;
}

/** Add a time-boxed project IAM binding for the learner's Google identity. */
async function grantTimeBoxedUserRole(
  govToken: string,
  projectId: string,
  role: string,
  userEmail: string,
  endIso: string,
  sessionKey: string,
): Promise<void> {
  const base = `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`;
  const getRes = await fetch(`${base}:getIamPolicy`, {
    method: "POST",
    headers: { authorization: `Bearer ${govToken}`, "content-type": "application/json" },
    body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }),
  });
  const getTxt = await getRes.text();
  if (!getRes.ok) throw new Error(`GCP getIamPolicy failed (${getRes.status}): ${getTxt.slice(0, 300)}`);
  const policy = JSON.parse(getTxt);
  policy.version = 3;
  policy.bindings = policy.bindings || [];
  policy.bindings.push({
    role,
    members: [`user:${userEmail}`],
    condition: {
      title: conditionTitle(sessionKey),
      description: "Temporary lab access granted by SkillHub365",
      expression: `request.time < timestamp("${endIso}")`,
    },
  });

  const setRes = await fetch(`${base}:setIamPolicy`, {
    method: "POST",
    headers: { authorization: `Bearer ${govToken}`, "content-type": "application/json" },
    body: JSON.stringify({ policy }),
  });
  const setTxt = await setRes.text();
  if (!setRes.ok) throw new Error(`GCP setIamPolicy failed (${setRes.status}): ${setTxt.slice(0, 300)}`);
}

/** Remove any binding previously created for this session key. */
async function revokeTimeBoxedUserRole(govToken: string, projectId: string, sessionKey: string): Promise<void> {
  const base = `https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`;
  const getRes = await fetch(`${base}:getIamPolicy`, {
    method: "POST",
    headers: { authorization: `Bearer ${govToken}`, "content-type": "application/json" },
    body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }),
  });
  if (!getRes.ok) return;
  const policy = await getRes.json();
  const title = conditionTitle(sessionKey);
  const before = (policy.bindings || []).length;
  policy.bindings = (policy.bindings || []).filter((b: any) => b?.condition?.title !== title);
  if (policy.bindings.length === before) return;
  policy.version = 3;
  await fetch(`${base}:setIamPolicy`, {
    method: "POST",
    headers: { authorization: `Bearer ${govToken}`, "content-type": "application/json" },
    body: JSON.stringify({ policy }),
  });
}

function resolveProjectId(cfg: Record<string, unknown>, acct: Record<string, unknown>, sa: ServiceAccountKey): string {
  const pid = (cfg.project_id as string | undefined) || (acct.project_id as string | undefined) || sa.project_id;
  if (!pid) throw new Error("GCP not configured: set a project_id on the template provider config or on the GCP resource provider account.");
  return pid;
}

export async function createSession(ctx: CreateCtx): Promise<Result> {
  const cfg = ctx.templateConfig || {};
  const acct = (ctx.accountConfig || {}) as Record<string, unknown>;
  const sa = parseServiceAccount(ctx.credentials);
  const projectId = resolveProjectId(cfg, acct, sa);
  const scopes = ((cfg.scopes as string[] | undefined) || (acct.scopes as string[] | undefined) || DEFAULT_SCOPES);
  const labSa = (cfg.lab_service_account as string | undefined) || (acct.lab_service_account as string | undefined) || null;
  const userRole = (cfg.user_role as string | undefined) || (acct.user_role as string | undefined) || null;
  const endIso = new Date(Date.now() + ctx.durationMinutes * 60_000).toISOString();
  const sessionKey = `${ctx.userId.slice(0, 8)}-${Date.now().toString(36)}`;

  const govToken = await getServiceAccountToken(sa, DEFAULT_SCOPES);

  let accessToken: string | null = null;
  let tokenExpiry: string | null = null;
  if (labSa) {
    const impersonated = await generateImpersonatedToken(govToken, labSa, scopes, ctx.durationMinutes * 60);
    accessToken = impersonated.accessToken;
    tokenExpiry = impersonated.expireTime;
  }

  let grantedRole: string | null = null;
  if (userRole) {
    if (!ctx.userEmail) {
      throw new Error("This user is missing gcp_principal_email on their profile. An admin must set it before granting GCP IAM role access.");
    }
    await grantTimeBoxedUserRole(govToken, projectId, userRole, ctx.userEmail, endIso, sessionKey);
    grantedRole = userRole;
  }

  if (!labSa && !userRole) {
    throw new Error(
      "GCP template is incomplete: set lab_service_account (for a short-lived access token) and/or user_role " +
      "(for time-boxed console access) on the template provider config or the GCP resource provider account.",
    );
  }

  const consolePath = (cfg.console_path as string | undefined) || "/home/dashboard";
  const federated_url = `https://console.cloud.google.com${consolePath}?project=${encodeURIComponent(projectId)}`;

  return {
    federated_url,
    provider_session_ref: JSON.stringify({ project_id: projectId, session_key: sessionKey, granted_role: grantedRole }),
    scope: {
      project_id: projectId,
      region: ctx.region || (acct.default_region as string | undefined) || null,
      lab_service_account: labSa,
      granted_role: grantedRole,
      granted_to: grantedRole ? ctx.userEmail : null,
      expires_at: tokenExpiry || endIso,
      ...(accessToken
        ? {
            access_token: accessToken,
            cli_hint: `gcloud config set project ${projectId} && gcloud auth activate-access-token --access-token-file=<token file>`,
          }
        : {}),
    },
  };
}

export async function refreshSession(ctx: CreateCtx): Promise<Result> {
  return createSession(ctx);
}

export async function revokeSession(ref: string | null, credentials?: Record<string, string> | null): Promise<void> {
  if (!ref) return;
  try {
    const parsed = JSON.parse(ref) as { project_id?: string; session_key?: string; granted_role?: string | null };
    if (!parsed.project_id || !parsed.session_key || !parsed.granted_role) return;
    const sa = parseServiceAccount(credentials);
    const govToken = await getServiceAccountToken(sa, DEFAULT_SCOPES);
    await revokeTimeBoxedUserRole(govToken, parsed.project_id, parsed.session_key);
  } catch (e) {
    console.warn("gcp revoke failed:", e);
  }
}

// ---------------------------------------------------------------------------
// Admin-facing impersonation diagnostics
// ---------------------------------------------------------------------------

export interface PlatformIdentity {
  client_email: string;
  project_id: string | null;
}

/** The governing ("platform") service account identity taken from the stored key. */
export function platformIdentity(credentials?: Record<string, string> | null): PlatformIdentity {
  const sa = parseServiceAccount(credentials);
  return { client_email: sa.client_email, project_id: sa.project_id ?? null };
}

// --- resilient IAM fetch -----------------------------------------------------

export interface RetryMeta {
  /** How many HTTP attempts were made against Google IAM. */
  attempts: number;
  /** True when Google returned 429 at least once. */
  rate_limited: boolean;
  /** Seconds Google asked us to wait, when it said so. */
  retry_after_seconds: number | null;
}

export function newRetryMeta(): RetryMeta {
  return { attempts: 0, rate_limited: false, retry_after_seconds: null };
}

/** Human-readable explanation for an IAM failure, tuned for admins. */
export function describeIamFailure(status: number, body: string, meta: RetryMeta): string {
  const detail = body.slice(0, 240);
  if (status === 429) {
    return `Google IAM rate-limited this check (429) after ${meta.attempts} attempt(s)`
      + (meta.retry_after_seconds ? `; retry in about ${meta.retry_after_seconds}s.` : "; wait a minute and retry.")
      + ` ${detail}`;
  }
  if (status >= 500) {
    return `Google IAM is temporarily unavailable (${status}) after ${meta.attempts} attempt(s). This is transient — retry shortly. ${detail}`;
  }
  if (status === 403) {
    return `Google denied the request (403). The platform service account lacks permission on this resource. ${detail}`;
  }
  if (status === 404) return `Resource not found (404). ${detail}`;
  return `Google IAM call failed (${status}): ${detail}`;
}

/**
 * Fetch against Google IAM with exponential backoff on 429 / 5xx, honouring
 * Retry-After. Records what happened in `meta` so the UI can explain it.
 */
export async function iamFetch(
  url: string,
  init: RequestInit,
  meta: RetryMeta,
  maxAttempts = 4,
): Promise<{ ok: boolean; status: number; text: string }> {
  let last = { ok: false, status: 0, text: "" };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    meta.attempts = attempt;
    let status = 0;
    let text = "";
    try {
      const resp = await fetch(url, init);
      status = resp.status;
      text = await resp.text();
      if (resp.ok) return { ok: true, status, text };
      if (status === 429) {
        meta.rate_limited = true;
        const ra = Number(resp.headers.get("retry-after"));
        if (Number.isFinite(ra) && ra > 0) meta.retry_after_seconds = ra;
      }
      if (status !== 429 && status < 500) return { ok: false, status, text };
    } catch (e) {
      text = e instanceof Error ? e.message : String(e);
      status = 0;
    }
    last = { ok: false, status, text };
    if (attempt === maxAttempts) break;
    const waitMs = meta.retry_after_seconds
      ? meta.retry_after_seconds * 1000
      : Math.min(500 * 2 ** (attempt - 1), 4000) + Math.random() * 250;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return last;
}

export interface ImpersonationCheck {
  ok: boolean;
  platform_service_account: string;
  lab_service_account: string;
  /** roles/iam.serviceAccountTokenCreator permissions actually held. */
  granted_permissions: string[];
  missing_permissions: string[];
  service_account?: {
    display_name?: string | null;
    unique_id?: string | null;
    disabled?: boolean | null;
    project_id?: string | null;
  };
  message: string;
  remediation?: string;
  /** Rate-limit / retry telemetry for this check. */
  retry?: RetryMeta;
}

const TOKEN_CREATOR_PERMISSIONS = [
  "iam.serviceAccounts.getAccessToken",
  "iam.serviceAccounts.implicitDelegation",
  "iam.serviceAccounts.signBlob",
];

function grantHint(platform: string, labSa: string, projectId?: string | null): string {
  return (
    `gcloud iam service-accounts add-iam-policy-binding ${labSa}` +
    (projectId ? ` \\\n  --project=${projectId}` : "") +
    ` \\\n  --member="serviceAccount:${platform}"` +
    ` \\\n  --role="roles/iam.serviceAccountTokenCreator"`
  );
}

/**
 * Verify that the platform service account actually holds
 * roles/iam.serviceAccountTokenCreator on the lab service account, *before*
 * impersonation is enabled in the admin UI. Read-only: uses testIamPermissions.
 */
export async function verifyImpersonationBinding(
  credentials: Record<string, string> | null | undefined,
  labServiceAccount: string,
  projectHint?: string | null,
): Promise<ImpersonationCheck> {
  const sa = parseServiceAccount(credentials);
  const labSa = labServiceAccount.trim();
  const base: ImpersonationCheck = {
    ok: false,
    platform_service_account: sa.client_email,
    lab_service_account: labSa,
    granted_permissions: [],
    missing_permissions: TOKEN_CREATOR_PERMISSIONS,
    message: "",
  };
  if (!labSa) {
    return { ...base, message: "No lab service account configured — nothing to impersonate." };
  }
  const meta = newRetryMeta();
  const token = await getServiceAccountToken(sa, DEFAULT_SCOPES);
  const resource = `projects/-/serviceAccounts/${encodeURIComponent(labSa)}`;

  // 1. Does the platform SA have the token-creator permissions on the lab SA?
  const permRes = await iamFetch(`https://iam.googleapis.com/v1/${resource}:testIamPermissions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ permissions: TOKEN_CREATOR_PERMISSIONS }),
  }, meta);
  const permTxt = permRes.text;
  if (!permRes.ok) {
    return {
      ...base,
      retry: meta,
      message: permRes.status === 404
        ? `Lab service account ${labSa} was not found (or the platform service account cannot see it).`
        : describeIamFailure(permRes.status, permTxt, meta),
      remediation: grantHint(sa.client_email, labSa, projectHint ?? sa.project_id),
    };
  }
  const granted: string[] = JSON.parse(permTxt || "{}").permissions ?? [];
  const missing = TOKEN_CREATOR_PERMISSIONS.filter((p) => !granted.includes(p));

  // 2. Fetch descriptive details for the report (best effort).
  let details: ImpersonationCheck["service_account"];
  try {
    const saRes = await fetch(`https://iam.googleapis.com/v1/${resource}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (saRes.ok) {
      const j = await saRes.json();
      details = {
        display_name: j.displayName ?? null,
        unique_id: j.uniqueId ?? null,
        disabled: j.disabled ?? false,
        project_id: j.projectId ?? null,
      };
    }
  } catch { /* non-fatal */ }

  const hasTokenCreation = granted.includes("iam.serviceAccounts.getAccessToken");
  return {
    ok: hasTokenCreation && !details?.disabled,
    platform_service_account: sa.client_email,
    lab_service_account: labSa,
    granted_permissions: granted,
    missing_permissions: missing,
    service_account: details,
    retry: meta,
    message: details?.disabled
      ? `${labSa} exists but is disabled — enable it before using impersonation.`
      : hasTokenCreation
      ? `${sa.client_email} can impersonate ${labSa}.`
      : `${sa.client_email} is missing roles/iam.serviceAccountTokenCreator on ${labSa}.`,
    remediation: hasTokenCreation && !details?.disabled
      ? undefined
      : grantHint(sa.client_email, labSa, projectHint ?? details?.project_id ?? sa.project_id),
  };
}

export interface ImpersonationTestResult extends ImpersonationCheck {
  token_minted: boolean;
  token_expires_at?: string | null;
  /** Seconds left on the minted token at the moment it was reported. */
  token_expires_in_seconds?: number | null;
  /** Unique correlation id for this single-use test token. */
  test_id: string;
  /** "revoked" | "revoke_failed" | "not_attempted" — best-effort cleanup state. */
  token_revocation: "revoked" | "revoke_failed" | "not_attempted";
  scopes: string[];
  duration_ms: number;
}

/** Shortest lifetime Google accepts for an impersonated token. */
const TEST_TOKEN_LIFETIME_SECONDS = 900;

/** Best-effort immediate revocation of a freshly minted test token. */
async function revokeAccessToken(token: string): Promise<boolean> {
  try {
    const resp = await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

/**
 * Live impersonation test: mints a unique, short-lived access token for the lab
 * service account, immediately revokes it and reports the exact expiry plus the
 * revocation outcome. The token itself never reaches the browser.
 */
export async function testImpersonation(
  credentials: Record<string, string> | null | undefined,
  labServiceAccount: string,
  scopes: string[] = DEFAULT_SCOPES,
  projectHint?: string | null,
): Promise<ImpersonationTestResult> {
  const started = Date.now();
  const testId = crypto.randomUUID();
  const check = await verifyImpersonationBinding(credentials, labServiceAccount, projectHint);
  const sa = parseServiceAccount(credentials);
  const labSa = labServiceAccount.trim();
  const shell = { test_id: testId, token_revocation: "not_attempted" as const, scopes, duration_ms: 0 };
  if (!labSa) {
    return { ...check, ...shell, token_minted: false, duration_ms: Date.now() - started };
  }
  const meta = check.retry ?? newRetryMeta();
  try {
    const govToken = await getServiceAccountToken(sa, DEFAULT_SCOPES);
    const url = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(labSa)}:generateAccessToken`;
    const res = await iamFetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${govToken}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: scopes, lifetime: `${TEST_TOKEN_LIFETIME_SECONDS}s` }),
    }, meta);
    if (!res.ok) {
      return {
        ...check,
        ...shell,
        ok: false,
        token_minted: false,
        retry: meta,
        duration_ms: Date.now() - started,
        message: describeIamFailure(res.status, res.text, meta),
        remediation: check.remediation ?? grantHint(sa.client_email, labSa, projectHint ?? sa.project_id),
      };
    }
    const json = JSON.parse(res.text || "{}");
    const expireTime: string | null = json.expireTime ?? null;
    const expiresIn = expireTime ? Math.round((Date.parse(expireTime) - Date.now()) / 1000) : null;
    const revoked = json.accessToken ? await revokeAccessToken(json.accessToken as string) : false;
    return {
      ...check,
      ...shell,
      ok: true,
      token_minted: true,
      token_expires_at: expireTime,
      token_expires_in_seconds: expiresIn,
      token_revocation: revoked ? "revoked" : "revoke_failed",
      retry: meta,
      duration_ms: Date.now() - started,
      message: `Impersonation succeeded: minted a unique ${TEST_TOKEN_LIFETIME_SECONDS}s token for ${labSa}`
        + (expireTime ? ` (expires ${expireTime}` + (expiresIn != null ? `, in ${expiresIn}s)` : ")") : "")
        + (revoked ? " and revoked it immediately." : "; automatic revocation did not confirm, the token expires on its own."),
      remediation: undefined,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      ...check,
      ...shell,
      ok: false,
      token_minted: false,
      retry: meta,
      duration_ms: Date.now() - started,
      message: msg.slice(0, 400),
      remediation: check.remediation ?? grantHint(sa.client_email, labSa, projectHint ?? sa.project_id),
    };
  }
}

// ---------------------------------------------------------------------------
// Bulk verification across environments
// ---------------------------------------------------------------------------

export interface BulkTarget {
  /** Friendly label, e.g. the environment or template name. */
  label?: string | null;
  lab_service_account: string;
  project_id?: string | null;
}

export interface BulkVerifyRow extends ImpersonationCheck {
  label: string;
  project_id: string | null;
}

export interface BulkVerifyReport {
  rows: BulkVerifyRow[];
  passed: number;
  failed: number;
  rate_limited: boolean;
  checked_at: string;
}

/** Verify token-creator bindings for many lab service accounts at once. */
export async function bulkVerifyImpersonation(
  credentials: Record<string, string> | null | undefined,
  targets: BulkTarget[],
): Promise<BulkVerifyReport> {
  const rows: BulkVerifyRow[] = [];
  for (const t of targets) {
    const labSa = (t.lab_service_account ?? "").trim();
    try {
      const check = await verifyImpersonationBinding(credentials, labSa, t.project_id ?? null);
      rows.push({ ...check, label: t.label?.trim() || labSa, project_id: t.project_id ?? check.service_account?.project_id ?? null });
    } catch (e) {
      rows.push({
        ok: false,
        platform_service_account: "",
        lab_service_account: labSa,
        granted_permissions: [],
        missing_permissions: TOKEN_CREATOR_PERMISSIONS,
        message: e instanceof Error ? e.message : String(e),
        label: t.label?.trim() || labSa,
        project_id: t.project_id ?? null,
      });
    }
  }
  return {
    rows,
    passed: rows.filter((r) => r.ok).length,
    failed: rows.filter((r) => !r.ok).length,
    rate_limited: rows.some((r) => r.retry?.rate_limited),
    checked_at: new Date().toISOString(),
  };
}
