import { describe, expect, it } from "vitest";
import {
  findOrphanedGrants,
  isTerminal,
  nextSessionStatus,
  reasonForMode,
  scrubScope,
  selectSessionsForMode,
  type RevocableSession,
  type RevokeMode,
} from "../../../supabase/functions/_shared/revocation-paths";

/**
 * Simulated Azure RBAC surface: every minted session owns exactly one role
 * assignment, keyed by the session's provider_session_ref.
 */
class AzureRbacLedger {
  live = new Set<string>();
  deleted: string[] = [];
  assign(ref: string) { this.live.add(ref); }
  delete(ref: string) {
    if (!this.live.has(ref)) return false; // idempotent double-revoke
    this.live.delete(ref);
    this.deleted.push(ref);
    return true;
  }
}

function session(over: Partial<RevocableSession> = {}): RevocableSession {
  return {
    id: over.id ?? "s1",
    user_id: over.user_id ?? "u1",
    template_id: over.template_id ?? "t1",
    provider: over.provider ?? "azure",
    status: over.status ?? "active",
    expires_at: over.expires_at ?? new Date(Date.now() + 60 * 60_000).toISOString(),
    provider_session_ref: over.provider_session_ref ?? `ra-${over.id ?? "s1"}`,
    scope: over.scope ?? { role_assignment_id: `ra-${over.id ?? "s1"}`, access_token: "secret" },
  };
}

/** Mirrors revokeAccessSession's effects using the shared decision helpers. */
function runRevocation(
  mode: RevokeMode,
  sessions: RevocableSession[],
  ledger: AzureRbacLedger,
  opts: { userId?: string; sessionId?: string; provider?: string; now?: Date } = {},
) {
  const targets = selectSessionsForMode(mode, sessions, opts);
  const reason = reasonForMode(mode);
  for (const s of targets) {
    if (isTerminal(s.status)) continue;
    if (s.provider === "azure" && s.provider_session_ref) ledger.delete(s.provider_session_ref);
    s.status = nextSessionStatus(reason);
    s.provider_session_ref = null;
    s.scope = scrubScope(s.scope);
  }
  return { targets, reason };
}

function seed(ledger: AzureRbacLedger, sessions: RevocableSession[]) {
  sessions.forEach((s) => s.provider === "azure" && s.provider_session_ref && ledger.assign(s.provider_session_ref));
}

describe("revocation decision rules", () => {
  it("maps each path to the right terminal status", () => {
    expect(nextSessionStatus(reasonForMode("sweep"))).toBe("expired");
    expect(nextSessionStatus(reasonForMode("vm_stopped"))).toBe("revoked");
    expect(nextSessionStatus(reasonForMode("deprovision"))).toBe("revoked");
    expect(nextSessionStatus("user_ended")).toBe("completed");
    expect(nextSessionStatus("admin_revoked")).toBe("revoked");
  });

  it("scrubs every credential key from the stored scope", () => {
    const scrubbed = scrubScope({
      access_key_id: "AKIA", secret_access_key: "x", session_token: "y",
      access_token: "z", password: "p", region: "eastus",
    });
    expect(scrubbed).toEqual({ region: "eastus", credentials_revoked: true });
  });

  it("never selects sessions that are already terminal", () => {
    const rows = [session({ id: "a", status: "revoked" }), session({ id: "b", status: "active" })];
    const picked = selectSessionsForMode("user", rows, { userId: "u1" });
    expect(picked.map((s) => s.id)).toEqual(["b"]);
  });
});

describe("Azure RBAC is revoked on every expiration path", () => {
  it("VM auto-stop revokes the learner's live assignment", () => {
    const ledger = new AzureRbacLedger();
    const rows = [session({ id: "s1" }), session({ id: "s2", user_id: "u2" })];
    seed(ledger, rows);
    runRevocation("vm_stopped", rows, ledger, { userId: "u1" });
    expect(ledger.deleted).toEqual(["ra-s1"]);
    expect(rows[0].status).toBe("revoked");
    expect(findOrphanedGrants([...ledger.live], rows)).toEqual([]);
  });

  it("scheduled sweep expires only overdue sessions and deletes their assignments", () => {
    const ledger = new AzureRbacLedger();
    const rows = [
      session({ id: "old", expires_at: new Date(Date.now() - 60_000).toISOString() }),
      session({ id: "fresh" }),
    ];
    seed(ledger, rows);
    runRevocation("sweep", rows, ledger);
    expect(ledger.deleted).toEqual(["ra-old"]);
    expect(rows[0].status).toBe("expired");
    expect(rows[1].status).toBe("active");
    expect(findOrphanedGrants([...ledger.live], rows)).toEqual([]);
  });

  it("manual admin revoke by session id withdraws the assignment", () => {
    const ledger = new AzureRbacLedger();
    const rows = [session({ id: "s1" }), session({ id: "s2" })];
    seed(ledger, rows);
    runRevocation("session", rows, ledger, { sessionId: "s2" });
    expect(ledger.deleted).toEqual(["ra-s2"]);
    expect(findOrphanedGrants([...ledger.live], rows)).toEqual([]);
  });

  it("user deprovision clears every cloud grant the learner holds", () => {
    const ledger = new AzureRbacLedger();
    const rows = [
      session({ id: "a" }),
      session({ id: "b", provider: "azure", template_id: "t2" }),
      session({ id: "c", provider: "aws", template_id: "t3" }),
      session({ id: "d", user_id: "u2" }),
    ];
    seed(ledger, rows);
    runRevocation("deprovision", rows, ledger, { userId: "u1" });
    expect(rows.slice(0, 3).every((s) => s.status === "revoked")).toBe(true);
    expect(rows[3].status).toBe("active");
    expect(ledger.live.has("ra-d")).toBe(true);
    expect(findOrphanedGrants([...ledger.live], rows)).toEqual([]);
  });

  it("leaves no orphaned assignment after all paths run in sequence", () => {
    const ledger = new AzureRbacLedger();
    const rows = [
      session({ id: "vm" }),
      session({ id: "sweep", user_id: "u9", expires_at: new Date(Date.now() - 1000).toISOString() }),
      session({ id: "manual", user_id: "u8" }),
      session({ id: "deprov", user_id: "u7" }),
    ];
    seed(ledger, rows);
    runRevocation("vm_stopped", rows, ledger, { userId: "u1" });
    runRevocation("sweep", rows, ledger);
    runRevocation("session", rows, ledger, { sessionId: "manual" });
    runRevocation("deprovision", rows, ledger, { userId: "u7" });
    expect(ledger.live.size).toBe(0);
    expect(ledger.deleted.sort()).toEqual(["ra-deprov", "ra-manual", "ra-sweep", "ra-vm"]);
    expect(findOrphanedGrants([...ledger.live], rows)).toEqual([]);
  });

  it("re-running a path is idempotent and does not double-delete", () => {
    const ledger = new AzureRbacLedger();
    const rows = [session({ id: "s1" })];
    seed(ledger, rows);
    runRevocation("vm_stopped", rows, ledger, { userId: "u1" });
    runRevocation("vm_stopped", rows, ledger, { userId: "u1" });
    expect(ledger.deleted).toEqual(["ra-s1"]);
  });

  it("flags a provider assignment with no owning session as orphaned", () => {
    const rows = [session({ id: "s1" })];
    expect(findOrphanedGrants(["ra-s1", "ra-ghost"], rows)).toEqual(["ra-ghost"]);
  });
});
