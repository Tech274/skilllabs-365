import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildWalletSnapshot,
  LAB_MINUTES_EXHAUSTED,
  LAB_WINDOW_ENDED,
  usedMinutesFromSessions,
  walletBlockMessage,
} from "./lab-wallet.ts";

const NOW = Date.parse("2026-09-20T12:00:00Z");

Deno.test("used minutes come from session usage only", () => {
  const used = usedMinutesFromSessions(
    [
      { started_at: "2026-09-20T10:00:00Z", ended_at: "2026-09-20T10:40:00Z" },
      { started_at: "2026-09-20T11:00:00Z", ended_at: null },
    ],
    NOW,
  );
  assertEquals(used, 100);
});

Deno.test("allocated minus used equals remaining (1200 - 40 = 1160)", () => {
  const w = buildWalletSnapshot(
    { duration: 1200 },
    [{ started_at: "2026-09-20T10:00:00Z", ended_at: "2026-09-20T10:40:00Z" }],
    NOW,
  );
  assertEquals(w.allocated_minutes, 1200);
  assertEquals(w.used_minutes, 40);
  assertEquals(w.remaining_minutes, 1160);
  assertEquals(w.exhausted, false);
  assertEquals(walletBlockMessage(w), null);
});

Deno.test("exhausted minutes block Start", () => {
  const w = buildWalletSnapshot(
    { duration: 30 },
    [{ started_at: "2026-09-20T10:00:00Z", ended_at: "2026-09-20T11:00:00Z" }],
    NOW,
  );
  assertEquals(w.remaining_minutes, 0);
  assertEquals(walletBlockMessage(w)?.code, LAB_MINUTES_EXHAUSTED);
});

Deno.test("ended persistent window blocks Start", () => {
  const w = buildWalletSnapshot(
    { duration: 600, is_persistent: true, start_date: "2026-09-01T00:00:00Z", end_date: "2026-09-18T00:00:00Z" },
    [],
    NOW,
  );
  assertEquals(w.window_ended, true);
  assertEquals(walletBlockMessage(w)?.code, LAB_WINDOW_ENDED);
});
