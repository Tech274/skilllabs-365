/**
 * Shared lab wallet maths for edge functions.
 * allocated − used = remaining. Minutes are consumed by SESSION USAGE only.
 * Persistent labs also carry a start/end window (Asia/Kolkata).
 * Exhaustion or a passed window BLOCKS Start — it never deletes a VM.
 */

export const LAB_MINUTES_EXHAUSTED = "LAB_MINUTES_EXHAUSTED";
export const LAB_WINDOW_ENDED = "LAB_WINDOW_ENDED";

export type WalletSessionRow = {
  started_at?: string | null;
  ended_at?: string | null;
};

export type WalletTemplateRow = {
  duration?: number | null;
  is_persistent?: boolean | null;
  start_date?: string | null;
  end_date?: string | null;
};

export type WalletSnapshot = {
  allocated_minutes: number;
  used_minutes: number;
  remaining_minutes: number;
  exhausted: boolean;
  window_ended: boolean;
  is_persistent: boolean;
  start_date: string | null;
  end_date: string | null;
};

/** Minutes actually spent in sessions (open sessions count up to `now`). */
export function usedMinutesFromSessions(
  sessions: WalletSessionRow[],
  now: number = Date.now(),
): number {
  const total = (sessions ?? []).reduce((acc, s) => {
    if (!s?.started_at) return acc;
    const start = new Date(s.started_at).getTime();
    if (Number.isNaN(start)) return acc;
    const end = s.ended_at ? new Date(s.ended_at).getTime() : now;
    if (Number.isNaN(end) || end <= start) return acc;
    return acc + (end - start) / 60000;
  }, 0);
  return Math.round(total);
}

/** End of the persistent window: 23:59:59.999 IST on end_date. */
export function endOfDayIst(endDateIso: string): number {
  const d = new Date(endDateIso);
  if (Number.isNaN(d.getTime())) return Number.NaN;
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  ist.setUTCHours(23, 59, 59, 999);
  return ist.getTime() - 5.5 * 60 * 60 * 1000;
}

export function buildWalletSnapshot(
  template: WalletTemplateRow,
  sessions: WalletSessionRow[],
  now: number = Date.now(),
): WalletSnapshot {
  const allocated = Math.max(Math.round(Number(template?.duration ?? 0)), 0);
  const used = usedMinutesFromSessions(sessions, now);
  const remaining = Math.max(allocated - used, 0);
  const isPersistent = Boolean(template?.is_persistent);
  const endMs = template?.end_date ? endOfDayIst(template.end_date) : Number.NaN;

  return {
    allocated_minutes: allocated,
    used_minutes: used,
    remaining_minutes: remaining,
    exhausted: allocated > 0 && remaining <= 0,
    window_ended: isPersistent && !Number.isNaN(endMs) && now > endMs,
    is_persistent: isPersistent,
    start_date: template?.start_date ?? null,
    end_date: template?.end_date ?? null,
  };
}

/** Block reason for Start, or null when Start is allowed. */
export function walletBlockMessage(
  wallet: WalletSnapshot,
): { code: string; error: string } | null {
  if (wallet.window_ended) {
    return {
      code: LAB_WINDOW_ENDED,
      error:
        "This lab’s date window has ended. Start is blocked. Your machine is held (not deleted) — contact Ops for an extension.",
    };
  }
  if (wallet.exhausted) {
    return {
      code: LAB_MINUTES_EXHAUSTED,
      error:
        `Lab minutes used up (${wallet.allocated_minutes} − ${wallet.used_minutes} = ${wallet.remaining_minutes}). Start is blocked until more minutes are granted. Your machine is held (not deleted).`,
    };
  }
  return null;
}
