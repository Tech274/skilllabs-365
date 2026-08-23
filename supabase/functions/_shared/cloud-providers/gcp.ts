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
