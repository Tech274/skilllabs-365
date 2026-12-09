// Builds the admin "readiness timeline": how the blockers on each template's
// cloud binding changed over time (GCP access method, project id, Azure object
// id, AWS role, …), derived from the immutable admin audit log.

import type { ReadinessBlocker } from "@/lib/readiness-timeline";

export interface BindingAuditRow {
  id: string;
  created_at: string;
  action: string;
  actor_email: string | null;
  entity_id: string | null;
  entity_label: string | null;
  outcome: string | null;
  message: string | null;
  changes: {
    provider?: string | null;
    fields?: string[];
    diff?: Record<string, { from?: unknown; to?: unknown }>;
    blockers_after?: ReadinessBlocker[];
    blockers?: ReadinessBlocker[];
    missing_fields?: string[];
    note?: string | null;
  } | null;
}

export type BindingEventKind = "binding_updated" | "blocked" | "resolved" | "resolve_failed";

export interface BindingTimelineEvent {
  id: string;
  at: string;
  kind: BindingEventKind;
  actor: string;
  provider: string;
  /** Blocker fields present immediately after this event. */
  blockers: string[];
  /** Blockers that disappeared compared with the previous (older) event. */
  cleared: string[];
  /** Blockers that appeared compared with the previous (older) event. */
  introduced: string[];
  /** Binding fields the admin edited (binding_updated only). */
  fields: string[];
  ready: boolean;
  message: string | null;
}

export interface BindingTimelineGroup {
  templateId: string;
  templateLabel: string;
  provider: string;
  events: BindingTimelineEvent[];
  /** Blockers outstanding after the most recent event. */
  currentBlockers: string[];
  ready: boolean;
  lastActivityAt: string;
}

export function bindingKindFor(action: string): BindingEventKind | null {
  switch (action) {
    case "template.binding_updated": return "binding_updated";
    case "template.readiness_blocked": return "blocked";
    case "template.readiness_resolved": return "resolved";
    case "template.readiness_resolve_failed": return "resolve_failed";
    default: return null;
  }
}

function blockersOf(row: BindingAuditRow): string[] {
  const list = row.changes?.blockers_after ?? row.changes?.blockers;
  if (list?.length) return [...new Set(list.map((b) => b.field))];
  return [...new Set(row.changes?.missing_fields ?? [])];
}

/** Groups audit rows per template and diffs the blocker set between events. */
export function buildBindingTimeline(rows: BindingAuditRow[]): BindingTimelineGroup[] {
  const byTemplate = new Map<string, BindingAuditRow[]>();
  for (const row of rows) {
    const kind = bindingKindFor(row.action);
    if (!kind || !row.entity_id) continue;
    const list = byTemplate.get(row.entity_id) ?? [];
    list.push(row);
    byTemplate.set(row.entity_id, list);
  }

  const groups: BindingTimelineGroup[] = [];
  for (const [templateId, list] of byTemplate) {
    // Oldest first so blocker diffs read forwards in time.
    const ordered = [...list].sort((a, b) => a.created_at.localeCompare(b.created_at));
    const events: BindingTimelineEvent[] = [];
    let previous: string[] = [];
    let provider = "—";

    for (const row of ordered) {
      const kind = bindingKindFor(row.action)!;
      const blockers = blockersOf(row);
      provider = row.changes?.provider ?? provider;
      events.push({
        id: row.id,
        at: row.created_at,
        kind,
        actor: row.actor_email ?? "unknown",
        provider: row.changes?.provider ?? provider,
        blockers,
        cleared: previous.filter((f) => !blockers.includes(f)),
        introduced: blockers.filter((f) => !previous.includes(f)),
        fields: row.changes?.fields ?? [],
        ready: blockers.length === 0 && kind !== "blocked",
        message: row.message ?? null,
      });
      previous = blockers;
    }

    const newestFirst = [...events].reverse();
    const latest = newestFirst[0];
    groups.push({
      templateId,
      templateLabel: ordered[ordered.length - 1].entity_label ?? templateId,
      provider,
      events: newestFirst,
      currentBlockers: latest?.blockers ?? [],
      ready: (latest?.blockers.length ?? 0) === 0 && latest?.kind !== "blocked",
      lastActivityAt: latest?.at ?? ordered[0].created_at,
    });
  }

  return groups.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
}

export interface BindingTimelineFilters {
  template?: string;
  provider?: string;
  /** Blocker or edited binding field, e.g. `gcp_access_method`. */
  field?: string;
  state?: "all" | "ready" | "blocked";
  from?: string;
  to?: string;
}

export function filterBindingTimeline(
  groups: BindingTimelineGroup[],
  f: BindingTimelineFilters,
): BindingTimelineGroup[] {
  const fromTs = f.from ? new Date(f.from).getTime() : null;
  const toTs = f.to ? new Date(f.to).getTime() + 86_399_999 : null;

  return groups
    .map((g) => {
      const events = g.events.filter((e) => {
        const ts = new Date(e.at).getTime();
        if (fromTs !== null && ts < fromTs) return false;
        if (toTs !== null && ts > toTs) return false;
        if (f.field && f.field !== "all"
          && ![...e.blockers, ...e.cleared, ...e.fields].includes(f.field)) return false;
        return true;
      });
      return { ...g, events };
    })
    .filter((g) => g.events.length > 0)
    .filter((g) => {
      if (f.provider && f.provider !== "all" && g.provider !== f.provider) return false;
      if (f.state === "ready" && !g.ready) return false;
      if (f.state === "blocked" && g.ready) return false;
      if (f.template) {
        const q = f.template.toLowerCase();
        if (!g.templateLabel.toLowerCase().includes(q) && !g.templateId.toLowerCase().includes(q)) return false;
      }
      return true;
    });
}

/** Every distinct blocker / binding field seen, for the filter dropdown. */
export function bindingFields(groups: BindingTimelineGroup[]): string[] {
  const set = new Set<string>();
  for (const g of groups) {
    for (const e of g.events) {
      e.blockers.forEach((x) => set.add(x));
      e.cleared.forEach((x) => set.add(x));
      e.fields.forEach((x) => set.add(x));
    }
  }
  return [...set].sort();
}

export function toBindingTimelineCsv(groups: BindingTimelineGroup[]): string {
  const header = [
    "timestamp", "template_id", "template", "provider", "event",
    "actor", "blockers_after", "cleared", "introduced", "fields_edited", "ready", "message",
  ];
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [header.join(",")];
  for (const g of groups) {
    for (const e of g.events) {
      lines.push([
        e.at, g.templateId, g.templateLabel, e.provider, e.kind, e.actor,
        e.blockers.join(" "), e.cleared.join(" "), e.introduced.join(" "),
        e.fields.join(" "), e.ready ? "yes" : "no", e.message,
      ].map(esc).join(","));
    }
  }
  return lines.join("\n");
}
