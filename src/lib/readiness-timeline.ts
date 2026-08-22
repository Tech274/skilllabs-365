// Readiness audit helpers: per-learner / per-lab Resolve activity timeline and
// CSV export of readiness audit rows (with the missing binding fields).

export interface ReadinessBlocker {
  field: string;
  message: string;
}

export interface ReadinessAuditRow {
  id: string;
  created_at: string;
  action?: string;
  outcome?: string | null;
  actor_email: string | null;
  entity_id: string | null;
  entity_label: string | null;
  message: string | null;
  changes: {
    provider?: string;
    status?: string | null;
    provider_account_linked?: boolean;
    missing_fields?: string[];
    blockers?: ReadinessBlocker[];
    learner_email?: string | null;
    learners_notified?: number;
    note?: string | null;
  } | null;
}

export type TimelineKind = "blocked" | "resolved" | "resolve_failed";

export interface TimelineEvent {
  id: string;
  at: string;
  kind: TimelineKind;
  /** Learner affected (blocks) or admin who ran the fix (resolutions). */
  actor: string;
  provider: string;
  missingFields: string[];
  learnersNotified: number;
  message: string | null;
}

export interface TimelineGroup {
  key: string;
  labId: string | null;
  labLabel: string;
  learners: string[];
  events: TimelineEvent[];
  blockedCount: number;
  resolvedCount: number;
  failedCount: number;
  /** Latest event decides the current state of this lab. */
  currentState: TimelineKind;
  lastActivityAt: string;
}

export function kindFor(action?: string): TimelineKind | null {
  if (action === "template.readiness_blocked") return "blocked";
  if (action === "template.readiness_resolved") return "resolved";
  if (action === "template.readiness_resolve_failed") return "resolve_failed";
  return null;
}

export function toTimelineEvent(row: ReadinessAuditRow): TimelineEvent | null {
  const kind = kindFor(row.action);
  if (!kind) return null;
  const missing = row.changes?.missing_fields
    ?? (row.changes?.blockers ?? []).map((b) => b.field);
  return {
    id: row.id,
    at: row.created_at,
    kind,
    actor: (kind === "blocked"
      ? row.changes?.learner_email ?? row.actor_email
      : row.actor_email) ?? "unknown",
    provider: row.changes?.provider ?? "—",
    missingFields: missing ?? [],
    learnersNotified: row.changes?.learners_notified ?? 0,
    message: row.message ?? null,
  };
}

/**
 * Groups readiness audit rows into a chronological activity timeline.
 * `by: "lab"` gives one group per template; `by: "learner"` one per learner
 * (resolutions are attached to every learner they unblocked).
 */
export function buildResolveTimeline(
  rows: ReadinessAuditRow[],
  by: "lab" | "learner" = "lab",
): TimelineGroup[] {
  const groups = new Map<string, TimelineGroup>();
  const learnersByLab = new Map<string, Set<string>>();

  const events = rows
    .map((r) => ({ row: r, event: toTimelineEvent(r) }))
    .filter((e): e is { row: ReadinessAuditRow; event: TimelineEvent } => Boolean(e.event));

  for (const { row, event } of events) {
    if (event.kind === "blocked" && row.entity_id) {
      const set = learnersByLab.get(row.entity_id) ?? new Set<string>();
      set.add(event.actor);
      learnersByLab.set(row.entity_id, set);
    }
  }

  const push = (key: string, labId: string | null, labLabel: string, event: TimelineEvent) => {
    const group = groups.get(key) ?? {
      key,
      labId,
      labLabel,
      learners: [],
      events: [],
      blockedCount: 0,
      resolvedCount: 0,
      failedCount: 0,
      currentState: "blocked" as TimelineKind,
      lastActivityAt: event.at,
    };
    group.events.push(event);
    if (event.kind === "blocked") group.blockedCount++;
    else if (event.kind === "resolved") group.resolvedCount++;
    else group.failedCount++;
    groups.set(key, group);
  };

  for (const { row, event } of events) {
    const labId = row.entity_id ?? null;
    const labLabel = row.entity_label ?? labId ?? "Unknown lab";
    if (by === "lab") {
      push(labId ?? labLabel, labId, labLabel, event);
    } else {
      const learners = event.kind === "blocked"
        ? [event.actor]
        : [...(learnersByLab.get(labId ?? "") ?? new Set<string>())];
      for (const learner of learners.length > 0 ? learners : [event.actor]) {
        push(learner, labId, labLabel, event);
      }
    }
  }

  for (const group of groups.values()) {
    group.events.sort((a, b) => b.at.localeCompare(a.at));
    group.lastActivityAt = group.events[0]?.at ?? group.lastActivityAt;
    group.currentState = group.events[0]?.kind ?? "blocked";
    group.learners = [...new Set(
      group.events.filter((e) => e.kind === "blocked").map((e) => e.actor),
    )];
    if (by === "learner") group.learners = [group.key];
  }

  return [...groups.values()].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
}

const CSV_HEADER = [
  "created_at",
  "event",
  "outcome",
  "learner",
  "admin",
  "lab",
  "lab_id",
  "cloud",
  "provider_account_linked",
  "missing_fields",
  "learners_notified",
  "message",
];

const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

/** One-click CSV of the currently filtered readiness audit rows. */
export function toReadinessCsv(rows: ReadinessAuditRow[]): string {
  return [
    CSV_HEADER.join(","),
    ...rows.map((r) => {
      const kind = kindFor(r.action) ?? "blocked";
      const missing = r.changes?.missing_fields
        ?? (r.changes?.blockers ?? []).map((b) => b.field);
      return [
        r.created_at,
        kind,
        r.outcome ?? "",
        kind === "blocked" ? (r.changes?.learner_email ?? r.actor_email ?? "") : "",
        kind === "blocked" ? "" : (r.actor_email ?? ""),
        r.entity_label ?? "",
        r.entity_id ?? "",
        r.changes?.provider ?? "",
        r.changes?.provider_account_linked === undefined
          ? ""
          : String(r.changes.provider_account_linked),
        (missing ?? []).join(" | "),
        r.changes?.learners_notified ?? "",
        r.message ?? "",
      ].map(esc).join(",");
    }),
  ].join("\n");
}

export function downloadCsv(csv: string, filename: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
