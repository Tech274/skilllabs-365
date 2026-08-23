/**
 * Filtering + CSV helpers for the unified platform audit view.
 *
 * `admin_audit_logs` is the single sink every governed action writes to
 * (access requests, template policy changes, cloud identity updates, readiness
 * blocks, grants/revokes, budget blocks). Keeping the filter and export logic
 * here makes it testable without mounting the page.
 */

export interface PlatformAuditRow {
  id: string;
  created_at: string;
  actor_id: string | null;
  actor_email: string | null;
  actor_type: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  entity_label: string | null;
  outcome: string;
  message: string | null;
  correlation_id: string | null;
  changes: Record<string, unknown> | null;
}

/** Provider is not a column — it lives inside the per-action `changes` payload. */
export function providerOf(row: PlatformAuditRow): string | null {
  const c = row.changes ?? {};
  const raw = (c.provider ?? c.cloud ?? c.provider_key) as unknown;
  return typeof raw === "string" && raw.trim() ? raw.toLowerCase() : null;
}

export function actorOf(row: PlatformAuditRow): string {
  return row.actor_email ?? row.actor_id ?? row.actor_type ?? "system";
}

export interface PlatformAuditFilters {
  search?: string;
  action?: string;
  actor?: string;
  entityType?: string;
  provider?: string;
  outcome?: string;
  from?: Date | null;
  to?: Date | null;
}

export function filterPlatformAuditRows(rows: PlatformAuditRow[], f: PlatformAuditFilters): PlatformAuditRow[] {
  const q = (f.search ?? "").trim().toLowerCase();
  const any = (v?: string) => !v || v === "all";
  return rows.filter((r) => {
    if (!any(f.action) && r.action !== f.action) return false;
    if (!any(f.actor) && actorOf(r) !== f.actor) return false;
    if (!any(f.entityType) && r.entity_type !== f.entityType) return false;
    if (!any(f.outcome) && r.outcome !== f.outcome) return false;
    if (!any(f.provider) && providerOf(r) !== f.provider) return false;
    const at = new Date(r.created_at).getTime();
    if (f.from && at < f.from.getTime()) return false;
    if (f.to && at > f.to.getTime()) return false;
    if (!q) return true;
    return [r.action, r.entity_type, r.entity_label, r.entity_id, r.message, actorOf(r), providerOf(r), r.correlation_id]
      .some((v) => (v ?? "").toString().toLowerCase().includes(q));
  });
}

export const PLATFORM_AUDIT_COLUMNS = [
  { key: "created_at", label: "Timestamp", value: (r: PlatformAuditRow) => r.created_at },
  { key: "action", label: "Action", value: (r: PlatformAuditRow) => r.action },
  { key: "outcome", label: "Outcome", value: (r: PlatformAuditRow) => r.outcome },
  { key: "entity_type", label: "Entity type", value: (r: PlatformAuditRow) => r.entity_type },
  { key: "entity_label", label: "Entity", value: (r: PlatformAuditRow) => r.entity_label ?? "" },
  { key: "entity_id", label: "Entity ID", value: (r: PlatformAuditRow) => r.entity_id ?? "" },
  { key: "provider", label: "Cloud", value: (r: PlatformAuditRow) => providerOf(r) ?? "" },
  { key: "actor_email", label: "Actor", value: (r: PlatformAuditRow) => actorOf(r) },
  { key: "actor_type", label: "Actor type", value: (r: PlatformAuditRow) => r.actor_type },
  { key: "message", label: "Message", value: (r: PlatformAuditRow) => r.message ?? "" },
  { key: "correlation_id", label: "Correlation ID", value: (r: PlatformAuditRow) => r.correlation_id ?? "" },
  { key: "changes", label: "Changes (JSON)", value: (r: PlatformAuditRow) => JSON.stringify(r.changes ?? {}) },
] as const;

export const DEFAULT_PLATFORM_AUDIT_COLUMNS = PLATFORM_AUDIT_COLUMNS
  .filter((c) => !["entity_id", "correlation_id", "changes"].includes(c.key))
  .map((c) => c.key as string);

function csvEscape(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toPlatformAuditCsv(
  rows: PlatformAuditRow[],
  columns: string[] = DEFAULT_PLATFORM_AUDIT_COLUMNS,
): string {
  const selected = PLATFORM_AUDIT_COLUMNS.filter((c) => columns.includes(c.key));
  const cols = selected.length > 0 ? selected : PLATFORM_AUDIT_COLUMNS;
  return [
    cols.map((c) => c.label).join(","),
    ...rows.map((r) => cols.map((c) => csvEscape(c.value(r))).join(",")),
  ].join("\n");
}
