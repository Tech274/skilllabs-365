import { describe, expect, it } from "vitest";
import { summariseSeatUsage, type SeatEvent } from "@/lib/seat-usage";

const ev = (p: Partial<SeatEvent>): SeatEvent => ({
  id: Math.random().toString(36).slice(2),
  template_id: "t1",
  template_name: "T",
  user_id: null,
  session_id: null,
  provider: "azure",
  region: "eastus",
  event_type: "consumed",
  seats_delta: 1,
  sessions_used_after: null,
  max_sessions: 2,
  actor_id: null,
  reason: null,
  created_at: "2026-08-24T10:00:00.000Z",
  ...p,
} as SeatEvent);

describe("summariseSeatUsage", () => {
  it("tracks used/remaining per day and records exhaustion timestamps", () => {
    const s = summariseSeatUsage(
      [
        ev({ created_at: "2026-08-23T10:00:00.000Z", sessions_used_after: 1 }),
        ev({ created_at: "2026-08-24T10:00:00.000Z", sessions_used_after: 2 }),
        ev({ created_at: "2026-08-24T10:00:01.000Z", event_type: "exhausted", seats_delta: 0, sessions_used_after: 2 }),
      ],
      2,
      2,
    );
    expect(s.series.map((p) => p.day)).toEqual(["2026-08-23", "2026-08-24"]);
    expect(s.series[0].remaining).toBe(1);
    expect(s.series[1].used).toBe(2);
    expect(s.series[1].remaining).toBe(0);
    expect(s.exhaustedDates).toHaveLength(1);
    expect(s.lastExhaustedAt).toBe("2026-08-24T10:00:01.000Z");
  });

  it("gives the seat back on release and counts reactivations", () => {
    const s = summariseSeatUsage(
      [
        ev({ created_at: "2026-08-24T10:00:00.000Z", sessions_used_after: 2 }),
        ev({ created_at: "2026-08-24T11:00:00.000Z", event_type: "released", seats_delta: -1, sessions_used_after: 1 }),
        ev({ created_at: "2026-08-25T09:00:00.000Z", event_type: "reactivated", seats_delta: 0, sessions_used_after: 1, max_sessions: 5 }),
      ],
      5,
      1,
    );
    expect(s.series[0].released).toBe(1);
    expect(s.remaining).toBe(4);
    expect(s.reactivations).toBe(1);
  });
});
