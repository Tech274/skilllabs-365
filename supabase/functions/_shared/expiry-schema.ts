// Schema-safe expiry resolution.
//
// The lab expiry timestamp historically lived on `sessions.expires_at` and now
// lives on `virtual_machines.expires_at`. The watchdog must not crash when the
// column it expects is absent: probe once per isolate, fall back to the other
// table, and log the mismatch so the drift is visible in the audit trail.

export type ExpirySource = "sessions" | "virtual_machines" | "none";

export interface ExpirySchema {
  source: ExpirySource;
  /** True when the expected column was missing and we fell back. */
  mismatch: boolean;
  detail: string;
}

let cached: ExpirySchema | null = null;

/** Does `table.column` exist? Uses a zero-row select so it is cheap and safe. */
async function hasColumn(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  supabase: any,
  table: string,
  column: string,
): Promise<boolean> {
  const { error } = await supabase.from(table).select(column).limit(1);
  if (!error) return true;
  const msg = String(error.message ?? "");
  if (/does not exist|could not find|schema cache/i.test(msg)) return false;
  // Any other error (permissions, network) is not evidence of absence.
  console.warn(`[expiry-schema] probe of ${table}.${column} inconclusive: ${msg}`);
  return false;
}

/**
 * Resolves which table carries the authoritative lab expiry column.
 * Prefers `sessions.expires_at` (the historical target) and falls back to
 * `virtual_machines.expires_at`, recording the mismatch.
 */
export async function resolveExpirySchema(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  supabase: any,
  options: { refresh?: boolean } = {},
): Promise<ExpirySchema> {
  if (cached && !options.refresh) return cached;

  if (await hasColumn(supabase, "sessions", "expires_at")) {
    cached = { source: "sessions", mismatch: false, detail: "sessions.expires_at present" };
    return cached;
  }
  if (await hasColumn(supabase, "virtual_machines", "expires_at")) {
    cached = {
      source: "virtual_machines",
      mismatch: true,
      detail: "sessions.expires_at is absent — falling back to virtual_machines.expires_at",
    };
    console.warn(`[expiry-schema] ${cached.detail}`);
    return cached;
  }
  cached = {
    source: "none",
    mismatch: true,
    detail: "Neither sessions.expires_at nor virtual_machines.expires_at exists — expiry cleanup disabled",
  };
  console.error(`[expiry-schema] ${cached.detail}`);
  return cached;
}

export function resetExpirySchemaCache() {
  cached = null;
}

/**
 * Returns the ids of sessions considered expired at `nowIso`, using whichever
 * expiry column actually exists. Never throws — an empty list is safer than a
 * crashed watchdog loop.
 */
export async function findExpiredSessions(
  // deno-lint-ignore no-explicit-any -- untyped service client in the edge runtime
  supabase: any,
  opts: { nowIso: string; expiredVmIds: string[]; limit: number },
): Promise<{ schema: ExpirySchema; sessions: { id: string; vm_id: string | null }[] }> {
  const schema = await resolveExpirySchema(supabase);
  try {
    if (schema.source === "sessions") {
      const { data, error } = await supabase
        .from("sessions")
        .select("id, vm_id")
        .eq("status", "active")
        .not("expires_at", "is", null)
        .lt("expires_at", opts.nowIso)
        .limit(opts.limit);
      if (error) throw new Error(error.message);
      return { schema, sessions: data ?? [] };
    }

    // Fallback: expiry lives on the VM, so close active sessions of expired VMs.
    if (opts.expiredVmIds.length === 0) return { schema, sessions: [] };
    const { data, error } = await supabase
      .from("sessions")
      .select("id, vm_id")
      .eq("status", "active")
      .in("vm_id", opts.expiredVmIds)
      .limit(opts.limit);
    if (error) throw new Error(error.message);
    return { schema, sessions: data ?? [] };
  } catch (e) {
    console.error("[expiry-schema] expired-session lookup failed:", e instanceof Error ? e.message : e);
    return { schema, sessions: [] };
  }
}
