import type { Tables } from "@/integrations/supabase/types";

export type SeatEvent = Tables<"template_seat_events">;

export interface SeatUsagePoint {
  /** ISO date (YYYY-MM-DD) bucket. */
  day: string;
  /** Seats consumed on that day. */
  consumed: number;
  /** Seats released back on that day. */
  released: number;
  /** Cumulative used counter at the end of that day. */
  used: number;
  /** Remaining seats at the end of that day (null when the pool is unlimited). */
  remaining: number | null;
  /** Ceiling in force at the end of that day. */
  total: number | null;
  /** True when the pool hit zero on that day. */
  exhausted: boolean;
}

export interface SeatUsageSummary {
  total: number | null;
  used: number;
  remaining: number | null;
  series: SeatUsagePoint[];
  /** Every timestamp at which the pool was exhausted, oldest first. */
  exhaustedDates: string[];
  lastExhaustedAt: string | null;
  reactivations: number;
}

const dayOf = (iso: string) => iso.slice(0, 10);

/**
 * Fold the seat-event ledger into a day-by-day usage series.
 *
 * `currentTotal` / `currentUsed` come from the template row and act as the
 * source of truth for the headline numbers, so the panel stays correct even for
 * templates that were in use before the ledger existed.
 */
export function summariseSeatUsage(
  events: SeatEvent[],
  currentTotal: number | null,
  currentUsed: number,
): SeatUsageSummary {
  const ordered = [...events].sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
  );

  const byDay = new Map<string, SeatUsagePoint>();
  const exhaustedDates: string[] = [];
  let running = 0;
  let ceiling: number | null = null;
  let reactivations = 0;

  for (const ev of ordered) {
    const day = dayOf(ev.created_at);
    const point = byDay.get(day) ?? {
      day, consumed: 0, released: 0, used: 0, remaining: null, total: null, exhausted: false,
    };

    if (ev.max_sessions !== null && ev.max_sessions !== undefined) ceiling = ev.max_sessions;
    if (ev.event_type === "consumed") { point.consumed += 1; running += 1; }
    if (ev.event_type === "released") { point.released += 1; running = Math.max(running - 1, 0); }
    if (ev.event_type === "reset") running = 0;
    if (ev.event_type === "reactivated") reactivations += 1;
    if (ev.event_type === "exhausted") {
      point.exhausted = true;
      exhaustedDates.push(ev.created_at);
    }
    if (typeof ev.sessions_used_after === "number") running = ev.sessions_used_after;

    point.used = running;
    point.total = ceiling;
    point.remaining = ceiling === null ? null : Math.max(ceiling - running, 0);
    byDay.set(day, point);
  }

  const series = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));

  return {
    total: currentTotal,
    used: currentUsed,
    remaining: currentTotal === null ? null : Math.max(currentTotal - currentUsed, 0),
    series,
    exhaustedDates,
    lastExhaustedAt: exhaustedDates.length ? exhaustedDates[exhaustedDates.length - 1] : null,
    reactivations,
  };
}

export const SEAT_EVENT_LABEL: Record<string, string> = {
  consumed: "Seat consumed",
  released: "Seat released",
  reset: "Counter reset",
  reactivated: "Template re-activated",
  quota_changed: "Total sessions changed",
  exhausted: "Pool exhausted",
};

export const SEAT_EVENT_STYLE: Record<string, string> = {
  consumed: "bg-primary/10 text-primary border-primary/30",
  released: "bg-emerald-500/10 text-emerald-400 border-emerald-500/30",
  reset: "bg-muted text-muted-foreground border-border",
  reactivated: "bg-sky-500/10 text-sky-400 border-sky-500/30",
  quota_changed: "bg-muted text-muted-foreground border-border",
  exhausted: "bg-destructive/10 text-destructive border-destructive/30",
};
