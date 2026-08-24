/** Pure helpers for temporary workspace credentials (issue, expiry, countdown). */

export const CREDENTIAL_TTL_MINUTES = 120;

export type CredentialEventType =
  | "issued"
  | "regenerated"
  | "copied"
  | "opened"
  | "expired";

export interface WorkspaceCredential {
  id: string;
  workspace_id: string;
  username: string;
  password: string;
  issued_at: string;
  expires_at: string;
  regenerated_count: number;
}

const PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%*";

/** Cryptographically random password, safe to read aloud (no lookalike glyphs). */
export function generatePassword(length = 16): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length]).join("");
}

/** Stable, human-readable username for a learner on a workspace. */
export function buildUsername(learnerIdentity: string, slug: string): string {
  const learner = (learnerIdentity.split("@")[0] || "learner")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 18) || "learner";
  const app = (slug || "workspace").toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 14);
  return `${learner}.${app}`;
}

export function expiryFromNow(minutes = CREDENTIAL_TTL_MINUTES, now = Date.now()): string {
  return new Date(now + minutes * 60_000).toISOString();
}

export function msRemaining(expiresAt: string | null | undefined, now = Date.now()): number {
  if (!expiresAt) return 0;
  return Math.max(new Date(expiresAt).getTime() - now, 0);
}

export function isExpired(expiresAt: string | null | undefined, now = Date.now()): boolean {
  return msRemaining(expiresAt, now) <= 0;
}

/** mm:ss for under an hour, otherwise h:mm:ss. */
export function formatCountdown(ms: number): string {
  const total = Math.max(Math.floor(ms / 1000), 0);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export const EVENT_LABELS: Record<CredentialEventType, string> = {
  issued: "Credentials issued",
  regenerated: "Credentials regenerated",
  copied: "Credential copied",
  opened: "Workspace opened",
  expired: "Credentials expired",
};
