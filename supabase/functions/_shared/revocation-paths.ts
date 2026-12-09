/**
 * Pure decision logic shared by every cloud-access revocation path.
 *
 * Kept dependency-free so it can be unit tested outside the Deno runtime.
 * `cloud-access-revoke` (edge function) and `_shared/cloud-access-revoke.ts`
 * both import from here, so the tests exercise the real production rules.
 */

export type RevokeReason =
  | "timer_expired"
  | "user_ended"
  | "admin_revoked"
  | "vm_stopped"
  | "webhook"
  | "sweeper"
  | "remint";

export type RevokeMode = "sweep" | "session" | "user" | "vm_stopped" | "deprovision";

export interface RevocableSession {
  id: string;
  user_id: string;
  template_id: string;
  provider: string;
  status: string;
  expires_at: string;
  provider_session_ref: string | null;
  scope?: Record<string, unknown> | null;
}

export const ACTIVE_STATUSES = ["created", "active"];
export const TERMINAL_STATUSES = ["expired", "revoked", "completed", "failed"];

export const SECRET_SCOPE_KEYS = [
  "secret_access_key",
  "session_token",
  "access_token",
  "password",
  "access_key_id",
];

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

export function isTerminal(status: string): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/** Status a session lands in once the given path revokes it. */
export function nextSessionStatus(reason: RevokeReason): string {
  if (reason === "timer_expired" || reason === "sweeper") return "expired";
  if (reason === "user_ended") return "completed";
  return "revoked";
}

/** The reason recorded for each caller mode. */
export function reasonForMode(mode: RevokeMode, override?: RevokeReason | null): RevokeReason {
  if (mode === "sweep") return "timer_expired";
  if (mode === "vm_stopped") return "vm_stopped";
  if (mode === "deprovision") return "admin_revoked";
  return override ?? "webhook";
}

export interface ModeSelector {
  now?: Date;
  sessionId?: string | null;
  userId?: string | null;
  provider?: string | null;
}

/**
 * Which live sessions a given revocation path must act on. Every path only ever
 * considers non-terminal sessions, so nothing is revoked twice and nothing that
 * should die is skipped.
 */
export function selectSessionsForMode(
  mode: RevokeMode,
  sessions: RevocableSession[],
  opts: ModeSelector = {},
): RevocableSession[] {
  const now = (opts.now ?? new Date()).getTime();
  const live = sessions.filter((s) => ACTIVE_STATUSES.includes(s.status));
  switch (mode) {
    case "sweep":
      return live.filter((s) => new Date(s.expires_at).getTime() <= now);
    case "session":
      return live.filter((s) => s.id === opts.sessionId);
    case "vm_stopped":
    case "user":
    case "deprovision":
      return live.filter((s) =>
        s.user_id === opts.userId && (!opts.provider || s.provider === opts.provider)
      );
    default:
      return [];
  }
}

/**
 * Provider-side grants (e.g. Azure RBAC role assignments) that are still live
 * although their owning session is gone. Any non-empty result is an orphan leak.
 */
export function findOrphanedGrants(
  liveProviderRefs: string[],
  sessions: RevocableSession[],
): string[] {
  const stillOwned = new Set(
    sessions
      .filter((s) => !isTerminal(s.status) && s.provider_session_ref)
      .map((s) => s.provider_session_ref as string),
  );
  return liveProviderRefs.filter((ref) => !stillOwned.has(ref));
}
