import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { History, Loader2, RefreshCw } from "lucide-react";

/**
 * Session audit trail for a lab VM.
 *
 * Explains *why* a previous remote session could not be reused — a dead target
 * address, a deallocated VM, an idle timeout — and exactly when it was ended,
 * so the RDP screen never shows a bare "connection closed".
 */
interface SessionRow {
  id: string;
  status: string;
  started_at: string;
  ended_at: string | null;
  disconnect_reason: string | null;
  reconnects: number | null;
}

interface EventRow {
  id: string;
  session_id: string;
  event_type: string;
  event_data: Record<string, unknown> | null;
  created_at: string;
}

const REASON_LABELS: Record<string, string> = {
  vm_not_running: "VM was stopped or deallocated — the session pointed at a powered-off lab.",
  vm_address_missing: "The VM had no reachable address (a restarted instance loses its public IP).",
  vm_not_reachable: "The recorded address was no longer reachable from the gateway.",
  target_unreachable: "Reachability precheck failed — the RDP/SSH port did not answer.",
  idle_timeout: "Session ended automatically after the idle timeout.",
  user_ended: "You ended the session.",
};

function describeReason(reason: string | null): string {
  if (!reason) return "Session ended without a recorded reason.";
  return REASON_LABELS[reason] ?? `Session ended (${reason.replace(/_/g, " ")}).`;
}

function when(ts: string | null): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString();
}

export function SessionAuditTrail({
  vmId,
  className = "",
  limit = 5,
}: {
  vmId: string | null;
  className?: string;
  limit?: number;
}) {
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    if (!vmId) {
      setSessions([]);
      setEvents([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    const { data: sessionRows } = await supabase
      .from("sessions")
      .select("id, status, started_at, ended_at, disconnect_reason, reconnects")
      .eq("vm_id", vmId)
      .order("started_at", { ascending: false })
      .limit(limit);
    const rows = (sessionRows ?? []) as SessionRow[];
    setSessions(rows);

    if (rows.length) {
      const { data: eventRows } = await supabase
        .from("session_events")
        .select("id, session_id, event_type, event_data, created_at")
        .in("session_id", rows.map((r) => r.id))
        .order("created_at", { ascending: false })
        .limit(50);
      setEvents((eventRows ?? []) as EventRow[]);
    } else {
      setEvents([]);
    }
    setLoading(false);
  }, [vmId, limit]);

  useEffect(() => { load(); }, [load]);

  return (
    <div className={`rounded-lg border border-border bg-card/60 p-4 ${className}`}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-medium text-foreground">
          <History className="h-4 w-4 text-primary" />
          Session audit trail
        </div>
        <button
          onClick={load}
          className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted/50"
        >
          {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />} Refresh
        </button>
      </div>

      {loading && !sessions.length ? (
        <p className="text-xs text-muted-foreground">Loading session history…</p>
      ) : !sessions.length ? (
        <p className="text-xs text-muted-foreground">No previous sessions recorded for this lab.</p>
      ) : (
        <ul className="space-y-3">
          {sessions.map((s) => {
            const sessionEvents = events.filter((e) => e.session_id === s.id);
            const endEvent = sessionEvents.find((e) => e.event_type === "session_end");
            const detail = (endEvent?.event_data ?? {}) as Record<string, unknown>;
            return (
              <li key={s.id} className="rounded border border-border/60 bg-background/40 p-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[11px] text-primary">{s.id.slice(0, 8)}…</span>
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                      s.status === "active"
                        ? "bg-success/10 text-success"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {s.status}
                  </span>
                  {(s.reconnects ?? 0) > 0 && (
                    <span className="text-[10px] text-muted-foreground">{s.reconnects} reconnect(s)</span>
                  )}
                </div>
                <p className="mt-1 text-muted-foreground">
                  Started {when(s.started_at)}
                  {s.ended_at ? ` · Ended ${when(s.ended_at)}` : " · still open"}
                </p>
                {s.status !== "active" && (
                  <p className="mt-1 text-foreground">{describeReason(s.disconnect_reason)}</p>
                )}
                {(detail.host || detail.error) && (
                  <p className="mt-1 font-mono text-[10px] text-muted-foreground break-words">
                    {detail.host ? `${detail.host}${detail.port ? `:${detail.port}` : ""}` : ""}
                    {detail.error ? ` — ${String(detail.error)}` : ""}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
