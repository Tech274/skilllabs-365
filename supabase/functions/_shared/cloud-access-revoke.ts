/**
 * Central revocation path for cloud access sessions.
 *
 * Every way a session can die — timer expiry, learner sign-out, lab VM stopping,
 * admin action, sweeper — funnels through `revokeAccessSession` so the provider
 * credentials are actually withdrawn, the stored secrets are scrubbed, and an
 * audit entry is written.
 */

import { resolveAccount, serviceClient } from "./cloud-providers/accounts.ts";
import { revokeSession as awsRevoke } from "./cloud-providers/aws.ts";
import { revokeSession as azureRevoke } from "./cloud-providers/azure.ts";
import { revokeSession as gcpRevoke } from "./cloud-providers/gcp.ts";
import { recordAudit } from "./admin-audit.ts";
import { bindingFingerprint } from "./access-binding.ts";
import { sendAccessRevokedEmail } from "./notify-email.ts";


export type RevokeReason =
  | "timer_expired"
  | "user_ended"
  | "admin_revoked"
  | "vm_stopped"
  | "webhook"
  | "sweeper"
  | "remint";

export interface AccessSessionRow {
  id: string;
  user_id: string;
  template_id: string;
  provider: string;
  status: string;
  expires_at: string;
  provider_session_ref: string | null;
  scope: Record<string, unknown> | null;
}

const SECRET_SCOPE_KEYS = ["secret_access_key", "session_token", "access_token", "password", "access_key_id"];

/** Remove credential material from a stored scope, keeping non-sensitive context. */
export function scrubScope(scope: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(scope ?? {})) {
    if (SECRET_SCOPE_KEYS.includes(k)) continue;
    out[k] = v;
  }
  out.credentials_revoked = true;
  return out;
}

// deno-lint-ignore no-explicit-any
export async function providerRevoke(admin: any, session: AccessSessionRow): Promise<void> {
  if (!session.provider_session_ref) return;
  const { data: tpl } = await admin
    .from("access_templates").select("provider_account_id").eq("id", session.template_id).maybeSingle();
  const account = await resolveAccount(admin, session.provider as never, tpl?.provider_account_id);
  const creds = account?.credentials ?? null;
  if (session.provider === "aws") return awsRevoke(session.provider_session_ref);
  // deno-lint-ignore no-explicit-any
  if (session.provider === "azure") return azureRevoke(session.provider_session_ref, creds as any);
  // deno-lint-ignore no-explicit-any
  if (session.provider === "gcp") return gcpRevoke(session.provider_session_ref, creds as any);
}

export interface RevokeResult {
  session_id: string;
  ok: boolean;
  status: string;
  error?: string;
}

/**
 * Revoke a single session end-to-end. Idempotent: already-terminal sessions
 * return ok without re-calling the provider.
 */
export async function revokeAccessSession(
  // deno-lint-ignore no-explicit-any
  admin: any,
  session: AccessSessionRow,
  opts: {
    reason: RevokeReason;
    actorId?: string | null;
    actorType?: "user" | "system" | "watchdog" | "cron";
    message?: string | null;
    /** Keep the row active (used when immediately re-minting). */
    keepActive?: boolean;
  },
): Promise<RevokeResult> {
  const terminal = ["expired", "revoked", "completed", "failed"];
  if (!opts.keepActive && terminal.includes(session.status)) {
    return { session_id: session.id, ok: true, status: session.status };
  }

  let error: string | undefined;
  try {
    await providerRevoke(admin, session);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    console.error(`cloud access revoke failed for ${session.id}:`, error);
  }

  const nextStatus = opts.reason === "timer_expired" || opts.reason === "sweeper"
    ? "expired"
    : opts.reason === "user_ended"
    ? "completed"
    : "revoked";

  if (!opts.keepActive) {
    await admin.from("access_sessions").update({
      status: nextStatus,
      ended_at: new Date().toISOString(),
      federated_url: null,
      provider_session_ref: null,
      scope: scrubScope(session.scope),
      error_message: error ?? null,
    }).eq("id", session.id);
  }

  await admin.from("access_session_events").insert({
    session_id: session.id,
    actor_id: opts.actorId ?? null,
    event_type: error ? "credentials.revoke_failed" : "credentials.revoked",
    payload: { reason: opts.reason, provider: session.provider, error: error ?? null, message: opts.message ?? null },
  });

  const { data: tpl } = await admin
    .from("access_templates").select("name, provider_config").eq("id", session.template_id).maybeSingle();

  await recordAudit(admin, {
    actorId: opts.actorId ?? null,
    actorType: opts.actorType ?? (opts.actorId ? "user" : "system"),
    action: "cloud_access.revoke",
    entityType: "access_session",
    entityId: session.id,
    entityLabel: tpl?.name ?? session.template_id,
    outcome: error ? "failed" : "success",
    changes: {
      reason: opts.reason,
      provider: session.provider,
      subject_user_id: session.user_id,
      template_id: session.template_id,
      binding: bindingFingerprint(session.provider, (tpl?.provider_config ?? {}) as Record<string, unknown>),
      new_status: opts.keepActive ? session.status : nextStatus,
    },
    message: error ?? opts.message ?? null,
  });

  // Branded revocation notice — skipped for internal re-mints (nothing ended for the learner).
  if (!opts.keepActive && opts.reason !== "remint") {
    const mail = await sendAccessRevokedEmail(admin, {
      userId: session.user_id,
      templateName: tpl?.name ?? session.template_id,
      provider: session.provider,
      reason: opts.reason,
      endedAt: new Date().toISOString(),
    });
    await admin.from("access_session_events").insert({
      session_id: session.id,
      actor_id: opts.actorId ?? null,
      event_type: "notification.revoked",
      payload: { channel: "email", outcome: mail.outcome, detail: mail.detail ?? null },
    });
  }

  return { session_id: session.id, ok: !error, status: opts.keepActive ? session.status : nextStatus, error };
}


/** Audit a successful grant/mint of credentials. */
export async function auditMint(
  // deno-lint-ignore no-explicit-any
  admin: any,
  args: {
    sessionId: string;
    userId: string;
    templateId: string;
    templateName?: string | null;
    provider: string;
    binding: Record<string, unknown>;
    action: "grant" | "mint" | "remint";
    outcome?: "success" | "failed";
    message?: string | null;
    expiresAt?: string | null;
    trigger?: string;
  },
): Promise<void> {
  await recordAudit(admin, {
    actorId: args.userId,
    actorType: "user",
    action: `cloud_access.${args.action}`,
    entityType: "access_session",
    entityId: args.sessionId,
    entityLabel: args.templateName ?? args.templateId,
    outcome: args.outcome ?? "success",
    changes: {
      provider: args.provider,
      template_id: args.templateId,
      subject_user_id: args.userId,
      binding: bindingFingerprint(args.provider, args.binding),
      expires_at: args.expiresAt ?? null,
      trigger: args.trigger ?? null,
    },
    message: args.message ?? null,
  });
}

/** Service-role client helper re-export so callers need one import. */
export { serviceClient };
