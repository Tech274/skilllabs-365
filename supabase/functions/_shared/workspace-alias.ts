// Automated mailbox / alias provisioning for workspace trial identities.
//
// Two providers are supported and picked automatically from configured secrets:
//   * Microsoft 365 (Graph)  — adds the alias as a proxyAddress on a shared mailbox.
//   * AWS SES                — verifies the alias as a sending/receiving identity.
// When neither is configured we record "skipped" so the audit trail is honest
// instead of silently pretending the mailbox exists.

export type AliasProvisionStatus = "provisioned" | "failed" | "skipped";

export interface AliasProvisionResult {
  status: AliasProvisionStatus;
  provider: string | null;
  detail: string | null;
}

const enc = new TextEncoder();

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

async function sha256Hex(data: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(data));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sesVerifyIdentity(email: string): Promise<AliasProvisionResult> {
  const accessKeyId = Deno.env.get("AWS_SES_ACCESS_KEY_ID")!;
  const secretAccessKey = Deno.env.get("AWS_SES_SECRET_ACCESS_KEY")!;
  const region = Deno.env.get("AWS_SES_REGION") ?? "us-east-1";
  const host = `email.${region}.amazonaws.com`;
  const body = new URLSearchParams({
    Action: "VerifyEmailIdentity",
    Version: "2010-12-01",
    EmailAddress: email,
  }).toString();

  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded; charset=utf-8",
    host,
    "x-amz-date": amzDate,
  };
  const keys = Object.keys(headers).sort();
  const canonicalHeaders = keys.map((k) => `${k}:${headers[k].trim()}\n`).join("");
  const signedHeaders = keys.join(";");
  const canonical = ["POST", "/", "", canonicalHeaders, signedHeaders, await sha256Hex(body)].join("\n");
  const scope = `${dateStamp}/${region}/ses/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonical)].join("\n");

  let key = enc.encode(`AWS4${secretAccessKey}`);
  for (const part of [dateStamp, region, "ses", "aws4_request"]) key = await hmac(key, part);
  const signature = [...await hmac(key, toSign)].map((b) => b.toString(16).padStart(2, "0")).join("");

  const res = await fetch(`https://${host}/`, {
    method: "POST",
    headers: {
      ...headers,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body,
  });
  if (!res.ok) {
    return { status: "failed", provider: "aws_ses", detail: `[${res.status}] ${(await res.text()).slice(0, 300)}` };
  }
  return { status: "provisioned", provider: "aws_ses", detail: "SES identity verification requested" };
}

async function graphAddAlias(email: string): Promise<AliasProvisionResult> {
  const tenant = Deno.env.get("MS_GRAPH_TENANT_ID")!;
  const clientId = Deno.env.get("MS_GRAPH_CLIENT_ID")!;
  const clientSecret = Deno.env.get("MS_GRAPH_CLIENT_SECRET")!;
  const mailbox = Deno.env.get("MS_GRAPH_ALIAS_MAILBOX")!;

  const tokenRes = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials",
    }),
  });
  if (!tokenRes.ok) {
    return { status: "failed", provider: "microsoft365", detail: `token [${tokenRes.status}]` };
  }
  const token = (await tokenRes.json()).access_token as string;

  const read = await fetch(
    `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailbox)}?$select=proxyAddresses`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  if (!read.ok) {
    return { status: "failed", provider: "microsoft365", detail: `read mailbox [${read.status}]` };
  }
  const existing: string[] = (await read.json()).proxyAddresses ?? [];
  const alias = `smtp:${email}`;
  if (existing.some((p) => p.toLowerCase() === alias.toLowerCase())) {
    return { status: "provisioned", provider: "microsoft365", detail: "alias already present" };
  }

  const patch = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailbox)}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ proxyAddresses: [...existing, alias] }),
  });
  if (!patch.ok) {
    return { status: "failed", provider: "microsoft365", detail: `patch [${patch.status}] ${(await patch.text()).slice(0, 300)}` };
  }
  return { status: "provisioned", provider: "microsoft365", detail: "alias added to shared mailbox" };
}

function hasAll(...names: string[]): boolean {
  return names.every((n) => (Deno.env.get(n) ?? "").trim().length > 0);
}

/** Provision the alias with whichever provider is configured. Never throws. */
export async function provisionWorkspaceAlias(email: string): Promise<AliasProvisionResult> {
  if (!email.includes("@")) {
    return { status: "failed", provider: null, detail: "invalid alias address" };
  }
  try {
    if (hasAll("MS_GRAPH_TENANT_ID", "MS_GRAPH_CLIENT_ID", "MS_GRAPH_CLIENT_SECRET", "MS_GRAPH_ALIAS_MAILBOX")) {
      return await graphAddAlias(email);
    }
    if (hasAll("AWS_SES_ACCESS_KEY_ID", "AWS_SES_SECRET_ACCESS_KEY")) {
      return await sesVerifyIdentity(email);
    }
    return { status: "skipped", provider: null, detail: "no mailbox provider configured" };
  } catch (e) {
    return { status: "failed", provider: null, detail: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  }
}
